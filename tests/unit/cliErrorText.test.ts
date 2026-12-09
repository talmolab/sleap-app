import { describe, it, expect } from "../bun-test";
import { classifyStatusError, cleanCliErrorText, statusErrorKind } from "@/lib/cliErrorText";

const BOXED = [
  "Usage: sleap-connect status [OPTIONS]",
  "Try 'sleap-connect status --help' for help.",
  "╭─ Error ──────────────────────────────╮",
  "│ No such option: --json               │",
  "╰──────────────────────────────────────╯",
].join("\n");

describe("cleanCliErrorText", () => {
  it("strips box drawing, trims lines and drops the empty border lines", () => {
    expect(cleanCliErrorText(BOXED)).toBe(
      [
        "Usage: sleap-connect status [OPTIONS]",
        "Try 'sleap-connect status --help' for help.",
        "Error",
        "No such option: --json",
      ].join("\n"),
    );
  });

  it("removes ANSI color codes", () => {
    expect(cleanCliErrorText("\u001b[31mboom\u001b[0m")).toBe("boom");
  });

  it("leaves plain text alone and returns empty for borders only", () => {
    expect(cleanCliErrorText("timed out after 10s")).toBe("timed out after 10s");
    expect(cleanCliErrorText("╭──╮\n╰──╯")).toBe("");
  });
});

describe("classifyStatusError / statusErrorKind", () => {
  it("reads Click and argparse rejections as a too-old CLI", () => {
    expect(classifyStatusError(BOXED)).toBe("cli_too_old");
    expect(classifyStatusError("Error: No such command 'status'.")).toBe("cli_too_old");
    expect(classifyStatusError("error: unrecognized arguments: --json")).toBe("cli_too_old");
  });

  it("anything else is a plain failure", () => {
    expect(classifyStatusError("timed out after 10s")).toBe("failed");
    expect(classifyStatusError("Invalid status JSON: expected value")).toBe("failed");
  });

  it("prefers the backend's kind when it sent one", () => {
    expect(statusErrorKind(BOXED, "failed")).toBe("failed");
    expect(statusErrorKind("timed out", "cli_too_old")).toBe("cli_too_old");
    expect(statusErrorKind(BOXED, null)).toBe("cli_too_old");
    expect(statusErrorKind(BOXED, "weird")).toBe("cli_too_old");
  });
});
