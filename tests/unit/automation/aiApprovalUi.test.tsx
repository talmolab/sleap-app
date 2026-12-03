// Why: the user must see who wants in (and answer once), and see which AI apps are connected and cut them off.
import { describe, it, expect, beforeEach, afterEach } from "../../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { useAiConnectorStore, setConnectorBackend, type McpStatus } from "@/stores/aiConnectorStore";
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
  });
});
afterEach(cleanup);

describe("AI app approval dialog", () => {
  it("asks about a new app and remembers Allow", () => {
    render(<AiApprovalDialog />);
    expect(screen.queryByTestId("ai-approval")).toBeNull();
    act(() => useAiConnectorStore.getState().requestApproval("cursor-vscode", "Cursor"));
    expect(screen.getByText("Cursor wants to use SLEAP")).toBeTruthy();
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

  // Why: nothing is asked while AI access is off.
  it("stays closed while access is off", () => {
    useAiConnectorStore.setState({ enabled: false, pending: [{ name: "x", label: "X" }] });
    render(<AiApprovalDialog />);
    expect(screen.queryByTestId("ai-approval")).toBeNull();
  });
});

describe("connected indicator", () => {
  it("is hidden until an app talks to SLEAP, then names it and can disconnect all", async () => {
    render(<AiConnectedIndicator />);
    expect(screen.queryByTestId("ai-connected")).toBeNull();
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
  it("says AI apps use another window and can move them here", async () => {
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

