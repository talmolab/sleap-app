/**
 * "Connect an AI agent": the setup each AI agent needs to reach SLEAP. Every one
 * runs the same local command, `~/.sleap/app/bin/sleap-mcp` (a stdio MCP
 * helper; see src-tauri/src/mcp_shim.rs), so no token or port is ever written
 * into an AI agent's config.
 *
 * - Claude Desktop: a `.mcpb` extension it installs on double-click, or (with
 *   the user's OK, after a backup) the `sleap` entry in its config file.
 * - Cursor, VS Code: their own install deeplinks (they ask the user).
 * - Codex (CLI, IDE, ChatGPT desktop): the `[mcp_servers.sleap]` table in
 *   ~/.codex/config.toml, same rules as Claude Desktop's file.
 * - Claude Code and anything else: a command or snippet to copy.
 *
 * The functions here are pure (text in, text out) so they can be tested; the
 * file and link side effects live in the Connect dialog.
 */
import { zipSync, strToU8 } from "fflate";

/** The MCP server's name in every AI agent's config. */
export const SERVER_NAME = "sleap";

/** The stdio server entry every AI agent gets. */
export const serverEntry = (shimPath: string) => ({ command: shimPath, args: [] as string[] });

/** `{"mcpServers":{"sleap":{…}}}`: the shape most AI agents' JSON configs use. */
export function mcpServersSnippet(shimPath: string): string {
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: serverEntry(shimPath) } }, null, 2);
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The Claude Code command (user scope, stdio through the helper). */
export function claudeCodeCommand(shimPath: string): string {
  const json = JSON.stringify({ type: "stdio", ...serverEntry(shimPath) });
  return `claude mcp add-json --scope user ${SERVER_NAME} ${shellQuote(json)}`;
}

/** The Codex command (writes the same table as {@link mergeCodexToml}). */
export function codexCommand(shimPath: string): string {
  return `codex mcp add ${SERVER_NAME} -- ${shellQuote(shimPath)}`;
}

