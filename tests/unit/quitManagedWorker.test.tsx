/**
 * Unit tests for Desktop quit & close-to-tray flows (`src/lib/quit.ts` +
 * `src/components/dialogs/QuitConfirmDialog.tsx`):
 * - Clean quit routes through `invokeCleanQuit` (`app_quit_clean`), never raw exit(0)
 * - Active managed-worker GPU jobs prompt the shared running-job dialog
 *   (src/lib/managedWorkerStop.ts), 3 options; 2 where "let finish" is unsupported (Windows)
 * - Close-to-tray intercepts last-window close ONLY when the worker is active,
 *   close_to_tray is enabled AND a tray icon exists (tray_available)
 * - Multi-window close never hides to tray or kills the shared managed worker
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { handleWindowCloseRequest, quitApp, type QuitDesktopHooks } from "@/lib/quit";
import { showWorkerStopPrompt, type WorkerStopPromptRequest } from "@/lib/managedWorkerStop";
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
    tray_available: true,
    local_gpu_busy: false,
    let_jobs_finish_supported: true,
    ...overrides,
  };
}

function makeHooks(overrides: Partial<QuitDesktopHooks> = {}) {
  const cleanQuitCalls: boolean[] = [];
  let hideCalls = 0;
  let destroyCalls = 0;
  let notifyCalls = 0;
  let confirmUnsavedCalls = 0;
  const confirmWorkerJobsCalls: number[] = [];
  const confirmWorkerJobsRequests: WorkerStopPromptRequest[] = [];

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
    async confirmActiveWorkerJobs(req) {
      confirmWorkerJobsCalls.push(req.runningJobs);
      confirmWorkerJobsRequests.push(req);
      return "let-finish";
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
    confirmWorkerJobsRequests,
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
      confirmActiveWorkerJobs: async () => "let-finish",
    });
    await quitApp(h1.hooks);
    expect(h1.cleanQuitCalls).toEqual([false]);

    // 2. Cancel job & quit -> cancelWorkerJobs = true
    const h2 = makeHooks({
      getManagedWorkerStatus: async () => makeStatus({ state: "running", running_jobs: 2 }),
      confirmActiveWorkerJobs: async () => "cancel-jobs",
    });
    await quitApp(h2.hooks);
    expect(h2.cleanQuitCalls).toEqual([true]);

    // 3. Stay open -> does NOT quit
    const h3 = makeHooks({
      getManagedWorkerStatus: async () => makeStatus({ state: "running", running_jobs: 1 }),
      confirmActiveWorkerJobs: async () => "keep",
    });
    await quitApp(h3.hooks);
    expect(h3.cleanQuitCalls).toEqual([]);
  });

  it("wires the real 3-option dialog (the shared stop prompt) into quitApp", async () => {
    render(<QuitConfirmDialog />);
    const h = makeHooks({
      getManagedWorkerStatus: async () => makeStatus({ state: "running", running_jobs: 2 }),
      confirmActiveWorkerJobs: showWorkerStopPrompt,
    });

    const quitPromise = quitApp(h.hooks);

    await waitFor(() =>
      expect(screen.getByTestId("worker-stop-confirm-dialog")).toBeInTheDocument(),
    );
    expect(screen.getByText(/running 2 jobs for SLEAP Connect/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Quit, let the job finish/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Cancel the job and quit/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Stay open/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Cancel the job and quit/i }));
    await quitPromise;
    expect(useAppStore.getState().workerStopConfirmOpen).toBe(false);
    expect(h.cleanQuitCalls).toEqual([true]);
  });

  it("where letting the job finish isn't supported (Windows), offers only cancel or stay", async () => {
    render(<QuitConfirmDialog />);
    const h = makeHooks({
      getManagedWorkerStatus: async () =>
        makeStatus({ state: "running", running_jobs: 1, let_jobs_finish_supported: false }),
      confirmActiveWorkerJobs: showWorkerStopPrompt,
    });
    const quitPromise = quitApp(h.hooks);
    await waitFor(() =>
      expect(screen.getByTestId("worker-stop-confirm-dialog")).toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: /let the job finish/i })).toBeNull();
    expect(screen.getByText(/stopping cancels it/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Stay open/i }));
    await quitPromise;
    expect(h.cleanQuitCalls).toEqual([]);
  });

  it("a stray let-finish where unsupported still cancels, matching what the prompt said", async () => {
    const h = makeHooks({
      getManagedWorkerStatus: async () =>
        makeStatus({ state: "running", running_jobs: 1, let_jobs_finish_supported: false }),
      confirmActiveWorkerJobs: async () => "let-finish",
    });
    await quitApp(h.hooks);
    expect(h.cleanQuitCalls).toEqual([true]);
  });

  it("asks even with 0 known jobs when the last status check failed", async () => {
    const h = makeHooks({
      getManagedWorkerStatus: async () =>
        makeStatus({ state: "running", running_jobs: 0, status_error: "timed out" }),
      confirmActiveWorkerJobs: async (req) => {
        expect(req.jobsUncertain).toBe(true);
        return "keep";
      },
    });
    await quitApp(h.hooks);
    expect(h.cleanQuitCalls).toEqual([]);
  });
});

describe("handleWindowCloseRequest close-to-tray and active-job flows", () => {
  it("hides the last window to tray ONLY when the worker runs, close_to_tray is on AND a tray icon exists", async () => {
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

  it("never hides when no tray icon exists: it goes through the quit prompt instead", async () => {
    let prevented = 0;
    const h = makeHooks({
      windowCount: async () => 1,
      getManagedWorkerStatus: async () =>
        makeStatus({ state: "running", running_jobs: 1, close_to_tray: true, tray_available: false }),
      getCloseToTrayPref: () => true,
    });

    await handleWindowCloseRequest({ preventDefault: () => void (prevented += 1) }, h.hooks);

    expect(prevented).toBe(1);
    expect(h.hideCalls).toBe(0);
    expect(h.confirmWorkerJobsCalls).toEqual([1]);
    expect(h.cleanQuitCalls).toEqual([false]);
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
      confirmActiveWorkerJobs: async () => "cancel-jobs",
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
  it("asks on last-window close when the worker status can't be read at all", async () => {
    let prevented = 0;
    const h = makeHooks({
      windowCount: async () => 1,
      getManagedWorkerStatus: async () => {
        throw new Error("IPC down");
      },
      confirmActiveWorkerJobs: async (req) => {
        expect(req.jobsUncertain).toBe(true);
        return "keep";
      },
    });
    await handleWindowCloseRequest({ preventDefault: () => void (prevented += 1) }, h.hooks);
    expect(prevented).toBe(1);
    expect(h.cleanQuitCalls).toEqual([]);
  });
});
