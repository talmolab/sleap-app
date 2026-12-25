// Why: SLEAP edits other apps' config files and builds their install links; a mistake there breaks the user's AI agent.
import { describe, it, expect } from "../../bun-test";
import { unzipSync, strFromU8 } from "fflate";
import {
  buildMcpb,
  claudeCodeCommand,
  codexCommand,
  codexTable,
  connectPrompt,
  cursorDeeplink,
  extensionVersion,
  mcpServersSnippet,
  mergeCodexToml,
  mergeJsonConfig,
  vscodeDeeplink,
} from "@/lib/aiAppSetup";
import { clientKey, clientLabel, identifiedAs, selfNamed } from "@/automation/clients";

const SHIM = "/Users/a b/.sleap-app/bin/sleap-mcp";
const WIN = "C:\\Users\\ab\\.sleap-app\\bin\\sleap-mcp.exe";

describe("JSON config (Claude Desktop)", () => {
  // Why: only the "sleap" entry may change; every other key keeps its value and order.
  it("adds the sleap entry and keeps everything else", () => {
    const before = JSON.stringify({ zeta: 1, mcpServers: { other: { command: "x" } }, alpha: { deep: [1, 2] } }, null, 2);
    const edit = mergeJsonConfig(before, SHIM);
    const after = JSON.parse(edit.after);
    expect(Object.keys(after)).toEqual(["zeta", "mcpServers", "alpha"]);
    expect(after.mcpServers.other).toEqual({ command: "x" });
    expect(after.mcpServers.sleap).toEqual({ command: SHIM, args: [] });
    expect(after.alpha).toEqual({ deep: [1, 2] });
    expect(edit.replaced).toBe(false);
  });

  it("creates the file's content from nothing, replaces an old entry, and says when nothing changes", () => {
    expect(JSON.parse(mergeJsonConfig("", SHIM).after)).toEqual({ mcpServers: { sleap: { command: SHIM, args: [] } } });
    const old = JSON.stringify({ mcpServers: { sleap: { type: "http", url: "http://127.0.0.1:1/mcp" } } });
    const edit = mergeJsonConfig(old, SHIM);
    expect(edit.replaced).toBe(true);
    expect(JSON.parse(edit.after).mcpServers.sleap).toEqual({ command: SHIM, args: [] });
    const again = mergeJsonConfig(edit.after, SHIM);
    expect(again.unchanged).toBe(true);
    expect(again.after).toBe(edit.after);
  });

  // Why: a file we can't read safely must be left alone, not overwritten.
  it("refuses files that aren't a JSON object", () => {
    expect(() => mergeJsonConfig("{ not json", SHIM)).toThrow();
    expect(() => mergeJsonConfig("[1]", SHIM)).toThrow();
    expect(() => mergeJsonConfig('{"mcpServers": 3}', SHIM)).toThrow();
  });
});

describe("TOML config (Codex)", () => {
  const before = [
    'model = "gpt-5"',
    "",
    "[mcp_servers.other]",
    'command = "other"',
    "",
    "[mcp_servers.sleap]",
    'command = "/old/path"',
    "",
    "[mcp_servers.sleap.env]",
    'X = "1"',
    "",
    "[profiles.fast]",
    'model = "o4"',
  ].join("\n");

  // Why: only our table (and its sub-tables) is replaced; every other line stays as written.
  it("replaces only the sleap table", () => {
    const edit = mergeCodexToml(before, SHIM);
    expect(edit.replaced).toBe(true);
    expect(edit.after).toContain('model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"');
    expect(edit.after).toContain('[profiles.fast]\nmodel = "o4"');
    expect(edit.after).not.toContain("/old/path");
    expect(edit.after).not.toContain("[mcp_servers.sleap.env]");
    expect(edit.after.endsWith(codexTable(SHIM))).toBe(true);
    expect(mergeCodexToml(edit.after, SHIM).unchanged).toBe(true);
  });

  // Why: the rest of the user's file must come through as it was: comments above the next table, line endings,
  // and tables whose quoted names (paths) hold odd characters.
  it("keeps comments, line endings and oddly named tables", () => {
    const file = [
      "[mcp_servers.sleap] # ours",
      "# old note",
      'command = "/old"',
      "args = [",
      '  "a", # x',
      "]",
      "",
      "# My fast profile",
      "[profiles.fast]",
      'model = "o4"',
      "[mcp_servers.'sleap'.env]",
      'X = "1"',
      '[projects."/a, b=[c]"]',
      'trust_level = "trusted"',
      "# the end",
    ].join("\r\n");
    const { after } = mergeCodexToml(file, SHIM);
    expect(after).toBe(
      ["# My fast profile", "[profiles.fast]", 'model = "o4"', '[projects."/a, b=[c]"]', 'trust_level = "trusted"', "# the end", "", ""]
        .join("\r\n") + codexTable(SHIM).replace(/\n/g, "\r\n"),
    );
    expect(mergeCodexToml(after, SHIM).unchanged).toBe(true);
    // A comment after our table, at the end of the file, is the user's too.
    expect(mergeCodexToml(codexTable(SHIM) + "# note\n", SHIM).after).toContain("# note");
  });

  // Why: adding our table next to an entry written as a key defines it twice, and Codex then refuses the whole file.
  it("refuses a file that sets the server as a key", () => {
    for (const file of [
      '[mcp_servers]\nsleap = { command = "x" }\n',
      '[mcp_servers]\n"sleap".command = "x"\n',
      'mcp_servers = { other = { command = "x" } }\n',
      'mcp_servers.other.command = "x"\n',
    ]) {
      expect(() => mergeCodexToml(file, SHIM)).toThrow(/mcp_servers/);
    }
    // Other keys of the same name elsewhere are fine.
    expect(mergeCodexToml('[mcp_servers]\nother = { command = "x" }\n[tools]\nsleap = true\n', SHIM).after).toContain("sleap = true");
  });

  // Why: Windows paths have backslashes, which a basic TOML string would turn into escapes.
  it("writes paths as literal strings", () => {
    expect(codexTable(WIN)).toContain(`command = '${WIN}'`);
    expect(codexTable("/a/it's")).toContain(`command = "/a/it's"`);
    expect(mergeCodexToml("", SHIM).after).toBe(codexTable(SHIM));
  });
});

