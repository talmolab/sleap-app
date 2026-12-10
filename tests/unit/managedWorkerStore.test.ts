/**
 * Unit tests for `managedWorkerStore` (Wave 2 Desktop managed worker),
 * client-side folder validation, close-to-tray helpers, and `workerBadges`
 * `"managed"` -> `"Desktop"` badge rendering.
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import {
  _resetManagedWorkerSyncFlagForTests,
  isManagedWorkerActive,
  localGpuBlockReason,
  resetManagedWorkerBackend,
  setManagedWorkerBackend,
  shortWorkerFingerprint,
  shouldHideToTray,
  useManagedWorkerStore,
  validateClientSharedFolder,
  type ManagedWorkerBackend,
  type ManagedWorkerStatus,
} from "@/stores/managedWorkerStore";
import { workerLifecycleBadge } from "@/components/connect/workerBadges";
import type { WorkerInfo } from "@/lib/protocolV1/client";

function makeStatus(overrides: Partial<ManagedWorkerStatus> = {}): ManagedWorkerStatus {
  return {
    state: "stopped",
    pid: null,
    worker_name: null,
    node_id: null,
    network_scope: null,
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
    sleap_connect_bin: "/Users/test/.local/bin/sleap-connect",
    close_to_tray: false,
    local_gpu_busy: false,
    ...overrides,
  };
}

function makeFakeBackend(
  initial: ManagedWorkerStatus = makeStatus(),
  opts?: { startError?: string },
) {
  let current = { ...initial };
  const calls: string[] = [];
  const backend: ManagedWorkerBackend = {
    async status() {
      calls.push("status");
      return { ...current };
    },
    async start(startOpts) {
      calls.push(`start:${startOpts.networkScope}:${startOpts.sharedFolders.join(",")}`);
      if (opts?.startError) {
        throw new Error(opts.startError);
      }
      current = {
        ...current,
        state: "running",
        pid: 4242,
        node_id: "NODE1234567890abcd",
        worker_name: startOpts.workerName ?? "Workstation",
        network_scope: startOpts.networkScope,
        relay_host: startOpts.networkScope === "remote" ? "us.relay.sleap.ai" : null,
        port: 9631,
        shared_folders: [...startOpts.sharedFolders],
        error: null,
      };
      return { ...current };
    },
    async stop(stopOpts) {
      calls.push(`stop:${stopOpts?.cancelJobs ? "cancel" : "keep"}`);
      current = makeStatus({ close_to_tray: current.close_to_tray });
      return { ...current };
    },
    async pairCode() {
      calls.push("pairCode");
      return {
        code: "sleap1testpaircode",
        expires_at: Math.floor(Date.now() / 1000) + 600,
        node_id: current.node_id,
      };
    },
    async revokeClient(nodeId) {
      calls.push(`revoke:${nodeId}`);
      current = {
        ...current,
        paired_devices: current.paired_devices.filter((d) => d.node_id !== nodeId),
      };
      return { ...current };
    },
    async stopExternal(stopOpts) {
      calls.push(`stopExternal:${stopOpts?.cancelJobs ? "cancel" : "keep"}`);
      current = { ...current, external_workers: [], error: null };
      return { ...current };
    },
    async setCloseToTray(enabled) {
      calls.push(`setCloseToTray:${enabled}`);
      current = { ...current, close_to_tray: enabled };
      return { ...current };
    },
    async listenStatus() {
      return () => {};
    },
  };
  return { backend, calls, setCurrent: (s: ManagedWorkerStatus) => (current = s) };
}

beforeEach(() => {
  _resetManagedWorkerSyncFlagForTests();
  useManagedWorkerStore.setState({
    networkScope: useManagedWorkerStore.getInitialState().networkScope,
    sharedFolders: [],
    closeToTray: false,
    status: null,
    busy: false,
    error: null,
    folderWarning: null,
    pairCode: null,
    pairCodeBusy: false,
    revokingNodeId: null,
    stoppingExternal: false,
  });
});

afterEach(() => {
  resetManagedWorkerBackend();
});

describe("managedWorkerStore pure helpers", () => {
  it("validates shared folders and rejects root, $HOME, and sensitive home subdirs", () => {
    const home = "/Users/alice";
    expect(validateClientSharedFolder("/", home)).toMatch(/filesystem root/i);
    expect(validateClientSharedFolder("C:\\", home)).toMatch(/filesystem root/i);
    expect(validateClientSharedFolder("~", home)).toMatch(/home folder/i);
    expect(validateClientSharedFolder("$HOME", home)).toMatch(/home folder/i);
    expect(validateClientSharedFolder("/Users/alice", home)).toMatch(/home folder/i);
    expect(validateClientSharedFolder("/Users/alice/", home)).toMatch(/home folder/i);
    expect(validateClientSharedFolder("/Users/alice/.ssh", home)).toMatch(/sensitive/i);
    expect(validateClientSharedFolder("/Users/alice/.sleap-connect", home)).toMatch(/sensitive/i);
    expect(validateClientSharedFolder("/Users/alice/.sleap/connect", home)).toMatch(/sensitive/i);
    expect(validateClientSharedFolder("/Users/alice/.sleap/app/bin", home)).toMatch(/sensitive/i);
    expect(validateClientSharedFolder("C:\\Users\\alice\\.sleap\\app", "C:\\Users\\alice")).toMatch(/sensitive/i);
    // The model cache in ~/.sleap isn't secret.
    expect(validateClientSharedFolder("/Users/alice/.sleap/models", home)).toBeNull();
    expect(validateClientSharedFolder("/Users/alice/.config/gcloud/sub", home)).toMatch(/sensitive/i);
    expect(validateClientSharedFolder("   ", home)).toMatch(/empty/i);

    expect(validateClientSharedFolder("/Users/alice/projects/mice", home)).toBeNull();
    expect(validateClientSharedFolder("/Volumes/LabData/exp1", home)).toBeNull();
  });

  it("computes active state, hide-to-tray guard, and short fingerprint cleanly", () => {
    expect(isManagedWorkerActive(null)).toBe(false);
    expect(isManagedWorkerActive(makeStatus({ state: "stopped" }))).toBe(false);
    expect(isManagedWorkerActive(makeStatus({ state: "error" }))).toBe(false);
    expect(isManagedWorkerActive(makeStatus({ state: "starting" }))).toBe(true);
    expect(isManagedWorkerActive(makeStatus({ state: "running" }))).toBe(true);

    expect(shouldHideToTray(makeStatus({ state: "stopped", close_to_tray: true }), true)).toBe(false);
    expect(shouldHideToTray(makeStatus({ state: "running", close_to_tray: false }), false)).toBe(false);
    expect(
      shouldHideToTray(makeStatus({ state: "running", close_to_tray: true, tray_available: true }), true),
    ).toBe(true);
    // No tray icon (it failed to build, or this desktop has no tray): never hide.
    expect(
      shouldHideToTray(makeStatus({ state: "running", close_to_tray: true, tray_available: false }), true),
    ).toBe(false);
    expect(shouldHideToTray(makeStatus({ state: "running", close_to_tray: true }), true)).toBe(false);

    expect(shortWorkerFingerprint("ABCD-EFGH_1234xyz")).toBe("ABCD EFGH 1234");
    expect(shortWorkerFingerprint(null)).toBe("");
  });
});

describe("managedWorkerStore actions", () => {
  it("starts with expected defaults and runs start -> pairCode -> revoke -> stop", async () => {
    const fake = makeFakeBackend(
      makeStatus({
        paired_devices: [
          {
            node_id: "dev-1",
            name: "MacBook",
            platform: "tauri",
            app_version: "0.2.0",
            paired_at: 1000,
            last_seen_at: 2000,
          },
        ],
      }),
    );
    setManagedWorkerBackend(fake.backend);

    const store = useManagedWorkerStore.getState();
    // Least exposure by default: LAN / remote need an explicit choice.
    expect(useManagedWorkerStore.getInitialState().networkScope).toBe("local");
    expect(store.networkScope).toBe("local");
    expect(store.sharedFolders).toEqual([]);
    expect(store.closeToTray).toBe(false);

    // Reject $HOME, accept project dir, deduplicate.
    expect(store.addSharedFolder("/Users/alice", "/Users/alice")).toBe(false);
    expect(useManagedWorkerStore.getState().folderWarning).toMatch(/home folder/i);

    expect(store.addSharedFolder("/Users/alice/mice/", "/Users/alice")).toBe(true);
    expect(store.addSharedFolder("/Users/alice/mice", "/Users/alice")).toBe(true);
    expect(useManagedWorkerStore.getState().sharedFolders).toEqual(["/Users/alice/mice"]);
    expect(useManagedWorkerStore.getState().folderWarning).toBeNull();

    useManagedWorkerStore.getState().setNetworkScope("remote");
    const started = await useManagedWorkerStore.getState().start();
    expect(started).toBe(true);
    expect(useManagedWorkerStore.getState().status?.state).toBe("running");
    expect(useManagedWorkerStore.getState().status?.relay_host).toBe("us.relay.sleap.ai");

    const pair = await useManagedWorkerStore.getState().fetchPairCode();
    expect(pair?.code).toBe("sleap1testpaircode");
    expect(useManagedWorkerStore.getState().pairCode?.code).toBe("sleap1testpaircode");

    await useManagedWorkerStore.getState().revokeClient("dev-1");
    expect(useManagedWorkerStore.getState().status?.paired_devices).toEqual([]);

    await useManagedWorkerStore.getState().setCloseToTray(true);
    expect(useManagedWorkerStore.getState().closeToTray).toBe(true);
    expect(useManagedWorkerStore.getState().status?.close_to_tray).toBe(true);

    await useManagedWorkerStore.getState().stop({ cancelJobs: true });
    expect(useManagedWorkerStore.getState().status?.state).toBe("stopped");
    expect(useManagedWorkerStore.getState().pairCode).toBeNull();
    expect(fake.calls).toContain("stop:cancel");
  });

  it("refreshes external_workers when start fails due to external CLI worker and stops external cleanly", async () => {
    const fake = makeFakeBackend(
      makeStatus({
        external_workers: [
          {
            data_dir: "/Users/alice/.sleap-connect",
            pid: 9999,
            hostname: "alice.local",
            different_host: false,
            mode: "background",
            background: true,
            worker_name: "CLI Worker",
            node_id: "cli-node",
            network_scope: "remote",
            relay_host: "us.relay.sleap.ai",
            port: 9631,
            running_jobs: 0,
            queued_jobs: 0,
          },
        ],
      }),
      { startError: "External CLI worker already running" },
    );
    setManagedWorkerBackend(fake.backend);

    const ok = await useManagedWorkerStore.getState().start();
    expect(ok).toBe(false);
    expect(useManagedWorkerStore.getState().error).toMatch(/External CLI worker/);
    expect(useManagedWorkerStore.getState().status?.external_workers).toHaveLength(1);

    await useManagedWorkerStore.getState().stopExternal();
    expect(useManagedWorkerStore.getState().status?.external_workers).toEqual([]);
    expect(useManagedWorkerStore.getState().error).toBeNull();
  });
});

describe("workerBadges managed mode", () => {
  it("renders lifecycle mode 'managed' as 'Desktop'", () => {
    const info: WorkerInfo = {
      gpuModel: "Apple M3 Max",
      gpuMemoryMb: 32768,
      gpuCount: 1,
      cudaVersion: "",
      sleapNnVersion: "0.4.0",
      busy: false,
      features: [],
      lifecycle: {
        mode: "managed",
        startedAt: 1764300000,
        shutdownPolicy: "manual",
        idleTimeoutSecs: null,
        idleShutdownAt: null,
        maxLifetimeAt: null,
        networkScope: "lan",
        relayHost: null,
        activeClientsCount: 1,
        remoteStopAllowed: false,
      },
    };
    const badge = workerLifecycleBadge(info);
    expect(badge?.label).toBe("Desktop");
    expect(badge?.tone).toBe("neutral");
  });
});

describe("localGpuBlockReason (local training/inference vs. remote jobs)", () => {
  it("blocks only while the managed worker reports a running job, refreshing first", async () => {
    const fake = makeFakeBackend(makeStatus({ state: "running", pid: 1, running_jobs: 0 }));
    setManagedWorkerBackend(fake.backend);

    useManagedWorkerStore.setState({ status: makeStatus({ state: "stopped" }) });
    expect(await localGpuBlockReason("training")).toBeNull();

    useManagedWorkerStore.setState({ status: makeStatus({ state: "running", pid: 1 }) });
    expect(await localGpuBlockReason("training")).toBeNull();

    // A remote job started since the last poll: the refresh sees it.
    fake.setCurrent(makeStatus({ state: "running", pid: 1, running_jobs: 2 }));
    const reason = await localGpuBlockReason("inference");
    expect(reason).toMatch(/running 2 jobs for SLEAP Connect/);
    expect(reason).toMatch(/local inference can't start/);
  });
});

describe("stop while sharing is still starting", () => {
  it("reaches the backend even though start() is still in flight (busy)", async () => {
    const fake = makeFakeBackend(makeStatus());
    let finishStart!: () => void;
    const startGate = new Promise<void>((r) => (finishStart = r));
    const stops: string[] = [];
    setManagedWorkerBackend({
      ...fake.backend,
      async start() {
        await startGate;
        throw new Error("Sharing was stopped before the worker finished starting.");
      },
      async stop(opts) {
        stops.push(opts?.cancelJobs ? "cancel" : "keep-jobs");
        finishStart();
        return makeStatus({ state: "stopped" });
      },
    });
    const store = useManagedWorkerStore.getState();
    const starting = store.start();
    expect(useManagedWorkerStore.getState().busy).toBe(true);
    expect(await useManagedWorkerStore.getState().stop()).toBe(true);
    expect(stops).toEqual(["keep-jobs"]);
    expect(await starting).toBe(false);
    // The user's own stop isn't shown as a start error.
    expect(useManagedWorkerStore.getState().error).toBeNull();
  });
});
