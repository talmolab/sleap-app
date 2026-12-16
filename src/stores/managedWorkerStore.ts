/**
 * Desktop-managed `sleap-connect` worker store ("Share This Computer", Wave 2).
 *
 * Persists only the user's sharing preferences (`networkScope`, `sharedFolders`,
 * `closeToTray`) in localStorage. Live worker state comes exclusively from the
 * dedicated Rust `ManagedWorker` supervisor (`src-tauri/src/managed_worker.rs`)
 * via Tauri IPC commands + `"managed-worker-status"` events + light polling.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows } from "@/lib/settings/crossWindowStorage";
import { sleapCmd } from "@/lib/sleapPlugin";
import { runShortCodeOffer, type ShortCodeOfferState } from "@/lib/protocolV1/shortCodeOffer";

export type ManagedWorkerScope = "local" | "lan" | "remote";
export type ManagedWorkerRunState = "stopped" | "starting" | "running" | "stopping" | "error";

export interface ManagedPairedDevice {
  node_id: string;
  name: string;
  platform: string;
  app_version: string;
  paired_at: number;
  last_seen_at: number;
}

export interface ExternalWorkerInfo {
  data_dir: string;
  pid: number;
  hostname: string;
  different_host: boolean;
  mode: string;
  background: boolean;
  worker_name: string | null;
  node_id: string | null;
  network_scope: string | null;
  relay_host: string | null;
  port: number | null;
  running_jobs: number;
  queued_jobs: number;
  /** A managed worker's `--parent-pid` (absent on older workers). */
  parent_pid?: number | null;
}

/** Which other workers a targeted stop addresses. */
export type OtherWorkerGroup = "external" | "orphaned" | "other_app";

export interface ManagedWorkerStatus {
  state: ManagedWorkerRunState;
  pid: number | null;
  worker_name: string | null;
  node_id: string | null;
  network_scope: ManagedWorkerScope | string | null;
  relay_host: string | null;
  port: number | null;
  shared_folders: string[];
  paired_devices: ManagedPairedDevice[];
  running_jobs: number;
  queued_jobs: number;
  logs: string[];
  /** Other sleap-connect workers (CLI, or another host sharing this data dir). */
  external_workers: ExternalWorkerInfo[];
  /** Local `--managed` workers that aren't this app's child (left over from an earlier session). */
  orphaned_workers?: ExternalWorkerInfo[];
  /** Local `--managed` workers of ANOTHER running SLEAP (their parent is alive). */
  other_app_workers?: ExternalWorkerInfo[];
  error: string | null;
  /** Last `sleap-connect status --json` failure (surfaced, not swallowed). */
  status_error?: string | null;
  /** What `status_error` is: the CLI is too old for `status --json`, or another failure. */
  status_error_kind?: "cli_too_old" | "failed" | null;
  installed: boolean;
  sleap_connect_bin: string | null;
  /** `managed_api` from `status --json`; null = absent or the command failed. */
  managed_api?: number | null;
  /** Installed, but too old to be managed by this app. */
  needs_update?: boolean;
  data_dir?: string | null;
  close_to_tray: boolean;
  /** A tray icon actually exists right now; hiding to the tray requires it. */
  tray_available?: boolean;
  local_gpu_busy: boolean;
  /** False on Windows: the stop prompt then offers only cancel / keep. */
  let_jobs_finish_supported?: boolean;
}

export interface PairCodeResult {
  code: string;
  expires_at: number | null;
  node_id: string | null;
}

/** Injectable desktop IPC seam (swapped out in unit tests). */
export interface ManagedWorkerBackend {
  status(): Promise<ManagedWorkerStatus>;
  start(opts: {
    networkScope: ManagedWorkerScope;
    sharedFolders: string[];
    workerName?: string | null;
  }): Promise<ManagedWorkerStatus>;
  stop(opts?: { cancelJobs?: boolean }): Promise<ManagedWorkerStatus>;
  pairCode(): Promise<PairCodeResult>;
  revokeClient(nodeId: string): Promise<ManagedWorkerStatus>;
  /** Stop other local workers, always by explicit data dir: CLI workers, or
   *  (`orphaned: true`) managed workers left over from an earlier session. */
  stopExternal(opts?: { cancelJobs?: boolean; which?: OtherWorkerGroup }): Promise<ManagedWorkerStatus>;
  setCloseToTray(enabled: boolean): Promise<ManagedWorkerStatus>;
  listenStatus(cb: (status: ManagedWorkerStatus) => void): Promise<() => void>;
}

