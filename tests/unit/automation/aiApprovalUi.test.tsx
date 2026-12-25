// Why: the user must see who wants in (and answer once), and see which AI agents are connected and cut them off.
import { describe, it, expect, beforeEach, afterEach } from "../../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { MAX_PENDING_APPROVALS, useAiConnectorStore, setConnectorBackend, type McpStatus } from "@/stores/aiConnectorStore";
import { AiApprovalDialog } from "@/components/dialogs/AiApprovalDialog";
import { AiConnectedIndicator } from "@/components/layout/AiConnectedIndicator";
import { AiConnectorSection } from "@/components/panels/AiConnectorSection";

const RUNNING: McpStatus = {
  running: true,
  info: { port: 1, url: "http://127.0.0.1:1/mcp" },
  owner: "main",
  owner_alive: true,
  error: null,
  connect_command: null,
  shim_path: "/h/.sleap-app/bin/sleap-mcp",
  shim_error: null,
};

const stops: string[] = [];
beforeEach(() => {
  stops.length = 0;
  setConnectorBackend({
    start: async () => RUNNING,
    stop: async () => void stops.push("stop"),
    status: async () => RUNNING,
    windowLabel: async () => "main",
  });
  useAiConnectorStore.setState({
    enabled: true,
    status: RUNNING,
    windowLabel: "main",
    busy: false,
    error: null,
    clients: {},
    pending: [],
    activity: {},
    connectOpen: false,
    levels: {},
  });
});
afterEach(cleanup);

