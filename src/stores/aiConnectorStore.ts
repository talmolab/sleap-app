/**
 * "Allow AI agents to control SLEAP" (desktop only, off by default). On, the app
 * runs a loopback MCP endpoint (src-tauri/src/mcp_bridge.rs) that AI agents
 * (Claude Desktop, Cursor, VS Code, Codex, …) reach through the `sleap-mcp`
 * helper, and ONE window — the one that turned it on — answers it
 * (src/automation/mcpServer.ts).
 *
 * On top of the switch, each AI agent needs the user's one-time approval the
 * first time it connects (keyed on its MCP `clientInfo.name`). Approvals are
 * remembered and can be revoked.
 *
 * What AI agents may do comes in levels (automation/levels.ts): Look and
 * Suggest are on by default, Navigate / Edit / Run jobs only when the user
 * turns them on.
 *
 * The choice is remembered. At the next launch only the first window
 * ("main") turns it back on; windows opened later never take it over.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows } from "@/lib/settings/crossWindowStorage";
import { sleapCmd } from "@/lib/sleapPlugin";
import { enabledLevels, type Level, type LevelSwitches } from "@/automation/levels";

export interface McpInfo {
  port: number;
  url: string;
}

/** What the desktop endpoint reports (mcp_status / mcp_start). */
export interface McpStatus {
  running: boolean;
  info: McpInfo | null;
  /** Label of the window that answers AI agents. */
  owner: string | null;
  owner_alive: boolean;
  error: string | null;
  /** `claude mcp add-json …` (direct HTTP) with a headersHelper that reads this launch's token. */
  connect_command: string | null;
  /** The stable `sleap-mcp` launcher AI agents run, once written. */
  shim_path?: string | null;
  /** Why the launcher couldn't be written. */
  shim_error?: string | null;
}

export type Decision = "allowed" | "denied";

/** An AI agent the user decided on. */
export interface AiClient {
  /** `clientInfo.name` (the key). */
  name: string;
  /** What the user sees ("Cursor"). */
  label: string;
  decision: Decision;
  decidedAt: number;
}

/** An AI agent that connected this launch. */
export interface AiActivity {
  label: string;
  lastSeen: number;
}

/** Most AI agents waiting for an answer at once; others ask again on their next call. */
export const MAX_PENDING_APPROVALS = 10;

/** How long after its last request an AI agent still counts as connected. */
export const ACTIVE_MS = 30 * 60 * 1000;

/** The desktop side (swapped out in tests). */
export interface ConnectorBackend {
  start(opts: { newPort: boolean }): Promise<McpStatus>;
  stop(): Promise<void>;
  status(): Promise<McpStatus>;
  /** This window's label ("main" for the first window of a launch). */
  windowLabel(): Promise<string>;
  /** The levels changed: refresh what sleap-mcp shows while SLEAP is closed. */
  levelsChanged?(levels: ReadonlySet<Level>): Promise<void>;
}

const tauriBackend: ConnectorBackend = {
  async start({ newPort }) {
    const { invoke } = await import("@tauri-apps/api/core");
    const { startMcpInWindow, stopMcpInWindow, writeToolCache } = await import("@/automation/mcpServer");
    await startMcpInWindow();
    try {
      const status = await invoke<McpStatus>(sleapCmd("mcp_start"), { newPort });
      // What sleap-mcp shows AI agents while SLEAP is closed.
      void writeToolCache(currentLevels()).catch((e) => console.warn("Couldn't write the AI tool cache:", e));
      return status;
    } catch (e) {
      await stopMcpInWindow();
      throw e;
    }
  },
  async stop() {
    const { invoke } = await import("@tauri-apps/api/core");
    const { stopMcpInWindow } = await import("@/automation/mcpServer");
    await invoke(sleapCmd("mcp_stop"));
    await stopMcpInWindow();
  },
  async status() {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<McpStatus>(sleapCmd("mcp_status"));
  },
  async windowLabel() {
    const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    return getCurrentWebviewWindow().label;
  },
  async levelsChanged(levels) {
    const { writeToolCache } = await import("@/automation/mcpServer");
    await writeToolCache(levels);
  },
};

let backend: ConnectorBackend = tauriBackend;
export function setConnectorBackend(b: ConnectorBackend): void {
  backend = b;
}

/** The launch's first window: the only one that turns the connector back on. */
export const LAUNCH_WINDOW = "main";