const tauriBackend: ManagedWorkerBackend = {
  async status() {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ManagedWorkerStatus>(sleapCmd("managed_worker_status"));
  },
  async start(opts) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ManagedWorkerStatus>(sleapCmd("managed_worker_start"), {
      networkScope: opts.networkScope,
      sharedFolders: opts.sharedFolders,
      workerName: opts.workerName ?? null,
    });
  },
  async stop(opts) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ManagedWorkerStatus>(sleapCmd("managed_worker_stop"), {
      cancelJobs: opts?.cancelJobs ?? false,
    });
  },
  async pairCode() {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<PairCodeResult>(sleapCmd("managed_worker_pair_code"));
  },
  async revokeClient(nodeId) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ManagedWorkerStatus>(sleapCmd("managed_worker_revoke_client"), { nodeId });
  },
  async stopExternal(opts) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ManagedWorkerStatus>(sleapCmd("managed_worker_stop_external"), {
      cancelJobs: opts?.cancelJobs ?? false,
      which: opts?.which ?? "external",
    });
  },
  async setCloseToTray(enabled) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ManagedWorkerStatus>(sleapCmd("managed_worker_set_close_to_tray"), { enabled });
  },
  async listenStatus(cb) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<ManagedWorkerStatus>("managed-worker-status", (event) => {
      if (event.payload) cb(event.payload);
    });
  },
};

let backend: ManagedWorkerBackend = tauriBackend;

/** Swap the IPC backend in unit tests. */
export function setManagedWorkerBackend(next: ManagedWorkerBackend): void {
  backend = next;
}

/** Restore the default Tauri IPC backend (for test cleanup). */
export function resetManagedWorkerBackend(): void {
  backend = tauriBackend;
}

const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Normalize trailing path separators for consistent comparisons (`/` and `C:\` preserved). */
function trimTrailingSlashes(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "/" || /^[A-Za-z]:[\\/]?$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

/**
 * Client-side defense-in-depth check before adding a shared folder.
 * Returns an inline error message if rejected (`/` or `$HOME` or sensitive home dir),
 * or `null` if the path looks acceptable. Rust re-validates canonically before spawn.
 */
export function validateClientSharedFolder(
  folder: string,
  homeDir?: string | null,
): string | null {
  const clean = trimTrailingSlashes(folder);
  if (!clean) return "Folder path cannot be empty.";
  if (clean === "/" || /^[A-Za-z]:[\\/]?$/.test(clean)) {
    return "Cannot share the filesystem root. Choose a specific project or data folder instead.";
  }
  if (clean === "~" || clean === "$HOME") {
    return "Cannot share your entire home folder. Choose a specific project or data folder instead.";
  }
  if (homeDir) {
    const cleanHome = trimTrailingSlashes(homeDir);
    if (clean === cleanHome) {
      return "Cannot share your entire home folder. Choose a specific project or data folder instead.";
    }
    const blocked = [
      ".sleap/connect",
      ".sleap/app",
      ".sleap-connect",
      ".sleap-rtc",
      ".sleap-app",
      ".ssh",
      ".aws",
      ".gnupg",
      ".kube",
      ".config/gcloud",
    ];
    for (const sub of blocked) {
      const target = `${cleanHome}/${sub}`;
      const winTarget = `${cleanHome}\\${sub.replace(/\//g, "\\")}`;
      if (
        clean === target ||
        clean.startsWith(`${target}/`) ||
        clean === winTarget ||
        clean.startsWith(`${winTarget}\\`)
      ) {
        return `Cannot share sensitive directory (${sub}).`;
      }
    }
  }
  return null;
}

/** True when the managed worker is starting or running. */
export function isManagedWorkerActive(status: ManagedWorkerStatus | null | undefined): boolean {
  return status?.state === "starting" || status?.state === "running";
}

