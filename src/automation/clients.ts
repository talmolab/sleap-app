/**
 * AI apps as SLEAP names them. An app identifies itself in MCP's `initialize`
 * (`clientInfo.name`, e.g. "claude-ai", "cursor-vscode"); approvals are kept
 * per that raw name, and the user sees the friendly one.
 */

/** Known `clientInfo.name` values → what the user calls the app. */
const KNOWN: Array<[RegExp, string]> = [
  [/^claude-ai$/i, "Claude Desktop"],
  [/^claude[- ]code$/i, "Claude Code"],
  [/^cursor/i, "Cursor"],
  [/^visual studio code( - insiders)?$/i, "VS Code"],
  [/^vscode/i, "VS Code"],
  [/^codex/i, "Codex"],
  [/^gemini/i, "Gemini CLI"],
  [/^zed/i, "Zed"],
  [/^windsurf/i, "Windsurf"],
  [/^devin/i, "Devin"],
  [/^cline/i, "Cline"],
  [/^roo/i, "Roo Code"],
  [/^goose/i, "Goose"],
  [/^lm[- ]?studio/i, "LM Studio"],
  [/^warp/i, "Warp"],
  [/^jetbrains|^junie/i, "JetBrains AI"],
  [/^continue/i, "Continue"],
];

/** Longest name we show (a client can send anything). */
const MAX_LABEL = 40;

/** The raw client name, trimmed to something safe to store and show. */
export function clientKey(name: unknown): string {
  const s =
    typeof name === "string"
      ? [...name].filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f).join("").trim()
      : "";
  return (s || "unknown").slice(0, 80);
}

/** What the user sees for a client: "Cursor", or the app's own name, or "An AI app". */
export function clientLabel(name: string, title?: string): string {
  for (const [re, label] of KNOWN) if (re.test(name)) return label;
  const own = (title || name).trim();
  if (!own || own === "unknown") return "An unnamed AI app";
  return own.length > MAX_LABEL ? `${own.slice(0, MAX_LABEL - 1)}…` : own;
}