describe("AI agent approval dialog", () => {
  it("asks about a new app and remembers Allow", () => {
    render(<AiApprovalDialog />);
    expect(screen.queryByTestId("ai-approval")).toBeNull();
    act(() => useAiConnectorStore.getState().requestApproval("cursor-vscode", "Cursor"));
    // Why: any program can call itself "Cursor"; the user must not read it as checked.
    expect(screen.getByText('An AI agent identifying itself as "Cursor" wants to use SLEAP')).toBeTruthy();
    expect(screen.getByText(/SLEAP can't check that name/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(useAiConnectorStore.getState().clients["cursor-vscode"].decision).toBe("allowed");
    expect(screen.queryByTestId("ai-approval")).toBeNull();
  });

  it("remembers Don't allow, and the panel can revoke it", async () => {
    render(<AiApprovalDialog />);
    act(() => useAiConnectorStore.getState().requestApproval("claude-ai", "Claude Desktop"));
    fireEvent.click(screen.getByRole("button", { name: "Don't allow" }));
    expect(useAiConnectorStore.getState().clients["claude-ai"].decision).toBe("denied");
    cleanup();
    render(<AiConnectorSection />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByTestId("ai-app-list").textContent).toContain("Claude Desktop");
    fireEvent.click(screen.getByRole("button", { name: "Forget" }));
    expect(useAiConnectorStore.getState().clients["claude-ai"]).toBeUndefined();
  });

  // Why: an app that keeps changing its name must not bury the user in questions.
  it("queues a limited number of apps", () => {
    const st = useAiConnectorStore.getState();
    for (let i = 0; i < 50; i++) st.requestApproval(`app-${i}`, `App ${i}`);
    expect(useAiConnectorStore.getState().pending).toHaveLength(MAX_PENDING_APPROVALS);
  });

  // Why: nothing is asked while AI access is off.
  it("stays closed while access is off", () => {
    useAiConnectorStore.setState({ enabled: false, pending: [{ name: "x", label: "X" }] });
    render(<AiApprovalDialog />);
    expect(screen.queryByTestId("ai-approval")).toBeNull();
  });
});

describe("connected indicator", () => {
  it("shows once AI access is on, then names the app that talks to SLEAP, and can disconnect all", async () => {
    render(<AiConnectedIndicator />);
    // Shown before any app has talked, so the window AI agents use is obvious.
    expect(screen.getByTestId("ai-connected").textContent).toContain("AI agents");
    act(() => {
      useAiConnectorStore.getState().decide("cursor-vscode", true);
      useAiConnectorStore.getState().noteActivity("cursor-vscode", "Cursor");
    });
    expect(screen.getByTestId("ai-connected").textContent).toContain("Cursor");
    fireEvent.click(screen.getByTestId("ai-connected"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("ai-disconnect-all"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(stops).toEqual(["stop"]);
    expect(useAiConnectorStore.getState().enabled).toBe(false);
  });

  // Why: people who never turn AI access on never see it.
  it("shows nothing when this window doesn't run AI access", () => {
    useAiConnectorStore.setState({ status: null, activity: { a: { label: "A", lastSeen: Date.now() } } });
    render(<AiConnectedIndicator />);
    expect(screen.queryByTestId("ai-connected")).toBeNull();
  });
});

describe("other window", () => {
  it("says AI agents use another window and can move them here", async () => {
    let started = 0;
    setConnectorBackend({
      start: async () => {
        started++;
        return RUNNING;
      },
      stop: async () => {},
      status: async () => RUNNING,
      windowLabel: async () => "second",
    });
    useAiConnectorStore.setState({ windowLabel: "second" });
    render(<AiConnectedIndicator />);
    expect(screen.queryByTestId("ai-connected")).toBeNull();
    fireEvent.click(screen.getByTestId("ai-other-window"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("ai-use-this-window"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(started).toBe(1);
  });
});

describe("per-app disconnect", () => {
  // Why: hand-test asked to cut off one AI agent without turning AI access off for all of them.
  it("disconnects one app, which must ask again, and leaves the others", () => {
    act(() => {
      const st = useAiConnectorStore.getState();
      st.decide("cursor-vscode", true);
      st.noteActivity("cursor-vscode", "Cursor");
      st.decide("claude-code", true);
      st.noteActivity("claude-code", "Claude Code");
    });
    render(<AiConnectedIndicator />);
    fireEvent.click(screen.getByTestId("ai-connected"));
    act(() => {
      fireEvent.click(screen.getByTestId("ai-disconnect-cursor-vscode"));
    });
    const st = useAiConnectorStore.getState();
    expect(st.clients["cursor-vscode"]).toBeUndefined();
    expect(st.clients["claude-code"].decision).toBe("allowed");
    expect(st.enabled).toBe(true);
    expect(screen.getByTestId("ai-connected").textContent).toContain("Claude Code");
  });
});

describe("taking AI agents over", () => {
  // Why: hand-test: after "Use this window" the new window showed no badge until the app's next request.
  it("shares who is active with other windows", async () => {
    const { syncAiConnectorFromStorage } = await import("@/stores/aiConnectorStore");
    syncAiConnectorFromStorage(
      JSON.stringify({ state: { enabled: true, clients: {}, activity: { "claude-code": { label: "Claude Code", lastSeen: Date.now() } } } }),
    );
    render(<AiConnectedIndicator />);
    expect(screen.getByTestId("ai-connected").textContent).toContain("Claude Code");
  });
});

describe("permission levels", () => {
  // Why: every level starts on, so the panel leaves them to Preferences (no
  // checkboxes there); Look still can't be turned off.
  it("all start on, and the panel shows none of them", async () => {
    const { enabledLevels, LEVELS } = await import("@/automation/levels");
    expect([...enabledLevels({})].sort()).toEqual(LEVELS.map((l) => l.id).sort());
    useAiConnectorStore.setState({ enabled: true });
    render(<AiConnectorSection />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByTestId("ai-levels")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Edit" })).toBeNull();
    expect(screen.getByText("AI Agents")).toBeTruthy();
  });
});

describe("approval lists the levels", () => {
  // Why: levels are global, so the popup must say what this app would get right now.
  it("shows exactly the levels that are on", () => {
    useAiConnectorStore.setState({ levels: { edit: false, jobs: false } });
    render(<AiApprovalDialog />);
    act(() => useAiConnectorStore.getState().requestApproval("cursor-vscode", "Cursor"));
    const text = screen.getByTestId("ai-approval-levels").textContent ?? "";
    expect(text).toContain("Look:");
    expect(text).toContain("Suggest:");
    expect(text).toContain("Navigate:");
    expect(text).not.toContain("Edit:");
  });
});