/**
 * True ONLY when the worker is active, opt-in close-to-tray is enabled, AND a
 * tray icon actually exists (Rust reports `tray_available`). With no icon the
 * window is never hidden: there would be no way back to it.
 */
export function shouldHideToTray(
  status: ManagedWorkerStatus | null | undefined,
  closeToTrayPref: boolean,
): boolean {
  return (
    isManagedWorkerActive(status) &&
    status?.tray_available === true &&
    (status?.close_to_tray ?? closeToTrayPref)
  );
}

/**
 * Why a local training/inference job can't start right now, or null. The Rust
 * command that launches the job enforces the same rule (and holds the GPU lock
 * while it runs); this is the friendly early refusal in the stores.
 */
export async function localGpuBlockReason(kind: "training" | "inference"): Promise<string | null> {
  const store = useManagedWorkerStore.getState();
  if (!isManagedWorkerActive(store.status)) return null;
  const status = (await store.refresh()) ?? store.status;
  if (!isManagedWorkerActive(status) || !status) return null;
  const n = status.running_jobs ?? 0;
  if (n <= 0) return null;
  const what = kind === "training" ? "training" : "inference";
  return (
    `This computer is running ${n} job${n === 1 ? "" : "s"} for SLEAP Connect, so local ${what} ` +
    `can't start now (both would compete for the GPU). Wait for ${n === 1 ? "it" : "them"} to ` +
    "finish, or stop sharing this computer in Connect → This Computer."
  );
}

/** Short human-readable device/worker fingerprint matching PairWorkerForm. */
export function shortWorkerFingerprint(nodeId: string | null | undefined): string {
  if (!nodeId) return "";
  const clean = nodeId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  if (clean.length <= 4) return clean;
  return clean.match(/.{1,4}/g)?.join(" ") ?? clean;
}

interface ManagedWorkerState {
  // Persisted user preferences
  networkScope: ManagedWorkerScope;
  sharedFolders: string[];
  closeToTray: boolean;

  // Live runtime state (from Rust supervisor)
  status: ManagedWorkerStatus | null;
  busy: boolean;
  /** The last status refresh failed (job counts may be stale). */
  refreshError: string | null;
  /** A stop is in flight. */
  stopping: boolean;
  error: string | null;
  folderWarning: string | null;
  pairCode: PairCodeResult | null;
  /** The short code standing for `pairCode`, when short codes are on. */
  pairShortCode: ShortCodeOfferState;
  pairCodeBusy: boolean;
  revokingNodeId: string | null;
  stoppingExternal: boolean;

  // Actions
  refresh: () => Promise<ManagedWorkerStatus | null>;
  start: (opts?: { workerName?: string | null }) => Promise<boolean>;
  /** Resolves true once the worker is stopped. */
  stop: (opts?: { cancelJobs?: boolean }) => Promise<boolean>;
  setNetworkScope: (scope: ManagedWorkerScope) => void;
  addSharedFolder: (folder: string, homeDir?: string | null) => boolean;
  removeSharedFolder: (folder: string) => void;
  setCloseToTray: (enabled: boolean) => Promise<void>;
  fetchPairCode: () => Promise<PairCodeResult | null>;
  /**
   * A fresh pairing code to hand to another device: its short code once made,
   * or the long code when short codes are off or unavailable (or not ready
   * within `timeoutMs`).
   */
  fetchPairCodeText: (timeoutMs?: number) => Promise<string | null>;
  revokeClient: (nodeId: string) => Promise<void>;
  stopExternal: (opts?: { cancelJobs?: boolean; which?: OtherWorkerGroup }) => Promise<void>;
  clearError: () => void;
  clearFolderWarning: () => void;
}

let syncedCloseToTrayOnce = false;

/** Withdraws the short code on offer for `pairCode`. */
let stopPairShortCode: (() => void) | null = null;
let pairShortCodeGeneration = 0;

/** Default life of a pairing code whose expiry `pair --json` didn't report. */
const PAIR_CODE_FALLBACK_TTL_SECS = 600;