interface ConnectorState {
  /** The user's choice (persisted, shared by all windows). */
  enabled: boolean;
  /** The endpoint as last reported. */
  status: McpStatus | null;
  /** This window's label, once known. */
  windowLabel: string | null;
  busy: boolean;
  error: string | null;
  /** The saved port is taken: the user can choose a new one. */
  portInUse: boolean;
  /** The port just changed: a direct-HTTP connect command must be run again. */
  portChanged: boolean;
  /** AI agents the user allowed or denied (persisted). */
  clients: Record<string, AiClient>;
  /** The permission levels the user changed from their defaults (persisted). */
  levels: Partial<LevelSwitches>;
  /** Turn a level on or off (locked levels stay on). */
  setLevel: (level: Level, on: boolean) => void;
  /** AI agents waiting for the user's Allow / Deny, oldest first. */
  pending: Array<{ name: string; label: string }>;
  /** AI agents that talked to SLEAP this launch. */
  activity: Record<string, AiActivity>;
  /** The "Connect an AI agent" dialog is open. */
  connectOpen: boolean;
  setConnectOpen: (open: boolean) => void;
  /** Turn on (this window answers AI agents) or off. */
  setEnabled: (on: boolean, opts?: { newPort?: boolean }) => Promise<void>;
  refresh: () => Promise<void>;
  /** At startup: turn it back on if it was left on, in the launch window only. */
  resume: () => Promise<void>;
  /** An AI agent connected: ask the user if it's new. */
  requestApproval: (name: string, label: string) => void;
  /** The user's Allow / Deny. */
  decide: (name: string, allow: boolean) => void;
  /** Forget an AI agent's approval (it must ask again). */
  revoke: (name: string) => void;
  /** An AI agent just made a request. */
  noteActivity: (name: string, label: string) => void;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The old "Allow Claude to control SLEAP" key: carry its on/off over once. */
const OLD_KEY = "sleap-claude-connector";
const KEY = "sleap-ai-connector";
try {
  if (typeof localStorage !== "undefined" && !localStorage.getItem(KEY)) {
    const old = localStorage.getItem(OLD_KEY);
    if (old) localStorage.setItem(KEY, old);
  }
} catch {
  // Storage blocked: start fresh.
}

export const useAiConnectorStore = create<ConnectorState>()(
  persist(
    (set, get) => ({
      enabled: false,
      status: null,
      windowLabel: null,
      busy: false,
      error: null,
      portInUse: false,
      portChanged: false,
      clients: {},
      levels: {},
      pending: [],
      activity: {},
      connectOpen: false,
      setConnectOpen: (connectOpen) => set({ connectOpen }),

      setEnabled: async (on, opts) => {
        if (get().busy) return;
        set({ busy: true, error: null, portInUse: false });
        try {
          if (on) {
            const before = get().status?.info?.port ?? null;
            const status = await backend.start({ newPort: opts?.newPort ?? false });
            const windowLabel = get().windowLabel ?? (await backend.windowLabel());
            set({
              enabled: true,
              status,
              windowLabel,
              portChanged: !!opts?.newPort && status.info?.port !== before,
            });
          } else {
            await backend.stop();
            // Unanswered approval requests go away with the connection.
            set({ enabled: false, status: null, portChanged: false, pending: [], activity: {} });
          }
        } catch (e) {
          const msg = message(e);
          const portInUse = msg.startsWith("PORT_IN_USE");
          set({
            // A failed start leaves it off; the choice stays "on" for a taken
            // port so a relaunch tries again once the port is free.
            enabled: portInUse ? get().enabled : on ? false : get().enabled,
            error: portInUse ? msg.replace(/^PORT_IN_USE:\s*/, "") : msg,
            portInUse,
          });
        } finally {
          set({ busy: false });
        }
      },

      refresh: async () => {
        try {
          const [status, windowLabel] = await Promise.all([
            backend.status(),
            get().windowLabel ? Promise.resolve(get().windowLabel!) : backend.windowLabel(),
          ]);
          set({ status, windowLabel });
        } catch {
          // Not desktop, or the command isn't there: leave the last state.
        }
      },

      resume: async () => {
        if (!get().enabled) return;
        const label = await backend.windowLabel();
        set({ windowLabel: label });
        // Windows opened later must not take AI agents away from the first one.
        if (label !== LAUNCH_WINDOW) {
          await get().refresh();
          return;
        }
        await get().setEnabled(true);
      },

      requestApproval: (name, label) => {
        const s = get();
        if (s.clients[name] || s.pending.some((p) => p.name === name)) return;
        if (s.pending.length >= MAX_PENDING_APPROVALS) return;
        set({ pending: [...s.pending, { name, label }] });
      },

      decide: (name, allow) => {
        const s = get();
        const label = s.pending.find((p) => p.name === name)?.label ?? s.clients[name]?.label ?? name;
        set({
          clients: { ...s.clients, [name]: { name, label, decision: allow ? "allowed" : "denied", decidedAt: Date.now() } },
          pending: s.pending.filter((p) => p.name !== name),
        });
      },

      revoke: (name) => {
        const clients = { ...get().clients };
        const activity = { ...get().activity };
        delete clients[name];
        delete activity[name];
        set({ clients, activity });
      },

      setLevel: (level, on) => {
        set({ levels: { ...get().levels, [level]: on } });
        if (get().enabled) {
          void backend.levelsChanged?.(currentLevels()).catch((e) => console.warn("Couldn't write the AI tool cache:", e));
        }
      },

      noteActivity: (name, label) => {
        set({ activity: { ...get().activity, [name]: { label, lastSeen: Date.now() } } });
      },
    }),
    {
      name: KEY,
      // Merged with other windows' saves. Not in the desktop preferences file:
      // approvals grant an app control of SLEAP, and anything that can write a
      // plain file shouldn't be able to grant that.
      storage: crossWindowStorage<Pick<ConnectorState, "enabled" | "clients" | "activity">>({ file: false }),
      // `activity` is shared too, so the window that takes AI agents over shows
      // who is connected right away, not only after their next request.
      partialize: (s) => ({ enabled: s.enabled, clients: s.clients, levels: s.levels, activity: s.activity }),
      // ...but a relaunch starts with nobody connected: the old sessions are gone.
      merge: (saved, current) => ({ ...current, ...(saved as Partial<ConnectorState>), activity: current.activity }),
    },
  ),
);

/**
 * Take what ANOTHER window saved (on/off, approvals, who is active; later steps add more).
 * Every window keeps its own in-memory copy and the persist middleware saves
 * it on any change, so without this a revoke made in a second window is
 * ignored by the window answering AI agents, and undone by its next save.
 * Takes the raw stored value (`storage` event `newValue`).
 */
export function syncAiConnectorFromStorage(newValue: string | null): void {
  let saved: unknown;
  try {
    saved = newValue ? (JSON.parse(newValue) as { state?: unknown }).state : null;
  } catch {
    return;
  }
  adoptSaved(saved);
}

/** Take another window's saved state (from its `storage` event, or found while saving). */
function adoptSaved(saved: unknown): void {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
  const theirs = saved as Partial<ConnectorState>;
  const clients = theirs.clients && typeof theirs.clients === "object" ? theirs.clients : get().clients;
  useAiConnectorStore.setState({
    ...theirs,
    clients,
    // An app decided in the other window isn't waiting here any more.
    pending: get().pending.filter((p) => !clients[p.name]),
  });
  function get() {
    return useAiConnectorStore.getState();
  }
}

followOtherWindows(useAiConnectorStore, { adopt: adoptSaved });

/**
 * Wait for the user's Allow / Deny for `name` (asking if needed). Resolves
 * "timeout" after `ms` so a request never outlives the bridge's 60 s limit.
 */
export function waitForDecision(name: string, label: string, ms: number): Promise<Decision | "timeout"> {
  const store = useAiConnectorStore;
  const now = store.getState().clients[name];
  if (now) return Promise.resolve(now.decision);
  store.getState().requestApproval(name, label);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      unsub();
      resolve("timeout");
    }, ms);
    const unsub = store.subscribe((s) => {
      const c = s.clients[name];
      if (c) {
        clearTimeout(timer);
        unsub();
        resolve(c.decision);
      } else if (!s.enabled) {
        clearTimeout(timer);
        unsub();
        resolve("denied");
      }
    });
  });
}

/** AI agents that made a request recently, most recent first. */
export function activeClients(activity: Record<string, AiActivity>, now = Date.now()): Array<{ name: string } & AiActivity> {
  return Object.entries(activity)
    .filter(([, a]) => now - a.lastSeen < ACTIVE_MS)
    .map(([name, a]) => ({ name, ...a }))
    .sort((a, b) => b.lastSeen - a.lastSeen);
}

/** Whether this window is the one answering AI agents. */
export function ownsConnector(s: Pick<ConnectorState, "status" | "windowLabel">): boolean {
  return !!s.status?.running && !!s.windowLabel && s.status.owner === s.windowLabel;
}

/** The levels that are on now (what AI agents may see and call). */
export function currentLevels(): ReadonlySet<Level> {
  return enabledLevels(useAiConnectorStore.getState().levels);
}
