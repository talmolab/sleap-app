import { isTauri } from "./platform";
import { useAppStore } from "../stores/appStore";
import { hasUnsavedWork } from "./unsavedGuard";
import { markCleanShutdown } from "./diagnostics/sessionLog";
import { flushAnalyticsBeforeQuit, sealAnalyticsSync } from "./analytics";
import { sleapCmd } from "./sleapPlugin";
import { toast } from "./notify";
import {
  isManagedWorkerActive,
  shouldHideToTray,
  useManagedWorkerStore,
  type ManagedWorkerStatus,
} from "../stores/managedWorkerStore";

let pendingQuitResolve: ((confirmed: boolean) => void) | null = null;

/** Resolve the pending unsaved-changes quit confirmation. Called by the UI. */
export function resolveQuitConfirm(confirmed: boolean) {
  if (pendingQuitResolve) {
    pendingQuitResolve(confirmed);
    pendingQuitResolve = null;
  }
}

export type WorkerQuitDecision = "stop-let-finish" | "cancel-and-quit" | "stay-open";

let pendingWorkerQuitResolve: ((decision: WorkerQuitDecision) => void) | null = null;

/** Resolve the pending active-worker-job quit confirmation. Called by the UI. */
export function resolveWorkerQuitConfirm(decision: WorkerQuitDecision) {
  if (pendingWorkerQuitResolve) {
    pendingWorkerQuitResolve(decision);
    pendingWorkerQuitResolve = null;
  }
}

async function confirmUnsaved(): Promise<boolean> {
  const store = useAppStore.getState();
  // Also prompt when a browser large-pkg labels draft has edits saved locally
  // but not yet exported to disk. (On desktop pendingExport is always false, so
  // this is unchanged there.) Quit does NOT delete the draft — it should survive
  // for a future resume-on-open.
  if (!hasUnsavedWork(store)) return true;

  store.set("quitConfirmOpen", true);
  return new Promise<boolean>((resolve) => {
    pendingQuitResolve = resolve;
  });
}

async function confirmActiveWorkerJobs(runningJobs: number): Promise<WorkerQuitDecision> {
  const store = useAppStore.getState();
  store.set("workerQuitRunningJobs", runningJobs);
  store.set("workerQuitConfirmOpen", true);
  return new Promise<WorkerQuitDecision>((resolve) => {
    pendingWorkerQuitResolve = resolve;
  });
}

/** Injectable desktop lifecycle hooks (seam for unit tests). */
export interface QuitDesktopHooks {
  isTauri: boolean;
  windowCount(): Promise<number>;
  getManagedWorkerStatus(): Promise<ManagedWorkerStatus | null>;
  getCloseToTrayPref(): boolean;
  confirmUnsaved(): Promise<boolean>;
  confirmOtherWindows(): Promise<boolean>;
  confirmActiveWorkerJobs(runningJobs: number): Promise<WorkerQuitDecision>;
  hideCurrentWindow(): Promise<void>;
  destroyCurrentWindow(): Promise<void>;
  invokeCleanQuit(cancelWorkerJobs: boolean): Promise<void>;
  notifyHiddenToTray(): void;
}

/** Minimal CloseRequested event shape for `handleWindowCloseRequest`. */
export interface CloseRequestEventLike {
  preventDefault(): void;
  isPreventDefault?(): boolean;
}

function defaultDesktopHooks(): QuitDesktopHooks {
  return {
    isTauri,
    async windowCount() {
      try {
        const { getAllWebviewWindows } = await import("@tauri-apps/api/webviewWindow");
        return (await getAllWebviewWindows()).length;
      } catch {
        return 1;
      }
    },
    async getManagedWorkerStatus() {
      const store = useManagedWorkerStore.getState();
      // Only pay an IPC refresh when the worker is known active (or not yet queried);
      // avoids stalling close when the worker is stopped.
      if (store.status && !isManagedWorkerActive(store.status)) {
        return store.status;
      }
      return store.refresh();
    },
    getCloseToTrayPref() {
      return useManagedWorkerStore.getState().closeToTray;
    },
    confirmUnsaved,
    async confirmOtherWindows() {
      return confirmOtherWindows(await tauriQuitPeers());
    },
    confirmActiveWorkerJobs,
    async hideCurrentWindow() {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().hide();
    },
    async destroyCurrentWindow() {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().destroy();
    },
    async invokeCleanQuit(cancelWorkerJobs: boolean) {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke(sleapCmd("app_quit_clean"), { cancelWorkerJobs });
    },
    notifyHiddenToTray() {
      toast.info("SLEAP is still sharing this computer in the menu bar / system tray.");
    },
  };
}

let customHooks: QuitDesktopHooks | null = null;

/** Override desktop quit hooks in unit tests (pass `null` to restore defaults). */
export function setQuitDesktopHooks(hooks: QuitDesktopHooks | null): void {
  customHooks = hooks;
}

function activeHooks(): QuitDesktopHooks {
  return customHooks ?? defaultDesktopHooks();
}