export const useManagedWorkerStore = create<ManagedWorkerState>()(
  persist(
    (set, get) => ({
      // Least exposure by default: LAN / remote need an explicit choice.
      networkScope: "local",
      sharedFolders: [],
      closeToTray: false,

      status: null,
      busy: false,
      refreshError: null,
      stopping: false,
      error: null,
      folderWarning: null,
      pairCode: null,
      pairShortCode: { status: "off" },
      pairCodeBusy: false,
      revokingNodeId: null,
      stoppingExternal: false,

      refresh: async () => {
        try {
          let status = await backend.status();
          // Sync persisted closeToTray preference into Rust once on boot/first poll
          // so Rust's CloseRequested handler matches the user's saved opt-in.
          if (!syncedCloseToTrayOnce) {
            syncedCloseToTrayOnce = true;
            const pref = get().closeToTray;
            if (status.close_to_tray !== pref) {
              try {
                status = await backend.setCloseToTray(pref);
              } catch {
                // ignore sync error
              }
            }
          }
          set({ status, refreshError: null });
          return status;
        } catch (e) {
          // Keep the last status, but remember it may be stale: a stop then
          // asks ("a job may be running") instead of assuming none.
          set({ refreshError: errMessage(e) });
          return get().status;
        }
      },

      start: async (opts) => {
        if (get().busy) return false;
        stopShortCodeFor(set);
        set({ busy: true, error: null, pairCode: null });
        try {
          const { networkScope, sharedFolders, closeToTray } = get();
          // Ensure Rust has the latest close-to-tray preference before starting.
          try {
            await backend.setCloseToTray(closeToTray);
            syncedCloseToTrayOnce = true;
          } catch {
            // proceed even if sync fails
          }
          const status = await backend.start({
            networkScope,
            sharedFolders,
            workerName: opts?.workerName ?? null,
          });
          set({ status, error: null });
          return true;
        } catch (e) {
          const msg = errMessage(e);
          // A stop during startup is the user's choice, not an error.
          const cancelledByStop = msg.startsWith("Sharing was stopped before");
          // Refresh status so external_workers or error state stay current.
          try {
            const latest = await backend.status();
            set({ status: latest, error: cancelledByStop ? null : msg });
          } catch {
            set({ error: cancelledByStop ? null : msg });
          }
          return false;
        } finally {
          set({ busy: false });
        }
      },

      // Not gated on `busy`: `start()` holds busy for the whole startup (up to
      // 20 s) and a stop during "starting" must still reach Rust, which owns
      // the child from the moment it is spawned and kills it. Concurrent stops
      // are fine: Rust serializes them. Resolves false if the stop failed.
      stop: async (opts) => {
        set({ stopping: true, error: null });
        try {
          const status = await backend.stop(opts);
          stopShortCodeFor(set);
          set({ status, pairCode: null, error: status.error ?? null });
          return !isManagedWorkerActive(status) && status.state !== "stopping";
        } catch (e) {
          set({ error: errMessage(e) });
          return false;
        } finally {
          set({ stopping: false });
        }
      },

      setNetworkScope: (scope) => {
        set({ networkScope: scope, error: null });
      },

      addSharedFolder: (folder, homeDir) => {
        const warning = validateClientSharedFolder(folder, homeDir);
        if (warning) {
          set({ folderWarning: warning });
          return false;
        }
        const clean = trimTrailingSlashes(folder);
        const existing = get().sharedFolders;
        if (existing.includes(clean)) {
          set({ folderWarning: null });
          return true;
        }
        set({ sharedFolders: [...existing, clean], folderWarning: null });
        return true;
      },

      removeSharedFolder: (folder) => {
        set((s) => ({
          sharedFolders: s.sharedFolders.filter((f) => f !== folder),
          folderWarning: null,
        }));
      },

      setCloseToTray: async (enabled) => {
        set({ closeToTray: enabled });
        syncedCloseToTrayOnce = true;
        try {
          const status = await backend.setCloseToTray(enabled);
          set({ status });
        } catch (e) {
          set({ error: errMessage(e) });
        }
      },

      fetchPairCode: async () => {
        if (get().pairCodeBusy) return get().pairCode;
        set({ pairCodeBusy: true, error: null });
        try {
          const result = await backend.pairCode();
          set({ pairCode: result });
          startShortCodeFor(set, result);
          return result;
        } catch (e) {
          set({ error: errMessage(e) });
          return null;
        } finally {
          set({ pairCodeBusy: false });
        }
      },

      fetchPairCodeText: async (timeoutMs = 5000) => {
        const result = await get().fetchPairCode();
        if (!result?.code) return null;
        const settled = (st: ShortCodeOfferState) => st.status !== "making";
        if (!settled(get().pairShortCode)) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, timeoutMs);
            const unsub = useManagedWorkerStore.subscribe((st) => {
              if (settled(st.pairShortCode)) done();
            });
            function done() {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          });
        }
        const short = get().pairShortCode;
        return short.status === "ready" ? short.code : result.code;
      },

      revokeClient: async (nodeId) => {
        if (get().revokingNodeId) return;
        set({ revokingNodeId: nodeId, error: null });
        try {
          const status = await backend.revokeClient(nodeId);
          set({ status });
        } catch (e) {
          set({ error: errMessage(e) });
        } finally {
          set({ revokingNodeId: null });
        }
      },

      stopExternal: async (opts) => {
        if (get().stoppingExternal) return;
        set({ stoppingExternal: true, error: null });
        try {
          const status = await backend.stopExternal(opts);
          set({ status, error: null });
        } catch (e) {
          set({ error: errMessage(e) });
        } finally {
          set({ stoppingExternal: false });
        }
      },

      clearError: () => set({ error: null }),
      clearFolderWarning: () => set({ folderWarning: null }),
    }),
    {
      name: "sleap-managed-worker",
      storage: crossWindowStorage<Partial<ManagedWorkerState>>(),
      // v1: the default exposure became "local". Pre-release builds persisted
      // "lan" without the user ever choosing it, so reset that once.
      version: 1,
      migrate: (persisted, version) => {
        const p = (persisted ?? {}) as Partial<ManagedWorkerState>;
        if (version < 1) return { ...p, networkScope: "local" } as ManagedWorkerState;
        return p as ManagedWorkerState;
      },
      partialize: (s) => ({
        networkScope: s.networkScope,
        sharedFolders: s.sharedFolders,
        closeToTray: s.closeToTray,
      }),
    },
  ),
);
followOtherWindows(useManagedWorkerStore);

