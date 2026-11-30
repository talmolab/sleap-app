/**
 * The single stop path for "Share This Computer" (src/lib/managedWorkerStop.ts):
 * every user-initiated stop asks first while a remote job runs, honours the
 * answer, and never offers "let the job finish" where it isn't supported.
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import {
  planWorkerStop,
  requestStopOtherWorkers,
  requestStopServing,
  stopServingBeforeAppRestart,
  type WorkerStopDecision,
  type WorkerStopPromptRequest,
} from "@/lib/managedWorkerStop";
import {
  resetManagedWorkerBackend,
  setManagedWorkerBackend,
  useManagedWorkerStore,
  type ManagedWorkerBackend,
  type ManagedWorkerStatus,
} from "@/stores/managedWorkerStore";

function status(overrides: Partial<ManagedWorkerStatus> = {}): ManagedWorkerStatus {
  return {
    state: "running",
    pid: 1,
    worker_name: null,
    node_id: null,
    network_scope: "local",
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
    sleap_connect_bin: "/bin/sleap-connect",
    close_to_tray: false,
    local_gpu_busy: false,
    let_jobs_finish_supported: true,
    ...overrides,
  };
}

function backendWith(current: ManagedWorkerStatus) {
  const calls: string[] = [];
  const unused = async (): Promise<never> => {
    throw new Error("unused");
  };
  const backend: ManagedWorkerBackend = {
    async status() {
      calls.push("status");
      return current;
    },
    start: unused,
    async stop(opts) {
      calls.push(`stop:${opts?.cancelJobs ? "cancel" : "keep-jobs"}`);
      return status({ state: "stopped" });
    },
    pairCode: unused,
    revokeClient: unused,
    stopExternal: unused,
    async setCloseToTray() {
      return current;
    },
    async listenStatus() {
      return () => {};
    },
  };
  return { backend, calls };
}

function answering(decision: WorkerStopDecision) {
  const asked: WorkerStopPromptRequest[] = [];
  return {
    asked,
    prompt: async (req: WorkerStopPromptRequest) => {
      asked.push(req);
      return decision;
    },
  };
}

beforeEach(() => {
  useManagedWorkerStore.setState({ status: null, busy: false, error: null, refreshError: null });
});
afterEach(() => resetManagedWorkerBackend());

describe("planWorkerStop", () => {
  it("doesn't ask when nothing is shared or no job runs", async () => {
    const a = answering("keep");
    expect(await planWorkerStop(status({ state: "stopped" }), "stop", a.prompt)).toEqual({
      proceed: true,
      cancelJobs: false,
      active: false,
    });
    expect(await planWorkerStop(status(), "quit", a.prompt)).toEqual({
      proceed: true,
      cancelJobs: false,
      active: true,
    });
    expect(a.asked).toEqual([]);
  });

  it("asks with the context and job count, and maps each answer", async () => {
    const s = status({ running_jobs: 2 });
    const keep = answering("keep");
    expect((await planWorkerStop(s, "restart", keep.prompt)).proceed).toBe(false);
    expect(keep.asked[0]).toEqual({
      runningJobs: 2,
      context: "restart",
      canLetFinish: true,
      jobsUncertain: false,
    });
    expect((await planWorkerStop(s, "stop", answering("let-finish").prompt)).cancelJobs).toBe(false);
    expect((await planWorkerStop(s, "stop", answering("cancel-jobs").prompt)).cancelJobs).toBe(true);
  });

  it("where unsupported, never lets a job 'finish': the stop cancels it", async () => {
    const s = status({ running_jobs: 1, let_jobs_finish_supported: false });
    const a = answering("let-finish");
    const plan = await planWorkerStop(s, "stop", a.prompt);
    expect(a.asked[0].canLetFinish).toBe(false);
    expect(plan).toEqual({ proceed: true, cancelJobs: true, active: true });
  });

  it("asks when the job count is unknown (status check failed)", async () => {
    const a = answering("keep");
    await planWorkerStop(status({ running_jobs: 0, status_error: "timeout" }), "stop", a.prompt);
    expect(a.asked[0].jobsUncertain).toBe(true);
  });
});

describe("requestStopServing / stopServingBeforeAppRestart", () => {
  it("refreshes first, so a job that started since the last poll is seen", async () => {
    useManagedWorkerStore.setState({ status: status({ running_jobs: 0 }) });
    const fake = backendWith(status({ running_jobs: 1 }));
    setManagedWorkerBackend(fake.backend);
    const a = answering("keep");
    expect(await requestStopServing("stop", a.prompt)).toBe(false);
    expect(fake.calls).toEqual(["status"]);
    expect(a.asked[0].runningJobs).toBe(1);
  });

  it("stops with the chosen job handling", async () => {
    useManagedWorkerStore.setState({ status: status({ running_jobs: 1 }) });
    const fake = backendWith(status({ running_jobs: 1 }));
    setManagedWorkerBackend(fake.backend);
    expect(await requestStopServing("stop", answering("cancel-jobs").prompt)).toBe(true);
    expect(fake.calls).toContain("stop:cancel");
  });

  it("an update restart asks, and 'Not now' keeps sharing and blocks the restart", async () => {
    useManagedWorkerStore.setState({ status: status({ running_jobs: 1 }) });
    const fake = backendWith(status({ running_jobs: 1 }));
    setManagedWorkerBackend(fake.backend);
    const a = answering("keep");
    expect(await stopServingBeforeAppRestart(a.prompt)).toBe(false);
    expect(a.asked[0].context).toBe("update");
    expect(fake.calls.some((c) => c.startsWith("stop:"))).toBe(false);

    expect(await stopServingBeforeAppRestart(answering("let-finish").prompt)).toBe(true);
    expect(fake.calls).toContain("stop:keep-jobs");
  });

  it("does nothing (and allows the restart) when sharing is off", async () => {
    useManagedWorkerStore.setState({ status: status({ state: "stopped" }) });
    const fake = backendWith(status({ state: "stopped" }));
    setManagedWorkerBackend(fake.backend);
    expect(await stopServingBeforeAppRestart(answering("keep").prompt)).toBe(true);
    expect(fake.calls).toEqual([]);
  });
});

describe("unknown job state asks instead of proceeding", () => {
  it("no status at all (the IPC failed) → asks, 'a job may be running'", async () => {
    const a = answering("keep");
    const plan = await planWorkerStop(null, "quit", a.prompt, { statusUncertain: true });
    expect(plan.proceed).toBe(false);
    expect(a.asked[0]).toMatchObject({ jobsUncertain: true, runningJobs: 0, context: "quit" });
  });

  it("a failed refresh with a cached active status asks even with 0 cached jobs", async () => {
    useManagedWorkerStore.setState({ status: status({ running_jobs: 0 }) });
    const fake = backendWith(status());
    setManagedWorkerBackend({
      ...fake.backend,
      async status() {
        throw new Error("IPC down");
      },
    });
    const a = answering("let-finish");
    expect(await requestStopServing("stop", a.prompt)).toBe(true);
    expect(a.asked[0].jobsUncertain).toBe(true);
    expect(fake.calls).toContain("stop:keep-jobs");
  });

  it("a failed refresh with a cached STOPPED status doesn't ask", async () => {
    useManagedWorkerStore.setState({ status: status({ state: "stopped" }) });
    const a = answering("keep");
    expect(await stopServingBeforeAppRestart(a.prompt)).toBe(true);
    expect(a.asked).toEqual([]);
  });
});

describe("requestStopOtherWorkers", () => {
  it("asks when the other worker runs a job and passes the choice through, by group", async () => {
    const other = {
      data_dir: "/d",
      pid: 9,
      hostname: "h",
      different_host: false,
      mode: "managed",
      background: false,
      worker_name: null,
      node_id: null,
      network_scope: null,
      relay_host: null,
      port: null,
      running_jobs: 1,
      queued_jobs: 0,
      parent_pid: 1234,
    };
    const calls: string[] = [];
    const fake = backendWith(status({ state: "stopped", other_app_workers: [other] }));
    setManagedWorkerBackend({
      ...fake.backend,
      async stopExternal(opts) {
        calls.push(`${opts?.which}:${opts?.cancelJobs ? "cancel" : "keep-jobs"}`);
        return status({ state: "stopped" });
      },
    });
    const keep = answering("keep");
    expect(await requestStopOtherWorkers("other_app", keep.prompt)).toBe(false);
    expect(keep.asked[0].context).toBe("other");
    expect(calls).toEqual([]);
    expect(await requestStopOtherWorkers("other_app", answering("cancel-jobs").prompt)).toBe(true);
    expect(calls).toEqual(["other_app:cancel"]);
  });
});
