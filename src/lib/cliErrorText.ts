/**
 * Turn a sleap-connect CLI error into something a person can read.
 *
 * The CLI prints Typer/rich usage errors inside a box drawn with Unicode
 * box-drawing characters (╭─ Error ─╮ │ … │ ╰──╯). Shown raw in a banner that
 * reads as noise, so banners show one plain sentence and keep the cleaned-up
 * text behind a "Details" toggle.
 */

/** `status_error_kind` values sent by the desktop backend (managed_worker.rs). */
export type StatusErrorKind = "cli_too_old" | "failed";

// ANSI escape sequences (colors, cursor moves) a rich console may emit.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// U+2500–U+257F box drawing, U+2580–U+259F block elements.
const BOX_RE = /[─-▟]/g;

/** Strip box-drawing characters and ANSI codes; trim each line; drop blank lines. */
export function cleanCliErrorText(raw: string): string {
  return raw
    .replace(ANSI_RE, "")
    .replace(BOX_RE, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/**
 * Same classification as the backend, for statuses that don't carry a kind
 * (an older backend or the web build): Click/argparse rejecting the command
 * or its `--json` flag means the installed CLI is too old.
 */
export function classifyStatusError(raw: string): StatusErrorKind {
  const lower = raw.toLowerCase();
  const tooOld = [
    "no such option",
    "no such command",
    "unrecognized arguments",
    "got unexpected extra argument",
    "invalid choice",
  ];
  return tooOld.some((p) => lower.includes(p)) ? "cli_too_old" : "failed";
}

/** The backend's kind when present, else classified from the text. */
export function statusErrorKind(
  raw: string,
  kind: string | null | undefined,
): StatusErrorKind {
  if (kind === "cli_too_old" || kind === "failed") return kind;
  return classifyStatusError(raw);
}
