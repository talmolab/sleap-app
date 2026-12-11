// Why: AI apps may only reach SLEAP while the user has the setting on, through one window, on the port they know, and only once the user allowed each app.
import { describe, it, expect, beforeEach, afterEach } from "../../bun-test";
import { render, screen, cleanup, fireEvent, act, waitFor } from "@testing-library/react";
import {
  useAiConnectorStore,
  setConnectorBackend,
  ownsConnector,
  waitForDecision,
  syncAiConnectorFromStorage,
  currentLevels,
  activeClients,
  ACTIVE_MS,
  type McpStatus,
} from "@/stores/aiConnectorStore";
import { AiConnectorSection } from "@/components/panels/AiConnectorSection";

const running = (owner: string, port = 50123, alive = true): McpStatus => ({
  running: true,
  info: { port, url: `http://127.0.0.1:${port}/mcp` },
  owner,
  owner_alive: alive,
  error: null,
  connect_command: `claude mcp add-json --scope user sleap '{"type":"http","url":"http://127.0.0.1:${port}/mcp","headersHelper":"cat '/h/.sleap-app/mcp-headers.json'"}'`,
  shim_path: "/h/.sleap-app/bin/sleap-mcp",
  shim_error: null,
});
const OFF: McpStatus = { running: false, info: null, owner: null, owner_alive: false, error: null, connect_command: null };

/** A fake desktop endpoint for one window. */
function fakeBackend(label: string, opts: { portTaken?: boolean } = {}) {
  const calls: string[] = [];
  let status: McpStatus = OFF;
  setConnectorBackend({
    start: async ({ newPort }) => {
      calls.push(newPort ? "start:new" : "start");
      if (opts.portTaken && !newPort) throw new Error("PORT_IN_USE: Port 50123 is in use by another program.");
      status = running(label, newPort ? 50999 : 50123);
      return status;
    },
    stop: async () => {
      calls.push("stop");
      status = OFF;
    },
    status: async () => status,
    windowLabel: async () => label,
  });
  return { calls, setStatus: (s: McpStatus) => (status = s) };
}

beforeEach(() => {
  useAiConnectorStore.setState({
    enabled: false,
    status: null,
    windowLabel: null,
    busy: false,
    error: null,
    portInUse: false,
    portChanged: false,
    clients: {},
    pending: [],
    activity: {},
    connectOpen: false,
  });
});
afterEach(cleanup);