describe("install links and commands", () => {
  // Why: the links must carry only the local helper path (no URL, no token) in each app's format.
  it("builds Cursor and VS Code links", () => {
    const cursor = new URL(cursorDeeplink(SHIM));
    expect(cursor.protocol).toBe("cursor:");
    expect(cursor.searchParams.get("name")).toBe("sleap");
    expect(JSON.parse(atob(cursor.searchParams.get("config")!))).toEqual({ command: SHIM, args: [] });
    const vscode = vscodeDeeplink(SHIM);
    expect(vscode.startsWith("vscode:mcp/install?")).toBe(true);
    expect(JSON.parse(decodeURIComponent(vscode.slice("vscode:mcp/install?".length)))).toEqual({
      name: "sleap",
      type: "stdio",
      command: SHIM,
      args: [],
    });
    expect(vscode).not.toMatch(/\s/);
  });

  it("quotes the Claude Code command for the shell", () => {
    expect(claudeCodeCommand("/x/it's")).toBe(
      `claude mcp add-json --scope user sleap '{"type":"stdio","command":"/x/it'\\''s","args":[]}'`,
    );
    expect(JSON.parse(mcpServersSnippet(SHIM)).mcpServers.sleap.command).toBe(SHIM);
  });

  // Why: Claude Desktop installs the .mcpb; its manifest must point at the helper and have a plain semver.
  it("builds a .mcpb with a manifest", () => {
    const files = unzipSync(buildMcpb(SHIM, "0.1.2-2+main.abc"));
    const manifest = JSON.parse(strFromU8(files["manifest.json"]));
    expect(manifest.version).toBe("0.1.2");
    expect(manifest.server).toMatchObject({ type: "binary", entry_point: "server/sleap-mcp", mcp_config: { command: SHIM } });
    expect(strFromU8(files["server/sleap-mcp"])).toContain(`exec '${SHIM}'`);
    expect(extensionVersion("garbage")).toBe("0.0.0");
  });
});

describe("AI agent names", () => {
  it("names known apps and keeps others' own names", () => {
    expect(clientLabel("claude-ai")).toBe("Claude Desktop");
    expect(clientLabel("cursor-vscode")).toBe("Cursor");
    expect(clientLabel("Visual Studio Code")).toBe("VS Code");
    expect(clientLabel("codex-mcp-client")).toBe("Codex");
    expect(clientLabel("my-agent", "My Agent")).toBe("My Agent");
    expect(clientLabel("unknown")).toBe("An unnamed AI agent");
    expect(clientKey(undefined)).toBe("unknown");
    expect(clientKey("  a\u0007b ")).toBe("ab");
    expect(clientKey("x".repeat(200))).toHaveLength(80);
  });

  // Why: the name is whatever the app sends, and it shows in questions the user answers by it.
  it("says the name is the app's own, and can't be used to fake dialog text", () => {
    expect(identifiedAs("Cursor")).toBe('An AI agent identifying itself as "Cursor"');
    expect(selfNamed("Cursor")).toBe('AI (says it\'s "Cursor")');
    for (const none of [undefined, "", clientLabel("unknown")]) {
      expect(identifiedAs(none)).toBe("An AI agent that didn't give its name");
      expect(selfNamed(none)).toBe("AI");
    }
    expect(clientLabel("x", "Claude\n\nVerified by SLEAP\u202e\u2028!")).toBe("ClaudeVerified by SLEAP!");
  });
});

describe("Copy prompt to connect", () => {
  const prompt = (shimPath: string, docsUrl = "https://app.sleap.ai/docs/stable/") =>
    connectPrompt({ shimPath, docsUrl, minSleapConnect: "0.1.0a3" });

  it("names the stdio server and its command, the same setup every other route writes", () => {
    const text = prompt(SHIM);
    expect(text).toContain("- name: sleap");
    expect(text).toContain(`- command: ${SHIM}`);
    expect(text).toContain(mcpServersSnippet(SHIM));
    expect(text).toContain(claudeCodeCommand(SHIM));
    expect(text).toContain(codexCommand(SHIM));
    expect(text).toContain("get_session");
  });

  it("keeps a Windows path's backslashes escaped in the JSON it shows", () => {
    expect(prompt(WIN)).toContain(JSON.stringify(WIN));
  });

  it("links the running build's docs, with or without a trailing slash", () => {
    for (const base of ["https://app.sleap.ai/docs/main/", "https://app.sleap.ai/docs/main"]) {
      const text = prompt(SHIM, base);
      expect(text).toContain("https://app.sleap.ai/docs/main/installation/#ai-agents");
      expect(text).toContain("https://app.sleap.ai/docs/main/guides/remote-compute/");
    }
  });

  it("sends the AI agent to SLEAP for a sleap-connect invite instead of letting it make one", () => {
    const text = prompt(SHIM);
    expect(text).toContain("sleap-connect 0.1.0a3 or newer");
    expect(text).toContain("+ Pair worker");
    expect(text).not.toMatch(/sleap[12][A-Za-z0-9]/);
  });

  it("carries no token, port or URL to reach SLEAP", () => {
    expect(prompt(SHIM)).not.toMatch(/localhost|127.0.0.1|token=|Bearer/i);
  });
});