type SetState = (partial: Partial<ManagedWorkerState>) => void;

function stopShortCodeFor(set: SetState): void {
  pairShortCodeGeneration++;
  const stop = stopPairShortCode;
  stopPairShortCode = null;
  stop?.();
  set({ pairShortCode: { status: "off" } });
}

/** Offer a short code for a fresh `pair --json` code (replacing the last one). */
function startShortCodeFor(set: SetState, result: PairCodeResult): void {
  stopShortCodeFor(set);
  const gen = pairShortCodeGeneration;
  const expiresAt = result.expires_at ?? Date.now() / 1000 + PAIR_CODE_FALLBACK_TTL_SECS;
  stopPairShortCode = runShortCodeOffer(result.code, expiresAt, (state) => {
    if (gen === pairShortCodeGeneration) set({ pairShortCode: state });
  });
}

/**
 * Subscribe to Rust `"managed-worker-status"` push events and perform an initial
 * status refresh. Call once at Desktop app startup (App.tsx).
 */
export function startManagedWorkerStatusListener(): () => void {
  let active = true;
  let unlisten: (() => void) | undefined;

  void useManagedWorkerStore.getState().refresh();

  void backend
    .listenStatus((status) => {
      if (!active) return;
      useManagedWorkerStore.setState({ status });
    })
    .then((fn) => {
      if (active) unlisten = fn;
      else fn();
    })
    .catch(() => {
      // Non-Tauri environment or listener unavailable.
    });

  // Light background poll ONLY while the managed worker is active so running_jobs,
  // paired_devices, and local_gpu_busy stay fresh for StatusBar + tray menu.
  const timer = setInterval(() => {
    const st = useManagedWorkerStore.getState().status;
    if (isManagedWorkerActive(st)) {
      void useManagedWorkerStore.getState().refresh();
    }
  }, 5000);

  return () => {
    active = false;
    unlisten?.();
    clearInterval(timer);
  };
}

/** Reset internal test helper state between unit tests. */
export function _resetManagedWorkerSyncFlagForTests(): void {
  syncedCloseToTrayOnce = false;
}