async function forceQuit(opts?: {
  cancelWorkerJobs?: boolean;
  hooks?: QuitDesktopHooks;
}): Promise<void> {
  const hooks = opts?.hooks ?? activeHooks();
  const cancelWorkerJobs = opts?.cancelWorkerJobs ?? false;
  // Mark the diagnostics session clean and run a bounded analytics flush
  // BEFORE exiting so intentional quits never look like crashes and short
  // sessions deliver their final batch promptly.
  await Promise.all([markCleanShutdown(), flushAnalyticsBeforeQuit()]);
  if (hooks.isTauri) {
    // Route through Rust `app_quit_clean` (instead of plugin-process `exit(0)`)
    // so ManagedWorker + OverlayServe/ZmqRelay/ProgressRelay + session.running
    // are torn down cleanly before process exit.
    await hooks.invokeCleanQuit(cancelWorkerJobs);
  } else {
    window.close();
  }
}

/**
 * Resolve what to do if the Desktop managed worker has active running jobs
 * before quitting. Returns `{ proceed: false }` if the user chose "Stay open",
 * or `{ proceed: true, cancelWorkerJobs }` otherwise.
 */
async function resolveManagedWorkerBeforeQuit(
  hooks: QuitDesktopHooks,
  prefetchedStatus?: ManagedWorkerStatus | null,
): Promise<{ proceed: boolean; cancelWorkerJobs: boolean }> {
  if (!hooks.isTauri) return { proceed: true, cancelWorkerJobs: false };
  const status =
    prefetchedStatus !== undefined
      ? prefetchedStatus
      : await hooks.getManagedWorkerStatus().catch(() => null);
  if (isManagedWorkerActive(status) && (status?.running_jobs ?? 0) > 0) {
    const decision = await hooks.confirmActiveWorkerJobs(status!.running_jobs);
    if (decision === "stay-open") {
      return { proceed: false, cancelWorkerJobs: false };
    }
    return { proceed: true, cancelWorkerJobs: decision === "cancel-and-quit" };
  }
  return { proceed: true, cancelWorkerJobs: false };
}

// ── Quit across windows ─────────────────────────────────────────────────────
// Each desktop window is its own JS heap with its own project, but Quit exits
// the whole process — so the quitting window must ask every OTHER window about
// ITS unsaved work too. Request/reply over targeted Tauri events:
//   requester → window  QUIT_ASK    { id, to, from }
//   window → requester  QUIT_REPLY  { id, phase: "ack", dirty }       (at once)
//                       QUIT_REPLY  { id, phase: "decision", proceed } (if dirty,
//                                    after that window's own Quit prompt)
const QUIT_ASK = "quit-ask";
const QUIT_REPLY = "quit-reply";
/** How long to wait for a window to acknowledge. A window that never answers
 *  (no listener — still booting) has no project of its own to lose. The
 *  user's decision itself is never timed out. */
const QUIT_ACK_TIMEOUT_MS = 5000;

interface QuitAsk { id: string; to: string; from: string }
type QuitReply =
  | { id: string; phase: "ack"; dirty: boolean }
  | { id: string; phase: "decision"; proceed: boolean };

/** How the quitting window reaches its peers (a seam for tests). */
export interface QuitPeers {
  /** Labels of every window except this one. */
  otherWindows(): Promise<string[]>;
  /** Ask `label` about unsaved work: null if it didn't answer in time; else
   *  whether it's dirty and, when it is, its user's Quit decision. */
  ask(label: string): Promise<{ dirty: boolean; decision: Promise<boolean> } | null>;
}

/**
 * Walk the other windows one at a time; each one with unsaved work shows its
 * own Quit prompt. Resolves false as soon as any user cancels, true once every
 * window agreed (or had nothing to lose).
 */
export async function confirmOtherWindows(peers: QuitPeers): Promise<boolean> {
  for (const label of await peers.otherWindows()) {
    const reply = await peers.ask(label);
    if (!reply?.dirty) continue;
    if (!(await reply.decision)) return false;
  }
  return true;
}

async function tauriQuitPeers(): Promise<QuitPeers> {
  const { getCurrentWebviewWindow, getAllWebviewWindows } = await import(
    "@tauri-apps/api/webviewWindow"
  );
  const { emitTo } = await import("@tauri-apps/api/event");
  const me = getCurrentWebviewWindow();
  return {
    async otherWindows() {
      try {
        return (await getAllWebviewWindows()).map((w) => w.label).filter((l) => l !== me.label);
      } catch (err) {
        console.warn("[quit] window enumeration failed; checking this window only:", err);
        return [];
      }
    },
    async ask(label) {
      const id = crypto.randomUUID();
      let onAck!: (dirty: boolean) => void;
      let onDecision!: (proceed: boolean) => void;
      const ack = new Promise<boolean>((r) => (onAck = r));
      const decision = new Promise<boolean>((r) => (onDecision = r));
      const unlisten = await me.listen<QuitReply>(QUIT_REPLY, ({ payload }) => {
        if (payload?.id !== id) return;
        if (payload.phase === "ack") onAck(payload.dirty);
        else onDecision(payload.proceed);
      });
      await emitTo(label, QUIT_ASK, { id, to: label, from: me.label } satisfies QuitAsk);
      const dirty = await Promise.race([
        ack,
        new Promise<null>((r) => setTimeout(() => r(null), QUIT_ACK_TIMEOUT_MS)),
      ]);
      if (!dirty) {
        unlisten();
        return dirty === null ? null : { dirty: false, decision: Promise.resolve(true) };
      }
      return { dirty: true, decision: decision.finally(unlisten) };
    },
  };
}

