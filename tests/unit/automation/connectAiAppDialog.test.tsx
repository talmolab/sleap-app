// Why: hand-test found the Connect dialog's config edit failing silently (WebView fs
// scope), the extension install hitting a forbidden path, and every app shown at once.
import { describe, it, expect, beforeEach, afterEach, vi } from "../../bun-test";
import { render, screen, cleanup } from "@testing-library/react";

const calls: Array<[string, Record<string, unknown>]> = [];
let readResult: unknown = { path: "/cfg/claude_desktop_config.json", exists: true, contents: "{}" };
let readFails = false;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    calls.push([cmd, args]);
    if (cmd.endsWith("mcp_read_app_config")) {
      if (readFails) throw new Error("boom");
      return readResult;
    }
    return null;
  },
}));
const toasts: Array<[string, string]> = [];
vi.mock("@/lib/notify", () => ({
  toast: {
    success: (m: string) => toasts.push(["success", m]),
    error: (m: string) => toasts.push(["error", m]),
    info: (m: string) => toasts.push(["info", m]),
    warning: (m: string) => toasts.push(["warning", m]),
  },
}));
let confirmAnswer = true;
vi.mock("@/stores/confirmStore", () => ({ confirmDialog: async () => confirmAnswer }));

const { ConnectAiAppDialog, editConfigFile, AI_APPS } = await import("@/components/dialogs/ConnectAiAppDialog");
const { useAiConnectorStore } = await import("@/stores/aiConnectorStore");

const merge = (before: string) => ({ after: `${before}+sleap`, replaced: false, unchanged: false });

beforeEach(() => {
  calls.length = 0;
  toasts.length = 0;
  readFails = false;
  confirmAnswer = true;
  readResult = { path: "/cfg/claude_desktop_config.json", exists: true, contents: "{}" };
});
afterEach(cleanup);

describe("Connect an AI agent", () => {
  it("shows one app's setup at a time, picked from a list", () => {
    useAiConnectorStore.setState({
      connectOpen: true,
      status: {
        running: true,
        info: { port: 1, url: "u" },
        owner: "main",
        owner_alive: true,
        error: null,
        connect_command: null,
        shim_path: "/h/.sleap-app/bin/sleap-mcp",
        shim_error: null,
      },
    });
    render(<ConnectAiAppDialog />);
    expect(screen.getByTestId("ai-app-picker")).toBeTruthy();
    // The first app in the list (Claude Desktop, or Cursor on Linux, which has no Claude Desktop).
    expect(screen.getByTestId(`ai-app-${AI_APPS[0].id}`)).toBeTruthy();
    expect(screen.queryByText("Open in VS Code")).toBeNull();
    expect(screen.queryByText("Add to Codex config…")).toBeNull();
  });
});

describe("editing an AI agent's config", () => {
  it("reads and writes through native commands, then says it worked", async () => {
    await editConfigFile({ app: "claude-desktop", name: "Claude Desktop", merge, shown: "x", after: "Reopen it." });
    const cmds = calls.map(([c]) => c.replace(/^plugin:sleap\|/, ""));
    expect(cmds).toEqual(["mcp_read_app_config", "mcp_write_app_config"]);
    expect(calls[1][1]).toEqual({ app: "claude-desktop", contents: "{}+sleap" });
    expect(toasts).toEqual([["success", "Added SLEAP to Claude Desktop. Reopen it."]]);
  });

  it("says so when it can't read the config, instead of doing nothing", async () => {
    readFails = true;
    await editConfigFile({ app: "codex", name: "Codex", merge, shown: "x", after: "" });
    expect(toasts).toHaveLength(1);
    expect(toasts[0][0]).toBe("error");
    expect(toasts[0][1]).toContain("Couldn't read Codex's config");
  });

  it("writes nothing when the user cancels", async () => {
    confirmAnswer = false;
    await editConfigFile({ app: "codex", name: "Codex", merge, shown: "x", after: "" });
    expect(calls.map(([c]) => c.replace(/^plugin:sleap\|/, ""))).toEqual(["mcp_read_app_config"]);
  });
});