describe("AI connector setting", () => {
  // Why: it must be off until the user turns it on.
  it("is off by default", () => {
    expect(useAiConnectorStore.getInitialState().enabled).toBe(false);
  });

  // Why: on starts the endpoint owned by this window; off stops it.
  it("starts and stops the endpoint", async () => {
    const b = fakeBackend("main");
    await useAiConnectorStore.getState().setEnabled(true);
    expect(b.calls).toEqual(["start"]);
    expect(ownsConnector(useAiConnectorStore.getState())).toBe(true);
    await useAiConnectorStore.getState().setEnabled(false);
    expect(b.calls).toEqual(["start", "stop"]);
    expect(useAiConnectorStore.getState()).toMatchObject({ enabled: false, status: null });
  });

  // Why: a taken port must fail visibly; moving silently would break direct-HTTP setups.
  it("shows a taken port and only moves when the user asks", async () => {
    const b = fakeBackend("main", { portTaken: true });
    await useAiConnectorStore.getState().setEnabled(true);
    expect(useAiConnectorStore.getState()).toMatchObject({ portInUse: true, status: null });
    expect(useAiConnectorStore.getState().error).toContain("Port 50123 is in use");
    await useAiConnectorStore.getState().setEnabled(true, { newPort: true });
    expect(b.calls).toEqual(["start", "start:new"]);
    expect(useAiConnectorStore.getState()).toMatchObject({ portInUse: false, portChanged: true });
    expect(useAiConnectorStore.getState().status?.info?.port).toBe(50999);
  });

  // Why: at launch only the first window turns it back on; later windows must not take AI apps over.
  it("resumes only in the launch window", async () => {
    let b = fakeBackend("main-1700000000");
    useAiConnectorStore.setState({ enabled: true });
    await useAiConnectorStore.getState().resume();
    expect(b.calls).toEqual([]);
    useAiConnectorStore.setState({ windowLabel: null });
    b = fakeBackend("main");
    await useAiConnectorStore.getState().resume();
    expect(b.calls).toEqual(["start"]);
  });

  // Why: a second window shows that AI apps are connected elsewhere, and only takes over when the user asks.
  it("a second window shows the owner and takes over on request", async () => {
    const b = fakeBackend("main-2");
    b.setStatus(running("main", 50123, false));
    useAiConnectorStore.setState({ enabled: true });
    render(<AiConnectorSection />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByTestId("ai-connector-elsewhere").textContent).toContain("was closed");
    expect(screen.queryByTestId("ai-connect-app")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Connect AI apps to this window" }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(b.calls).toEqual(["start"]);
    expect(screen.getByTestId("ai-connect-app")).toBeTruthy();
  });

  // Why: the switch lives in Preferences (one place to change it); the panel
  // shows its state, links there, and once on offers "Connect an AI app"
  // (no command with a token to paste).
  it("the panel shows the switch, links to Preferences while it is off, and offers to connect an AI app", async () => {
    fakeBackend("main");
    const { usePreferencesStore } = await import("@/stores/preferencesStore");
    usePreferencesStore.setState({ open: false, focusId: null });
    render(<AiConnectorSection />);
    expect(screen.getByTestId("ai-connector-state").textContent).toContain("Off");
    expect(screen.queryByRole("checkbox", { name: "Allow AI apps to control SLEAP" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Turn on in Preferences" }));
    expect(usePreferencesStore.getState()).toMatchObject({ open: true, page: "privacy", focusId: "privacy.aiConnector" });
    expect(screen.queryByTestId("ai-connect-app")).toBeNull();
    await act(async () => {
      await useAiConnectorStore.getState().setEnabled(true);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByTestId("ai-connector-state").textContent).toContain("On");
    expect(screen.queryByRole("button", { name: "Turn on in Preferences" })).toBeNull();
    fireEvent.click(screen.getByTestId("ai-connect-app"));
    expect(useAiConnectorStore.getState().connectOpen).toBe(true);
  });
});

describe("AI apps in both places", () => {
  // Why: Preferences shows the panel's connection controls too (its own row),
  // so apps can be connected and revoked from either place; the switch itself
  // stays in Preferences only.
  it("Preferences has an AI apps row drawing the same manager", async () => {
    const { getSetting } = await import("@/lib/settings/registry");
    const row = getSetting("privacy.aiApps");
    expect(row?.page).toBe("privacy");
    expect(row?.alsoIn).toBe("Environment panel ▸ AI apps");
    expect(getSetting("privacy.aiConnector")?.alsoIn).toBeUndefined();
    if (row?.control.kind !== "custom") throw new Error("expected a custom row");
    useAiConnectorStore.setState({
      clients: { "claude-ai": { name: "claude-ai", label: "Claude Desktop", decision: "allowed", decidedAt: 1 } },
    });
    fakeBackend("main");
    render(<>{row.control.render()}</>);
    expect(screen.getByTestId("ai-apps-manager")).toBeTruthy();
    expect(screen.getByTestId("ai-app-list").textContent).toContain("Claude Desktop");
  });

  // Why: the panel's level checkboxes skipped the "asks first" prompt that
  // Preferences shows for Edit; they now change the same setting.
  it("the panel's Edit checkbox asks first, like Preferences", async () => {
    const { enabledLevels } = await import("@/automation/levels");
    fakeBackend("main");
    render(<AiConnectorSection />);
    const edit = screen.getByRole("checkbox", { name: "Edit" });
    await act(async () => {
      fireEvent.click(edit);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByTestId("ai-confirm-change")).toBeTruthy();
    expect(enabledLevels(useAiConnectorStore.getState().levels).has("edit")).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => expect(enabledLevels(useAiConnectorStore.getState().levels).has("edit")).toBe(true));
    expect(screen.queryByTestId("ai-confirm-change")).toBeNull();
  });
});

describe("AI apps section links", () => {
  // Why: the section is the only route from the panel to the AI switch (the
  // panel's own Preferences button opens Updates & environment), and "Turn on"
  // must not show for a switch that is already on but couldn't start.
  it("links to the AI switch, and says Turn on only while it is off", async () => {
    fakeBackend("main", { portTaken: true });
    const { usePreferencesStore } = await import("@/stores/preferencesStore");
    usePreferencesStore.setState({ open: false, focusId: null });
    const view = render(<AiConnectorSection />);
    expect(screen.getByRole("button", { name: "Turn on in Preferences" })).toBeTruthy();
    view.unmount();
    // Saved on, and at the next launch its port is taken: on, but not running.
    useAiConnectorStore.setState({ enabled: true });
    render(<AiConnectorSection />);
    await act(async () => {
      await useAiConnectorStore.getState().setEnabled(true);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useAiConnectorStore.getState()).toMatchObject({ enabled: true, portInUse: true });
    expect(screen.getByTestId("ai-connector-state").textContent).toContain("Off");
    expect(screen.queryByRole("button", { name: "Turn on in Preferences" })).toBeNull();
    expect(screen.getByRole("button", { name: "Use a new port" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("ai-preferences"));
    expect(usePreferencesStore.getState()).toMatchObject({ open: true, page: "privacy", focusId: "privacy.aiConnector" });
  });
});

describe("Copy prompt to connect", () => {
  // Why: the user asked for it in the section; a new user, with access off
  // (the default), must still find it -- greyed, saying what to do first.
  it("shows while access is off, greyed with the reason, and copies once it's on", async () => {
    fakeBackend("main");
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (t: string) => void writes.push(t) },
    });
    render(<AiConnectorSection />);
    const btn = screen.getByTestId("ai-copy-prompt");
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(btn.getAttribute("title")).toBe("Turn on AI access first (Preferences ▸ Privacy & integrations)");
    await act(async () => {
      fireEvent.click(btn);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(writes).toEqual([]);
    // Copying doesn't turn access on: that stays a choice made in Preferences.
    expect(useAiConnectorStore.getState().enabled).toBe(false);

    await act(async () => {
      await useAiConnectorStore.getState().setEnabled(true);
      await new Promise((r) => setTimeout(r, 0));
    });
    const on = screen.getByTestId("ai-copy-prompt");
    expect(on.getAttribute("aria-disabled")).toBe("false");
    await act(async () => {
      fireEvent.click(on);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("- command: /h/.sleap-app/bin/sleap-mcp");
  });
});

describe("AI app approval", () => {
  // Why: each AI app needs the user's one-time OK; it is remembered and can be revoked.
  it("asks once per app, remembers the answer, and can revoke it", async () => {
    const st = () => useAiConnectorStore.getState();
    useAiConnectorStore.setState({ enabled: true });
    const waiting = waitForDecision("cursor-vscode", "Cursor", 1000);
    expect(st().pending).toEqual([{ name: "cursor-vscode", label: "Cursor" }]);
    st().requestApproval("cursor-vscode", "Cursor"); // a second session of the same app: still one question
    expect(st().pending).toHaveLength(1);
    st().decide("cursor-vscode", true);
    expect(await waiting).toBe("allowed");
    expect(st().pending).toEqual([]);
    expect(await waitForDecision("cursor-vscode", "Cursor", 10)).toBe("allowed");
    st().revoke("cursor-vscode");
    expect(st().clients["cursor-vscode"]).toBeUndefined();
    expect(await waitForDecision("cursor-vscode", "Cursor", 10)).toBe("timeout");
  });

  // Why: "Don't allow" is remembered too; turning access off answers anything still waiting.
  it("remembers a denial and gives up when access is turned off", async () => {
    fakeBackend("main");
    const st = () => useAiConnectorStore.getState();
    await st().setEnabled(true);
    st().requestApproval("x", "X");
    st().decide("x", false);
    expect(await waitForDecision("x", "X", 10)).toBe("denied");
    const waiting = waitForDecision("y", "Y", 1000);
    await st().setEnabled(false);
    expect(await waiting).toBe("denied");
    expect(st().pending).toEqual([]);
  });

  // Why: decisions persist; who is waiting never does. Who is active is shared with other windows
  // (so a window taking AI apps over shows them at once) but a relaunch starts with nobody connected.
  it("persists the switch, the decisions and the levels; activity is shared but not restored", () => {
    type Opts = { partialize: (s: unknown) => unknown; merge: (saved: unknown, current: unknown) => { activity: unknown } };
    const opts = (useAiConnectorStore as unknown as { persist: { getOptions: () => Opts } }).persist.getOptions();
    const kept = opts.partialize({ ...useAiConnectorStore.getState(), pending: [{ name: "a", label: "A" }] });
    expect(Object.keys(kept as object).sort()).toEqual(["activity", "clients", "enabled", "levels"]);
    const restored = opts.merge({ enabled: true, activity: { x: { label: "X", lastSeen: 1 } } }, useAiConnectorStore.getState());
    expect(restored.activity).toEqual({});
  });

  // Why: a revoke (or Allow) made in another window must reach the window answering AI apps, and its next save must not undo it.
  it("takes decisions saved by another window", async () => {
    const st = () => useAiConnectorStore.getState();
    useAiConnectorStore.setState({ enabled: true });
    st().decide("cursor", true);
    syncAiConnectorFromStorage(JSON.stringify({ state: { enabled: true, clients: {} }, version: 0 }));
    expect(st().clients.cursor).toBeUndefined();
    st().noteActivity("cursor", "Cursor");
    expect(st().clients.cursor).toBeUndefined();
    // An app allowed elsewhere stops waiting here.
    const waiting = waitForDecision("zed", "Zed", 1000);
    syncAiConnectorFromStorage(
      JSON.stringify({ state: { enabled: true, clients: { zed: { name: "zed", label: "Zed", decision: "allowed", decidedAt: 1 } } } }),
    );
    expect(await waiting).toBe("allowed");
    expect(st().pending).toEqual([]);
    // Junk is ignored.
    syncAiConnectorFromStorage("not json");
    syncAiConnectorFromStorage(null);
    expect(st().clients.zed?.decision).toBe("allowed");
  });

  // Why: turning a level off in another window must stop AI apps here too, not be undone by this window's next save.
  it("takes levels saved by another window", () => {
    useAiConnectorStore.setState({ enabled: true, levels: { navigate: true } });
    expect(currentLevels().has("navigate")).toBe(true);
    syncAiConnectorFromStorage(JSON.stringify({ state: { enabled: true, clients: {}, levels: {} }, version: 0 }));
    expect(currentLevels().has("navigate")).toBe(false);
    useAiConnectorStore.getState().noteActivity("cursor", "Cursor");
    expect(currentLevels().has("navigate")).toBe(false);
  });

  // Why: the connected badge only lists apps that talked to SLEAP recently.
  it("lists recently active apps, newest first", () => {
    const now = 10_000_000;
    const list = activeClients(
      { a: { label: "A", lastSeen: now - 1000 }, b: { label: "B", lastSeen: now - 10 }, old: { label: "Old", lastSeen: now - ACTIVE_MS - 1 } },
      now,
    );
    expect(list.map((c) => c.name)).toEqual(["b", "a"]);
  });
});