/**
 * Answer other windows' Quit checks: report whether this window has unsaved
 * work and, if so, bring it forward and ask its user. Call once at startup.
 */
async function setupQuitPeerListener(): Promise<void> {
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const { emitTo } = await import("@tauri-apps/api/event");
  const me = getCurrentWebviewWindow();
  await me.listen<QuitAsk>(QUIT_ASK, async ({ payload }) => {
    if (!payload || payload.to !== me.label) return;
    const reply = (r: QuitReply) => emitTo(payload.from, QUIT_REPLY, r);
    const dirty = hasUnsavedWork(useAppStore.getState());
    await reply({ id: payload.id, phase: "ack", dirty });
    if (!dirty) return;
    const { focusWindow } = await import("./windowRouting");
    await focusWindow(me.label);
    const proceed = await confirmUnsaved();
    await reply({ id: payload.id, phase: "decision", proceed });
  });
}

/**
 * Quit the WHOLE app, prompting in every window that has unsaved changes AND
 * prompting if the Desktop-managed worker has active running GPU jobs.
 */
export async function quitApp(hooksOverride?: QuitDesktopHooks): Promise<void> {
  const hooks = hooksOverride ?? activeHooks();
  if (!(await hooks.confirmUnsaved())) return;
  if (hooks.isTauri && !(await hooks.confirmOtherWindows())) return;
  const { proceed, cancelWorkerJobs } = await resolveManagedWorkerBeforeQuit(hooks);
  if (!proceed) return;
  await forceQuit({ cancelWorkerJobs, hooks });
}

/**
 * Handle a single window's native close request (title bar X / Cmd+W).
 *
 * - If other windows are open: only check unsaved work in this window and close
 *   just this window (never stop the shared managed worker or hide to tray).
 * - If this is the LAST window:
 *   1. If BOTH managed worker is active AND `close_to_tray` is enabled: hide to
 *      tray (`window.hide()`) preserving all unsaved edits in memory!
 *   2. Otherwise: prompt unsaved work (if dirty), prompt active managed-worker
 *      GPU jobs (if `running_jobs > 0`), and route through `app_quit_clean`!
 */
export async function handleWindowCloseRequest(
  event: CloseRequestEventLike,
  hooksOverride?: QuitDesktopHooks,
): Promise<void> {
  const hooks = hooksOverride ?? activeHooks();
  sealAnalyticsSync();

  if (!hooks.isTauri) {
    if (hasUnsavedWork(useAppStore.getState())) {
      event.preventDefault();
      if (await hooks.confirmUnsaved()) {
        window.close();
      }
    }
    return;
  }

  const count = await hooks.windowCount();
  if (count > 1) {
    // Sibling windows remain open: only guard this window's unsaved work.
    if (!hasUnsavedWork(useAppStore.getState())) return;
    event.preventDefault();
    if (await hooks.confirmUnsaved()) {
      await flushAnalyticsBeforeQuit();
      await hooks.destroyCurrentWindow();
    }
    return;
  }

  // Last window: always prevent the default raw destroy so we control close-to-tray,
  // active-job confirmation, and clean Rust teardown (`app_quit_clean`).
  event.preventDefault();

  const status = await hooks.getManagedWorkerStatus().catch(() => null);
  if (shouldHideToTray(status, hooks.getCloseToTrayPref())) {
    await hooks.hideCurrentWindow();
    hooks.notifyHiddenToTray();
    return;
  }

  if (!(await hooks.confirmUnsaved())) return;

  const { proceed, cancelWorkerJobs } = await resolveManagedWorkerBeforeQuit(hooks, status);
  if (!proceed) return;

  await forceQuit({ cancelWorkerJobs, hooks });
}

/**
 * Listen for the native window close event (title bar X) and intercept it for
 * close-to-tray, unsaved-changes confirmation, active managed-worker jobs, and
 * clean sidecar teardown. Call once at app startup.
 */
export async function setupCloseHandler(): Promise<void> {
  if (!isTauri) return;

  await setupQuitPeerListener().catch((err) =>
    console.warn("[quit] couldn't listen for other windows' quit checks:", err),
  );

  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const appWindow = getCurrentWindow();

  await appWindow.onCloseRequested(async (event) => {
    await handleWindowCloseRequest(event);
  });
}