/** UTF-8 → base64 (btoa alone only takes Latin-1). */
function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Cursor's install link: Cursor shows its own "install this MCP server?" prompt. */
export function cursorDeeplink(shimPath: string): string {
  const config = base64(JSON.stringify(serverEntry(shimPath)));
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${SERVER_NAME}&config=${encodeURIComponent(config)}`;
}

/** VS Code's install link (Copilot's MCP servers). */
export function vscodeDeeplink(shimPath: string): string {
  const json = JSON.stringify({ name: SERVER_NAME, type: "stdio", ...serverEntry(shimPath) });
  return `vscode:mcp/install?${encodeURIComponent(json)}`;
}

/** What a config edit would do, for the confirm dialog. */
export interface ConfigEdit {
  /** The new file text. */
  after: string;
  /** True when a `sleap` entry was already there (it is replaced). */
  replaced: boolean;
  /** True when the file already says exactly this. */
  unchanged: boolean;
}

/**
 * Set `mcpServers.sleap` in a JSON config (Claude Desktop's), keeping every
 * other key and its order. Throws if the file isn't valid JSON: then it isn't
 * ours to rewrite.
 */
export function mergeJsonConfig(before: string, shimPath: string): ConfigEdit {
  const trimmed = before.trim();
  let doc: Record<string, unknown> = {};
  if (trimmed) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("The config file isn't a JSON object.");
    }
    doc = parsed as Record<string, unknown>;
  }
  const servers = doc.mcpServers;
  if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
    throw new Error("The config file's \"mcpServers\" isn't an object.");
  }
  const current = (servers ?? {}) as Record<string, unknown>;
  const entry = serverEntry(shimPath);
  const replaced = SERVER_NAME in current;
  const unchanged = replaced && JSON.stringify(current[SERVER_NAME]) === JSON.stringify(entry);
  const after = JSON.stringify({ ...doc, mcpServers: { ...current, [SERVER_NAME]: entry } }, null, 2) + "\n";
  return { after: unchanged ? before : after, replaced, unchanged };
}

/** A TOML string for a path: literal ('…') unless the path has a quote. */
function tomlString(s: string): string {
  if (!s.includes("'") && !/[\n\r]/.test(s)) return `'${s}'`;
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
}

/** The `[mcp_servers.sleap]` table we write. */
export function codexTable(shimPath: string): string {
  return `[mcp_servers.${SERVER_NAME}]\ncommand = ${tomlString(shimPath)}\nargs = []\n`;
}

/** A TOML key, bare or quoted. */
const key = (name: string) => `(?:${name}|"${name}"|'${name}')`;
const SERVERS = key("mcp_servers");
const OURS = key(SERVER_NAME);
/** Our table's header (or one of its sub-tables'). */
const OUR_HEADER = new RegExp(`^\\s*\\[\\s*${SERVERS}\\s*\\.\\s*${OURS}\\s*(\\.[^\\]]*)?\\]\\s*(#.*)?$`);
const SERVERS_HEADER = new RegExp(`^\\s*\\[\\s*${SERVERS}\\s*\\]\\s*(#.*)?$`);
/** A table header (its quoted keys may hold anything, like a path): not an array that happens to start a line. */
const HEADER = /^\s*\[\[?(?:[^[\]"',=]|"(?:[^"\\]|\\.)*"|'[^']*')+\]\]?\s*(#.*)?$/;
/** Servers written as keys, not tables: ours under [mcp_servers], or any at the top (which can't also be a table). */
const OURS_UNDER_SERVERS = new RegExp(`^\\s*${OURS}\\s*[.=]`);
const SERVERS_AT_TOP = new RegExp(`^\\s*${SERVERS}\\s*[.=]`);

/**
 * Replace (or add) the `[mcp_servers.sleap]` table in Codex's config.toml,
 * leaving every other line exactly as it was: its line endings, and the comments
 * above the table after ours. Throws if the entry is there in a form we'd
 * have to rewrite (as a key): a second definition would make the file invalid.
 */
export function mergeCodexToml(before: string, shimPath: string): ConfigEdit {
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const kept: string[] = [];
  /** Comments and blank lines in our table so far: they belong to the next header, if one follows. */
  let loose: string[] = [];
  const keepLoose = () => {
    const blank = (l: string | undefined) => l !== undefined && l.trim() === "";
    if (kept.length === 0 || blank(kept[kept.length - 1])) while (blank(loose[0])) loose.shift();
    kept.push(...loose);
    loose = [];
  };
  let at: "top" | "servers" | "ours" | "other" = "top";
  let replaced = false;
  for (const line of before.split(/\r?\n/)) {
    if (HEADER.test(line)) {
      at = OUR_HEADER.test(line) ? "ours" : SERVERS_HEADER.test(line) ? "servers" : "other";
      if (at === "ours") replaced = true;
      keepLoose();
    } else if ((at === "top" && SERVERS_AT_TOP.test(line)) || (at === "servers" && OURS_UNDER_SERVERS.test(line))) {
      throw new Error("It sets mcp_servers in a form SLEAP doesn't edit.");
    }
    if (at !== "ours") kept.push(line);
    else if (/^\s*(#|$)/.test(line)) loose.push(line);
    else loose = [];
  }
  keepLoose();
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
  const table = codexTable(shimPath).replace(/\n/g, eol);
  const after = (kept.length > 0 ? `${kept.join(eol)}${eol}${eol}` : "") + table;
  const unchanged = after.trim() === before.trim();
  return { after: unchanged ? before : after, replaced, unchanged };
}

/** A semver for the extension (Claude Desktop requires x.y.z). */
export function extensionVersion(appVersion: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(appVersion);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : "0.0.0";
}

/** The `.mcpb` manifest: a binary server whose command is the local helper. */
export function mcpbManifest(shimPath: string, appVersion: string) {
  return {
    manifest_version: "0.3",
    name: SERVER_NAME,
    display_name: "SLEAP",
    version: extensionVersion(appVersion),
    description: "Lets Claude look at the SLEAP project open on this computer and propose fixes you accept in SLEAP.",
    long_description:
      "Connects Claude to the SLEAP pose-tracking app on this computer. SLEAP must be open with \"Allow AI agents to control SLEAP\" turned on, and asks you once before Claude can use it.",
    author: { name: "SLEAP", url: "https://sleap.ai" },
    homepage: "https://sleap.ai",
    server: {
      type: "binary",
      entry_point: "server/sleap-mcp",
      mcp_config: serverEntry(shimPath),
    },
    tools_generated: true,
    prompts_generated: true,
    compatibility: { platforms: ["darwin", "win32"] },
  };
}

/**
 * The `.mcpb` file (a zip): the manifest plus a small launcher that runs the
 * local helper (the manifest's command already points at it).
 */
export function buildMcpb(shimPath: string, appVersion: string): Uint8Array {
  const manifest = JSON.stringify(mcpbManifest(shimPath, appVersion), null, 2);
  const launcher = `#!/bin/sh\n# Runs SLEAP's local MCP helper.\nexec ${shellQuote(shimPath)} "$@"\n`;
  return zipSync({
    "manifest.json": strToU8(manifest),
    "server/sleap-mcp": [strToU8(launcher), { os: 3, attrs: (0o100755 << 16) >>> 0 }],
  });
}

/**
 * "Copy prompt to connect": a message the user pastes into their AI agent (any
 * app that speaks MCP) so the app sets SLEAP up itself, or tells the user
 * where to. It holds the same local command as every other setup route, and
 * the commands Claude Code and Codex take, so it carries no token or port
 * either. Remote training goes through sleap-connect, whose pairing invite
 * only SLEAP's Connect window makes, so the prompt says to ask for it rather
 * than invent one.
 */
export function connectPrompt(opts: {
  shimPath: string;
  /** Docs base for the running build, ending in "/" (getDocsUrl()). */
  docsUrl: string;
  /** Oldest sleap-connect this SLEAP can pair with. */
  minSleapConnect: string;
}): string {
  const { shimPath, minSleapConnect } = opts;
  const docs = opts.docsUrl.endsWith("/") ? opts.docsUrl : `${opts.docsUrl}/`;
  return [
    "Please connect yourself to SLEAP, the pose-tracking app open on my computer, so you can work with the project I have open.",
    "",
    "SLEAP runs a local MCP server over stdio. Add it to your MCP servers:",
    `- name: ${SERVER_NAME}`,
    "- type: stdio (a local command)",
    `- command: ${shimPath}`,
    "- arguments: none",
    "No URL, port, token or environment variables: the command finds the open SLEAP window by itself.",
    "",
    "The usual JSON form:",
    mcpServersSnippet(shimPath),
    "",
    "If you are one of these agents, this command adds you:",
    `- Claude Code: ${claudeCodeCommand(shimPath)}`,
    `- Codex (CLI, IDE extension or ChatGPT desktop app): ${codexCommand(shimPath)}`,
    "If you can't change your own MCP settings (Claude Desktop, Cursor, VS Code and others keep them in a settings file or screen), tell me exactly where to add the entry above.",
    "",
    "After it's added I'll start a new chat (some apps need a restart) so SLEAP's tools show up. The first time you use them, SLEAP asks me to allow you. Then call get_session to see what's open. If the tools say SLEAP can't be reached, SLEAP has to be open with \"Allow AI agents to control SLEAP\" turned on (Preferences ▸ Privacy & integrations).",
    "",
    `Training and inference on another computer go through sleap-connect, a worker SLEAP pairs with (sleap-connect ${minSleapConnect} or newer). If I ask you to set one up, follow ${docs}guides/remote-compute/ . The command that starts a worker, with its one-time pairing invite, comes from SLEAP's Connect window (+ Pair worker): ask me to copy it to you, don't make one up.`,
    "",
    `Setup guide: ${docs}installation/#ai-agents`,
  ].join("\n");
}
