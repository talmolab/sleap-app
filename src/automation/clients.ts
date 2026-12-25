/**
 * AI agents as SLEAP names them. An app identifies itself in MCP's `initialize`
 * (`clientInfo.name`, e.g. "claude-ai", "cursor-vscode"); approvals are kept
 * per that raw name, and the user sees the friendly one. Nothing checks it: any
 * program that can reach SLEAP can call itself "Cursor". So where the user
 * decides on the strength of the name, say {@link identifiedAs} (or, where space
 * is short, {@link selfNamed}).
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

const UNNAMED = "An unnamed AI agent";

/** Without line breaks, control characters and text-direction marks, which could fake lines in a dialog. */
const plainText = (s: string) => s.replace(/[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").trim();

/** The raw client name, trimmed to something safe to store and show. */
export function clientKey(name: unknown): string {
  const s = typeof name === "string" ? plainText(name) : "";
  return (s || "unknown").slice(0, 80);
}

/** What the user sees for a client: "Cursor", or the app's own name, or "An AI agent". */
export function clientLabel(name: string, title?: string): string {
  for (const [re, label] of KNOWN) if (re.test(name)) return label;
  const own = plainText(title ?? "") || plainText(name);
  if (!own || own === "unknown") return UNNAMED;
  return own.length > MAX_LABEL ? `${own.slice(0, MAX_LABEL - 1)}…` : own;
}

/** Who did something, for a short label: `AI (says it's "Cursor")`, or "AI". */
export function selfNamed(label: string | undefined): string {
  return !label || label === UNNAMED ? "AI" : `AI (says it's "${label}")`;
}

/** Who is asking, for a question the user answers: the name is only what the app calls itself. */
export function identifiedAs(label: string | undefined): string {
  return !label || label === UNNAMED ? "An AI agent that didn't give its name" : `An AI agent identifying itself as "${label}"`;
}
