/**
 * Unit tests for Desktop quit & close-to-tray flows (`src/lib/quit.ts` +
 * `src/components/dialogs/QuitConfirmDialog.tsx`):
 * - Clean quit routes through `invokeCleanQuit` (`app_quit_clean`), never raw exit(0)
 * - Active managed-worker GPU jobs prompt the 3-option QuitConfirmDialog
 * - Close-to-tray intercepts last-window close ONLY when BOTH worker active AND close_to_tray enabled
 * - Multi-window close never hides to tray or kills the shared managed worker
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  handleWindowCloseRequest,
  quitApp,
  type QuitDesktopHooks,
  type WorkerQuitDecision,
} from "@/lib/quit";
import { QuitConfirmDialog } from "@/components/dialogs/QuitConfirmDialog";
import { useAppStore } from "@/stores/appStore";
import type { ManagedWorkerStatus } from "@/stores/managedWorkerStore";

function makeStatus(overrides: Partial<ManagedWorkerStatus> = {}): ManagedWorkerStatus {
  return {
    state: "stopped",
    pid: null,
    worker_name: null,
    node_id: null,
    network_scope: "lan",
    relay_host: null,
    port: null,
    shared_folders: [],
    paired_devices: [],
    running_jobs: 0,
    queued_jobs: 0,
    logs: [],
    external_workers: [],
    error: null,
    installed: true,
    sleap_connect_bin: "/usr/local/bin/sleap-connect",
    close_to_tray: false,
    local_gpu_busy: false,
    ...overrides,
  };
}

function makeHooks(overrides: Partial<QuitDesktopHooks> = {}) {
  const cleanQuitCalls: boolean[] = [];
  let hideCalls = 0;
  let destroyCalls = 0;
  let notifyCalls = 0;
  let confirmUnsavedCalls = 0;
  let confirmWorkerJobsCalls: number[] = [];

  const hooks: QuitDesktopHooks = {
    isTauri: true,
    async windowCount() {
      return 1;
    },
    async getManagedWorkerStatus() {
      return makeStatus();
    },
    getCloseToTrayPref() {
      return false;
    },
    async confirmUnsaved() {
      confirmUnsavedCalls += 1;
      return true;
    },
    async confirmOtherWindows() {
      return true;
    },
    async confirmActiveWorkerJobs(n) {
      confirmWorkerJobsCalls.push(n);
      return "stop-let-finish";
    },
    async hideCurrentWindow() {
      hideCalls += 1;
    },
    async destroyCurrentWindow() {
      destroyCalls += 1;
    },
    async invokeCleanQuit(cancel) {
      cleanQuitCalls.push(cancel);
    },
    notifyHiddenToTray() {
      notifyCalls += 1;
    },
    ...overrides,
  };

  return {
    hooks,
    cleanQuitCalls,
    get hideCalls() {
      return hideCalls;
    },
    get destroyCalls() {
      return destroyCalls;
    },
    get notifyCalls() {
      return notifyCalls;
    },
    get confirmUnsavedCalls() {
      return confirmUnsavedCalls;
    },
    confirmWorkerJobsCalls,
  };
}

beforeEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
});

afterEach(cleanup);

describe("quitApp active-worker-job flows", () => {
  it("routes directly to app_quit_clean(false) when no remote job is running", async () => {
    const h = makeHooks({
      getManagedWorkerStatus: async () => makeStatus({ state: "running", running_jobs: 0 }),
    });
    await quitApp(h.hooks);
    expect(h.confirmWorkerJobsCalls).toEqual([]);
    expect(h.cleanQuitCalls).toEqual([false]);
  });

  it("prompts on running_jobs > 0 and honors all 3 decisions", async () => {
    // 1. Stop serving & let GPU job finish -> cancelWorkerJobs = false
    const h1 = makeHooks({
      getManagedWorkerStatus: async () => makeStatus({ state: "running", running_jobs: 1 }),
      confirmActiveWorkerJobs: async () => "stop-let-finish",
    });
    await quitApp(h1.hooks);
    expect(h1.cleanQuitCalls).toEqual([false]);

    // 2. Cancel job & quit -> cancelWorkerJobs = true
    const h2 = makeHooks({
      getManagedWorkerStatus: async () => makeStatus({ state: "running", running_jobs: 2 }),
      confirmActiveWorkerJobs: async () => "cancel-and-quit",
    });
    await quitApp(h2.hooks);
    expect(h2.cleanQuitCalls).toEqual([true]);

    // 3. Stay open -> does NOT quit
    const h3 = makeHooks({
      getManagedWorkerStatus: async () => makeStatus({ state: "running", running_jobs: 1 }),
      confirmActiveWorkerJobs: async () => "stay-open",
    });
    await quitApp(h3.hooks);
    expect(h3.cleanQuitCalls).toEqual([]);
  });

  it("wires the 3-option QuitConfirmDialog UI buttons cleanly into quitApp", async () => {
    render(<QuitConfirmDialog />);
    const h = makeHooks({
      getManagedWorkerStatus: async () => makeStatus({ state: "running", running_jobs: 2 }),
      confirmActiveWorkerJobs: async (n) => {
        useAppStore.getState().set("workerQuitRunningJobs", n);
        useAppStore.getState().set("workerQuitConfirmOpen", true);
        return new Promise<WorkerQuitDecision>((resolve) => {
          const unsub = useAppStore.subscribe((s) => {
            if (!s.workerQuitConfirmOpen) {
              unsub();
              resolve("cancel-and-quit");
            }
          });
        });
      },
    });

    const quitPromise = quitApp(h.hooks);

    await waitFor(() =>
      expect(screen.getByTestId("worker-quit-confirm-dialog")).toBeInTheDocument(),
    );
    expect(
      screen.getByRole("button", { name: /Stop serving & let GPU job finish/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Cancel job & quit/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Stay open/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Cancel job & quit/i }));
    await quitPromise;
    expect(useAppStore.getState().workerQuitConfirmOpen).toBe(false);
    expect(h.cleanQuitCalls).toEqual([true]);
  });
});

describe("handleWindowCloseRequest close-to-tray and active-job flows", () => {
  it("hides the last window to tray ONLY when BOTH worker is running AND close_to_tray is enabled", async () => {
    let prevented = 0;
    const h = makeHooks({
      windowCount: async () => 1,
      getManagedWorkerStatus: async () =>
        makeStatus({ state: "running", running_jobs: 1, close_to_tray: true }),
      getCloseToTrayPref: () => true,
    });

    await handleWindowCloseRequest({ preventDefault: () => void (prevented += 1) }, h.hooks);

    expect(prevented).toBe(1);
    expect(h.hideCalls).toBe(1);
    expect(h.notifyCalls).toBe(1);
    expect(h.confirmUnsavedCalls).toBe(0);
    expect(h.confirmWorkerJobsCalls).toEqual([]);
    expect(h.cleanQuitCalls).toEqual([]);
  });

  it("does NOT hide to tray when worker is stopped even if close_to_tray pref is true", async () => {
    let prevented = 0;
    const h = makeHooks({
      windowCount: async () => 1,
      getManagedWorkerStatus: async () => makeStatus({ state: "stopped", close_to_tray: true }),
      getCloseToTrayPref: () => true,
    });

    await handleWindowCloseRequest({ preventDefault: () => void (prevented += 1) }, h.hooks);

    expect(prevented).toBe(1);
    expect(h.hideCalls).toBe(0);
    expect(h.cleanQuitCalls).toEqual([false]);
  });

  it("prompts on last-window close when close_to_tray is OFF and a remote job is running", async () => {
    let prevented = 0;
    const h = makeHooks({
      windowCount: async () => 1,
      getManagedWorkerStatus: async () =>
        makeStatus({ state: "running", running_jobs: 1, close_to_tray: false }),
      getCloseToTrayPref: () => false,
      confirmActiveWorkerJobs: async () => "cancel-and-quit",
    });

    await handleWindowCloseRequest({ preventDefault: () => void (prevented += 1) }, h.hooks);

    expect(prevented).toBe(1);
    expect(h.hideCalls).toBe(0);
    expect(h.cleanQuitCalls).toEqual([true]);
  });

  it("does NOT hide to tray or quit when sibling windows are still open", async () => {
    let prevented = 0;
    const h = makeHooks({
      windowCount: async () => 2,
      getManagedWorkerStatus: async () =>
        makeStatus({ state: "running", running_jobs: 1, close_to_tray: true }),
      getCloseToTrayPref: () => true,
    });

    await handleWindowCloseRequest({ preventDefault: () => void (prevented += 1) }, h.hooks);

    expect(prevented).toBe(0);
    expect(h.hideCalls).toBe(0);
    expect(h.cleanQuitCalls).toEqual([]);
  });
});
