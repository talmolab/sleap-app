/**
 * Environment state store.
 *
 * Manages uv/Python detection results, selected interpreter,
 * and install operations. Persists selected Python path to localStorage.
 */

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows } from "@/lib/settings/crossWindowStorage";
import {
  detectUv,
  detectGpu,
  detectAccelerator as detectAcceleratorCmd,
  detectSleapNnExtras,
  checkSleapNnVersions,
  listUvTools,
  listPythonInterpreters,
  listDownloadablePythons,
  checkPython,
  installPython as installPythonCmd,
  installUvTool as installUvToolCmd,
  upgradeUvTool as upgradeUvToolCmd,
  uninstallUvTool as uninstallUvToolCmd,
  updateUv as updateUvCmd,
  installUv as installUvCmd,
  type AcceleratorInfo,
  type PyPiPackageVersions,
  type SleapNnExtras,
  type UvInfo,
  type UvTool,
  type PythonInterpreter,
  type PythonInfo,
  type ProcessEvent,
} from "../platform/backend";
import { isTauri } from "../platform/index";
import { toast } from "@/lib/notify";
import { openExternal } from "@/lib/openExternal";
import {
  DEFAULT_SLEAP_NN_CHANNEL,
  SLEAP_NN_PYTHON_SPEC,
  exportExtras,
  isPep440Prerelease,
  isPythonVersionCompatible,
  isSleapNnVersionBelowCap,
  reconcileDevTool,
  reconcileSleapNnTool,
  sleapNnInstallSpec,
  sleapNnUvExtraArgs,
  sleapNnVersionSpecifier,
  type SleapNnChannel,
} from "@/lib/sleapNnVersion";
import { sleapConnectToolSpec, type SleapConnectChannel } from "@/lib/workerCommand";
import {
  DEFAULT_DEV_BRANCH,
  latestBranchCommit,
  listDevBranches,
  type DevBranch,
  type DevRepo,
} from "@/lib/devBranch";

const SLEAP_NN_RELEASES_URL = "https://github.com/talmolab/sleap-nn/releases/tag";

/** Best-effort PyPI check; tolerates offline/error/partial test mocks. */
async function safeCheckSleapNnVersions(): Promise<PyPiPackageVersions | null> {
  if (typeof checkSleapNnVersions !== "function") return null;
  try {
    const res = await checkSleapNnVersions();
    return res ?? null;
  } catch {
    return null;
  }
}

type ToolChannels = Pick<
  EnvironmentState,
  | "sleapNnChannel"
  | "sleapNnBranch"
  | "sleapConnectChannel"
  | "sleapConnectBranch"
  | "devBranches"
  | "pypiVersions"
>;

/** The newest known commit of a package's chosen branch, or null before it's been looked up. */
export function knownBranchCommit(
  s: ToolChannels,
  repo: "sleap-nn" | "sleap-connect"
): string | null {
  const branch = repo === "sleap-nn" ? s.sleapNnBranch : s.sleapConnectBranch;
  return s.devBranches[repo]?.find((b) => b.name === branch)?.commit ?? null;
}

/** `uv tool list` entries, with the updates the chosen channels offer. */
function reconcileTools(tools: UvTool[], s: ToolChannels): UvTool[] {
  return tools.map((t) => {
    if (t.name === "sleap-nn") {
      return s.sleapNnChannel === "dev"
        ? reconcileDevTool(t, knownBranchCommit(s, "sleap-nn"))
        : reconcileSleapNnTool(t, s.sleapNnChannel, s.pypiVersions);
    }
    if (t.name === "sleap-connect" && s.sleapConnectChannel === "dev") {
      return reconcileDevTool(t, knownBranchCommit(s, "sleap-connect"));
    }
    return t;
  });
}

/** State after `patch`, with `tools` brought in line with it. */
function withChannels(
  s: EnvironmentState,
  patch: Partial<ToolChannels>
): Partial<EnvironmentState> {
  const base = s.rawTools.length > 0 ? s.rawTools : s.tools;
  return { ...patch, tools: reconcileTools(base, { ...s, ...patch }) };
}

/** The commit to install from: the chosen branch's newest, or null when not on the Dev channel. */
async function commitToInstall(
  s: ToolChannels,
  repo: "sleap-nn" | "sleap-connect"
): Promise<string | null> {
  const [channel, branch] =
    repo === "sleap-nn"
      ? [s.sleapNnChannel, s.sleapNnBranch]
      : [s.sleapConnectChannel, s.sleapConnectBranch];
  return channel === "dev" ? latestBranchCommit(repo, branch) : null;
}

// De-dupes concurrent callers of checkSleapNnUpdateAndNotify (e.g. App.tsx's
// startup check racing loadProject.ts's post-load check for a project opened
// via a CLI arg or file-association launch): without this, both calls await
// listUvTools() before either has written lastNotifiedSleapNnVersion, so both
// read the stale guard value and both fire the "update available" toast.
let sleapNnCheckInFlight: Promise<void> | null = null;

export type DetectionStatus = "idle" | "checking" | "done" | "error";
export type InstallStatus = "idle" | "installing" | "done" | "error";

/**
 * The actions that change what's installed, and the component each one works
 * on. They run one at a time, in the order asked for: two `uv` commands at
 * once fight over uv's lock and the shared install log, and updating uv
 * itself under a running tool install breaks that install. So a second click
 * (another component's Update, or Update all) waits its turn instead of
 * starting at once. Asking again for the same action on the same component
 * while it still waits does nothing.
 */
const QUEUED_ACTIONS = {
  doInstallPython: (version: string) => `Python ${version}`,
  doInstallTool: (pkg: string) => pkg,
  installExtras: () => "sleap-nn",
  doUpgradeTool: (pkg: string) => pkg,
  doSwitchSleapNnChannel: () => "sleap-nn",
  doReinstallTool: (pkg: string) => pkg,
  switchToSleapConnect: () => "sleap-connect",
  installSleapConnect: () => "sleap-connect",
  doUpdateUv: () => "uv",
  doInstallUv: () => "uv",
} satisfies Record<string, (...args: never[]) => string>;

type QueuedAction = keyof typeof QUEUED_ACTIONS;

/** A job waiting its turn: which action on which component. */
export interface QueuedInstall {
  key: string;
  component: string;
}

/** The end of the line of installs: each new one starts after it settles. */
let installChain: Promise<void> = Promise.resolve();
const waiting = new Map<string, Promise<void>>();

type StoreSet = (
  partial: Partial<EnvironmentState> | ((s: EnvironmentState) => Partial<EnvironmentState>)
) => void;

/** Wrap the install actions of `state` so they go through the queue. */
function withInstallQueue(set: StoreSet, get: () => EnvironmentState, state: EnvironmentState): EnvironmentState {
  const wrapped = { ...state };
  for (const action of Object.keys(QUEUED_ACTIONS) as QueuedAction[]) {
    const run = state[action] as (...args: unknown[]) => Promise<void>;
    const componentOf = QUEUED_ACTIONS[action] as (...args: unknown[]) => string;
    (wrapped as Record<string, unknown>)[action] = (...args: unknown[]) => {
      const component = componentOf(...args);
      const key = `${action}:${component}`;
      const already = waiting.get(key);
      if (already) return already;
      set((s) => ({ installQueue: [...s.installQueue, { key, component }] }));
      const job = installChain.then(async () => {
        waiting.delete(key);
        set((s) => ({
          installQueue: s.installQueue.filter((q) => q.key !== key),
          installRunning: component,
        }));
        try {
          await run(...args);
        } catch (err) {
          // The actions report their own failures; this is only a backstop.
          console.error(`[env] ${action} failed:`, err);
        } finally {
          set({ installRunning: null });
        }
        // The log is replaced by the next job's, so a failure followed by
        // more work is also said where it stays visible.
        if (get().installStatus === "error" && get().installQueue.length > 0) {
          toast.error(`Couldn't install ${component}`, {
            description: "The next install in line has started. Its log replaces this one's.",
          });
        }
      });
      waiting.set(key, job);
      installChain = job;
      return job;
    };
  }
  return wrapped;
}

export interface EnvironmentState {
  // Detection results (re-detected on launch)
  uv: UvInfo | null;
  tools: UvTool[];
  /** Unadjusted `listUvTools()` snapshot so toggling `sleapNnChannel` recomputes immediately. */
  rawTools: UvTool[];
  interpreters: PythonInterpreter[];
  downloadable: PythonInterpreter[];

  /** Release channel preference for `sleap-nn`. Persisted. */
  sleapNnChannel: SleapNnChannel;
  /** Whether the user has explicitly picked `sleapNnChannel` in the dropdown. Persisted. */
  sleapNnChannelExplicitlySet: boolean;
  /** The branch sleap-nn's `dev` channel follows. Persisted. */
  sleapNnBranch: string;
  /** Release channel preference for `sleap-connect` on this computer. Persisted. */
  sleapConnectChannel: SleapConnectChannel;
  /** The branch sleap-connect's `dev` channel follows. Persisted. */
  sleapConnectBranch: string;
  /** The branches each Dev channel can follow, once looked up. */
  devBranches: Partial<Record<DevRepo, DevBranch[]>>;
  /** Why the last look-up of a repository's branches failed. */
  devBranchErrors: Partial<Record<DevRepo, string>>;
  /** Latest non-yanked PyPI version lists for `sleap-nn` and `sleap-io`. */
  pypiVersions: PyPiPackageVersions | null;
  pypiVersionsStatus: DetectionStatus;

  // Which accelerator the INSTALLED sleap-nn can actually use, straight from
  // the torch in its own venv. Never persisted: it describes the machine + the
  // current install, both of which can change between sessions (new driver,
  // reinstall with a different torch extra). `null` until probed, or while
  // sleap-nn isn't installed at all.
  accelerator: AcceleratorInfo | null;
  acceleratorStatus: DetectionStatus;

  // Which optional extras the installed sleap-nn carries (ONNX / TensorRT
  // export support). Not persisted, for the same reason as `accelerator`: it
  // describes the current install, which a reinstall can change.
  extras: SleapNnExtras | null;
  extrasStatus: DetectionStatus;

  // Selected environment (persisted)
  selectedPythonPath: string | null;
  pythonCheck: PythonInfo | null;

  // Last sleap-nn version we already showed an "update available" toast for
  // (persisted, so we don't nag on every project open — only on new
  // versions). sleap-app's own version has no equivalent toast anymore —
  // see the Environment badge (appStore's stableUpdateAvailable) instead.
  lastNotifiedSleapNnVersion: string | null;

  // Status
  detectionStatus: DetectionStatus;
  detectionError: string | null;

  // Install progress
  installStatus: InstallStatus;
  installLog: string[];
  installTarget: string | null;
  /** The component whose install is running (see QUEUED_ACTIONS), or null. */
  installRunning: string | null;
  /** Installs asked for and waiting their turn, oldest first. */
  installQueue: QueuedInstall[];

  // Actions
  refresh: () => Promise<void>;
  fetchPypiVersions: () => Promise<PyPiPackageVersions | null>;
  setSleapNnChannel: (channel: SleapNnChannel) => void;
  setSleapNnBranch: (branch: string) => void;
  setSleapConnectChannel: (channel: SleapConnectChannel) => void;
  setSleapConnectBranch: (branch: string) => void;
  /** Look up a repository's branches and their newest commits. Never rejects. */
  fetchDevBranches: (repo: DevRepo) => Promise<void>;
  /** The same, for the packages that are on their Dev channel. */
  fetchDevBranchesInUse: () => void;
  detectAccelerator: () => Promise<void>;
  detectExtras: () => Promise<void>;
  selectPython: (path: string) => Promise<void>;
  clearSelection: () => void;
  doInstallPython: (version: string) => Promise<void>;
  doInstallTool: (pkg: string) => Promise<void>;
  /**
   * (Re)install sleap-nn WITH the ONNX/TensorRT export extras so exported-model
   * export + `--runtime onnx|tensorrt` inference work. `uv tool install` REPLACES
   * the tool env, so this reinstalls the FULL extra set (torch + export[,tensorrt]).
   */
  installExportExtra: (withTensorrt: boolean) => Promise<void>;
  /**
   * Reinstall sleap-nn so its extras match `want` exactly. Because
   * `uv tool install` REPLACES the tool env, this is the only way to change
   * extras — and it means UNCHECKING one removes it on the next apply.
   */
  installExtras: (want: {
    onnx: boolean;
    tensorrt: boolean;
    backbones?: boolean;
  }) => Promise<void>;
  doUpgradeTool: (pkg: string) => Promise<void>;
  /**
   * Switch an installed `sleap-nn` tool onto the currently selected
   * `sleapNnChannel` (e.g. moving from `0.4.0a0` back to `stable` `0.3.5`).
   * Uses `--force` so `uv` cleanly replaces the tool venv even when moving to
   * an older version, while preserving detected optional extras.
   */
  doSwitchSleapNnChannel: () => Promise<void>;
  doReinstallTool: (pkg: string) => Promise<void>;
  /**
   * Replace a `sleap-rtc` uv tool (the SLEAP Connect worker's PyPI name up
   * to 0.0.7) with `sleap-connect`. Uninstalls first: both provide the same
   * executables. The worker's settings (~/.sleap/connect) aren't touched.
   */
  switchToSleapConnect: () => Promise<void>;
  /**
   * Install or update `sleap-connect` for "Share This Computer": the pinned
   * pre-release spec (`SLEAP_CONNECT_PRERELEASE_SPEC`, which also brings the
   * sleap-nn that runs the jobs) via `uv tool install --force`, replacing a
   * legacy `sleap-rtc` install first. Never an unpinned `sleap-connect`: the
   * managed worker needs the managed API.
   */
  installSleapConnect: () => Promise<void>;
  doUpdateUv: () => Promise<void>;
  doInstallUv: () => Promise<void>;
  clearInstallLog: () => void;
  checkSleapNnUpdateAndNotify: () => Promise<void>;
}

/** Keys persisted to localStorage. */
const PERSISTED_KEYS: (keyof EnvironmentState)[] = [
  "selectedPythonPath",
  "lastNotifiedSleapNnVersion",
  "sleapNnChannel",
  "sleapNnChannelExplicitlySet",
  "sleapNnBranch",
  "sleapConnectChannel",
  "sleapConnectBranch",
];

export const useEnvironmentStore = create<EnvironmentState>()(
  persist(
    (set, get) => withInstallQueue(set, get, {
      // Detection results
      uv: null,
      tools: [],
      rawTools: [],
      interpreters: [],
      downloadable: [],
      sleapNnChannel: DEFAULT_SLEAP_NN_CHANNEL,
      sleapNnChannelExplicitlySet: false,
      sleapNnBranch: DEFAULT_DEV_BRANCH,
      sleapConnectChannel: "latest",
      sleapConnectBranch: DEFAULT_DEV_BRANCH,
      devBranches: {},
      devBranchErrors: {},
      pypiVersions: null,
      pypiVersionsStatus: "idle",
      accelerator: null,
      acceleratorStatus: "idle",
      extras: null,
      extrasStatus: "idle",

      // Selected environment
      selectedPythonPath: null,
      pythonCheck: null,
      lastNotifiedSleapNnVersion: null,

      // Status
      detectionStatus: "idle",
      detectionError: null,

      // Install
      installStatus: "idle",
      installLog: [],
      installTarget: null,
      installRunning: null,
      installQueue: [],

      // Actions

      refresh: async () => {
        set({ detectionStatus: "checking", detectionError: null });
        console.log("[env] Starting environment detection...");

        try {
          const uvInfo = await detectUv();
          console.log("[env] uv:", uvInfo);
          set({ uv: uvInfo });

          if (!uvInfo.available) {
            set({
              tools: [],
              rawTools: [],
              interpreters: [],
              downloadable: [],
              accelerator: null,
              acceleratorStatus: "idle",
              extras: null,
              extrasStatus: "idle",
              detectionStatus: "done",
            });
            return;
          }

          // Run discovery in parallel (including best-effort PyPI version lookup)
          const [uvTools, pythons, downloadablePythons, pypi] =
            await Promise.all([
              listUvTools(),
              listPythonInterpreters(),
              listDownloadablePythons(),
              safeCheckSleapNnVersions(),
            ]);
          console.log("[env] tools:", uvTools);
          console.log("[env] interpreters:", pythons);
          console.log("[env] downloadable:", downloadablePythons);
          if (pypi) console.log("[env] PyPI versions:", pypi);

          const installedNn = uvTools.find((t) => t.name === "sleap-nn");
          let channel = get().sleapNnChannel;
          if (
            !get().sleapNnChannelExplicitlySet &&
            installedNn?.version &&
            isPep440Prerelease(installedNn.version)
          ) {
            channel = "prerelease";
          }

          const nextPypi = pypi ?? get().pypiVersions;
          set({
            sleapNnChannel: channel,
            rawTools: uvTools,
            pypiVersions: nextPypi,
            pypiVersionsStatus: "done",
            tools: reconcileTools(uvTools, {
              ...get(),
              sleapNnChannel: channel,
              pypiVersions: nextPypi,
            }),
            interpreters: pythons,
            downloadable: downloadablePythons,
          });
          get().fetchDevBranchesInUse();

          // Not awaited: the probe has to import torch in sleap-nn's venv,
          // which takes seconds, and nothing else in the panel depends on it.
          // Only meaningful once sleap-nn exists — the probe runs ITS python.
          if (uvTools.some((t) => t.name === "sleap-nn")) {
            void get().detectAccelerator();
            void get().detectExtras();
          } else {
            set({
              accelerator: null,
              acceleratorStatus: "idle",
              extras: null,
              extrasStatus: "idle",
            });
          }

          // Verify selected Python still exists
          const { selectedPythonPath } = get();
          if (selectedPythonPath) {
            const stillExists = pythons.some(
              (p) => p.path === selectedPythonPath
            );
            if (stillExists) {
              const check = await checkPython(selectedPythonPath);
              console.log("[env] selected Python check:", check);
              set({ pythonCheck: check });
            } else {
              console.log(
                "[env] Previously selected Python no longer available:",
                selectedPythonPath
              );
              set({ selectedPythonPath: null, pythonCheck: null });
            }
          }

          set({ detectionStatus: "done" });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error("[env] Detection failed:", err);
          set({ detectionStatus: "error", detectionError: msg });
        }
      },

      fetchPypiVersions: async () => {
        set({ pypiVersionsStatus: "checking" });
        const pypi = await safeCheckSleapNnVersions();
        set((s) => ({
          pypiVersionsStatus: "done",
          ...withChannels(s, { pypiVersions: pypi ?? s.pypiVersions }),
        }));
        return pypi;
      },

      setSleapNnChannel: (channel: SleapNnChannel) => {
        set((s) => ({
          sleapNnChannelExplicitlySet: true,
          ...withChannels(s, { sleapNnChannel: channel }),
        }));
        if (channel === "dev") void get().fetchDevBranches("sleap-nn");
        else if (isTauri && !get().pypiVersions) void get().fetchPypiVersions();
      },

      setSleapNnBranch: (branch: string) =>
        set((s) => withChannels(s, { sleapNnBranch: branch })),

      setSleapConnectChannel: (channel: SleapConnectChannel) => {
        set((s) => withChannels(s, { sleapConnectChannel: channel }));
        if (channel === "dev") void get().fetchDevBranches("sleap-connect");
      },

      setSleapConnectBranch: (branch: string) =>
        set((s) => withChannels(s, { sleapConnectBranch: branch })),

      fetchDevBranches: async (repo: DevRepo) => {
        if (!isTauri) return;
        try {
          const branches = await listDevBranches(repo);
          set((s) => ({
            devBranchErrors: { ...s.devBranchErrors, [repo]: undefined },
            ...withChannels(s, { devBranches: { ...s.devBranches, [repo]: branches } }),
          }));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[env] Couldn't list ${repo}'s branches:`, err);
          set((s) => ({ devBranchErrors: { ...s.devBranchErrors, [repo]: msg } }));
        }
      },

      fetchDevBranchesInUse: () => {
        const s = get();
        if (s.sleapNnChannel === "dev") void s.fetchDevBranches("sleap-nn");
        if (s.sleapConnectChannel === "dev") void s.fetchDevBranches("sleap-connect");
      },

      detectAccelerator: async () => {
        set({ acceleratorStatus: "checking" });
        try {
          const info = await detectAcceleratorCmd();
          console.log("[env] accelerator:", info);
          set({ accelerator: info, acceleratorStatus: "done" });
        } catch (err) {
          // detect_accelerator reports its own failures in `error` rather than
          // rejecting, so getting here means the IPC call itself failed.
          const msg = err instanceof Error ? err.message : String(err);
          console.error("[env] Accelerator detection failed:", err);
          set({
            accelerator: {
              accelerator: null,
              gpuCount: 0,
              gpus: [],
              torchVersion: null,
              cudaVersion: null,
              driverVersion: null,
              driverCompatible: null,
              driverMinRequired: null,
              os: "",
              error: msg,
            },
            acceleratorStatus: "done",
          });
        }
      },

      detectExtras: async () => {
        set({ extrasStatus: "checking" });
        try {
          const info = await detectSleapNnExtras();
          console.log("[env] extras:", info);
          set({ extras: info, extrasStatus: "done" });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error("[env] Extras detection failed:", err);
          set({
            extras: {
              onnx: false,
              tensorrt: false,
              backbones: false,
              pythonVersion: null,
              sleapIoVersion: null,
              tensorrtSupported: false,
              error: msg,
            },
            extrasStatus: "done",
          });
        }
      },

      selectPython: async (path: string) => {
        set({ selectedPythonPath: path, pythonCheck: null });
        console.log("[env] Selecting Python:", path);
        try {
          const check = await checkPython(path);
          console.log("[env] Python check:", check);
          set({ pythonCheck: check });
        } catch (err) {
          console.error("[env] Failed to check Python:", err);
          // Checked, and nothing came back (unless another was chosen since).
          if (get().selectedPythonPath === path) {
            set({ pythonCheck: { path, version: null, sleapNnVersion: null } });
          }
        }
      },

      clearSelection: () => {
        set({ selectedPythonPath: null, pythonCheck: null });
      },

      doInstallPython: async (version: string) => {
        set({
          installStatus: "installing",
          installTarget: `Python ${version}`,
          installLog: [],
        });

        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({
              installLog: [...state.installLog, event.data.line],
            }));
          } else if (event.event === "finished") {
            set({
              installStatus: event.data.success ? "done" : "error",
            });
          }
        };

        try {
          await installPythonCmd(version, onEvent);
          // Refresh to pick up newly installed interpreter
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      doInstallTool: async (pkg: string) => {
        const { selectedPythonPath, interpreters, pythonCheck } = get();
        set({
          installStatus: "installing",
          installTarget: pkg,
          installLog: [],
        });

        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({
              installLog: [...state.installLog, event.data.line],
            }));
          } else if (event.event === "finished") {
            set({
              installStatus: event.data.success ? "done" : "error",
            });
          }
        };

        try {
          let installPkg = pkg;
          let extraArgs: string[] | undefined;
          let pythonArg: string | null = selectedPythonPath;

          // For sleap-nn, detect GPU and install with appropriate torch extra
          if (pkg === "sleap-nn") {
            const channel = get().sleapNnChannel;
            const gpu = await detectGpu();
            console.log("[env] Detected GPU type:", gpu);
            const torchExtra = gpu === "cuda" ? "torch-cuda130" : "torch-cpu";
            installPkg = sleapNnInstallSpec(
              [torchExtra],
              channel,
              await commitToInstall(get(), "sleap-nn")
            );
            extraArgs = sleapNnUvExtraArgs([], channel);
            const selectedVersion = selectedPythonPath
              ? (interpreters.find((i) => i.path === selectedPythonPath)?.version ??
                pythonCheck?.version ??
                null)
              : null;
            if (!selectedPythonPath) {
              pythonArg = SLEAP_NN_PYTHON_SPEC;
            } else if (selectedVersion && !isPythonVersionCompatible(selectedVersion)) {
              pythonArg = SLEAP_NN_PYTHON_SPEC;
              set((state) => ({
                installLog: [
                  ...state.installLog,
                  `[env] Selected Python ${selectedVersion} is outside ${SLEAP_NN_PYTHON_SPEC} required by sleap-nn → using ${SLEAP_NN_PYTHON_SPEC}`,
                ],
              }));
            }
              set((state) => ({
                installLog: [
                  ...state.installLog,
                  `[env] GPU: ${gpu} (${channel}) → installing ${installPkg}`,
                ],
              }));
            } else if (pkg === "sleap-connect") {
              installPkg = sleapConnectToolSpec({
                commit: await commitToInstall(get(), "sleap-connect"),
              });
              set((state) => ({
                installLog: [
                  ...state.installLog,
                  `[env] Installing ${installPkg}`,
                ],
              }));
            }

          await installUvToolCmd(
            installPkg,
            pythonArg,
            false,
            onEvent,
            extraArgs
          );
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      installExportExtra: async (withTensorrt: boolean) => {
        // Kept as the name the export dialog + post-training export path call;
        // "export support" has always meant ONNX, plus TensorRT on request.
        // Preserve already-installed backbones extra so enabling export never wipes it.
        const currentBackbones = Boolean(get().extras?.backbones);
        await get().installExtras({
          onnx: true,
          tensorrt: withTensorrt,
          backbones: currentBackbones,
        });
      },

      installExtras: async ({ onnx, tensorrt, backbones }) => {
        const { selectedPythonPath, interpreters, pythonCheck, extras: currentExtras } = get();
        // TensorRT export is built on top of the ONNX toolchain, so `tensorrt`
        // always brings `export` with it — selecting TensorRT alone would
        // produce an env that can't export at all.
        // Callers that omit `backbones` keep whatever is currently installed.
        const wantBackbones =
          backbones !== undefined ? backbones : Boolean(currentExtras?.backbones);
        const extras = exportExtras({ onnx, tensorrt, backbones: wantBackbones });
        const labels = [
          onnx || tensorrt ? (tensorrt ? "ONNX + TensorRT" : "ONNX") : null,
          wantBackbones ? "pretrained backbones" : null,
        ].filter(Boolean);
        set({
          installStatus: "installing",
          installTarget:
            labels.length > 0
              ? `sleap-nn ${labels.join(" + ")} support`
              : "sleap-nn without optional extras",
          installLog: [],
        });

        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({
              installLog: [...state.installLog, event.data.line],
            }));
          } else if (event.event === "finished") {
            set({ installStatus: event.data.success ? "done" : "error" });
          }
        };

        try {
          const channel = get().sleapNnChannel;
          const gpu = await detectGpu();
          const torchExtra = gpu === "cuda" ? "torch-cuda130" : "torch-cpu";
          // `uv tool install` REPLACES the tool env — it can't add or drop an
          // extra incrementally — so every apply names the FULL extra set and
          // forces a reinstall. That's also what makes unchecking work: the
          // omitted extra simply isn't in the new env. The torch backend has
          // to be restated for the same reason, or it would be dropped.
          const installPkg = sleapNnInstallSpec(
            [torchExtra, ...extras],
            channel,
            await commitToInstall(get(), "sleap-nn")
          );
          let pythonArg: string | null = selectedPythonPath ?? SLEAP_NN_PYTHON_SPEC;
          const selectedVersion = selectedPythonPath
            ? (interpreters.find((i) => i.path === selectedPythonPath)?.version ??
              pythonCheck?.version ??
              null)
            : null;
          if (selectedVersion && !isPythonVersionCompatible(selectedVersion)) {
            pythonArg = SLEAP_NN_PYTHON_SPEC;
            set((state) => ({
              installLog: [
                ...state.installLog,
                `[env] Selected Python ${selectedVersion} is outside ${SLEAP_NN_PYTHON_SPEC} required by sleap-nn → using ${SLEAP_NN_PYTHON_SPEC}`,
              ],
            }));
          }
          set((state) => ({
            installLog: [
              ...state.installLog,
              `[env] GPU: ${gpu} (${channel}) → installing ${installPkg}`,
            ],
          }));
          await installUvToolCmd(
            installPkg,
            pythonArg,
            true,
            onEvent,
            sleapNnUvExtraArgs([], channel)
          );
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      doUpgradeTool: async (pkg: string) => {
        set({
          installStatus: "installing",
          installTarget: `${pkg} (upgrade)`,
          installLog: [],
        });

        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({
              installLog: [...state.installLog, event.data.line],
            }));
          } else if (event.event === "finished") {
            set({
              installStatus: event.data.success ? "done" : "error",
            });
          }
        };

        try {
          if (pkg === "sleap-nn") {
            const channel = get().sleapNnChannel;
            // `uv tool upgrade` follows the version range recorded when the
            // tool was installed, and installs made before the cap recorded
            // none, so it would move them past the cap. Re-run the install
            // with the bounded requirement and `--upgrade` instead: it moves to
            // the newest version in range and records the constraint.
            const current = get().tools.find((t) => t.name === "sleap-nn");
            if (
              channel !== "dev" &&
              current?.version &&
              !isSleapNnVersionBelowCap(current.version)
            ) {
              // The capped install would move this env DOWN. Never do that
              // from a button that says Update.
              throw new Error(
                `sleap-nn ${current.version} is newer than this version of the ` +
                  `app installs (${sleapNnVersionSpecifier(channel)}), so there is ` +
                  "nothing to update to. Reinstall installs the newest " +
                  "supported version."
              );
            }
            // An install replaces the tool's requirements, so the extras the
            // env has now are restated, as in installExtras. If they can't be
            // read now, the last good reading is used; with neither, stop
            // without installing anything.
            const [gpu, probed] = await Promise.all([
              detectGpu(),
              detectSleapNnExtras(),
            ]);
            const lastGood = get().extras;
            const installed = !probed.error
              ? probed
              : lastGood && !lastGood.error
                ? lastGood
                : null;
            if (!installed) {
              throw new Error(
                `Could not tell which optional extras sleap-nn has (${probed.error}), ` +
                  "so the update was not started. Reinstall installs sleap-nn " +
                  "without optional extras; add them again afterwards."
              );
            }
            const torchExtra = gpu === "cuda" ? "torch-cuda130" : "torch-cpu";
            const installPkg = sleapNnInstallSpec(
              [torchExtra, ...exportExtras(installed)],
              channel,
              await commitToInstall(get(), "sleap-nn")
            );
            // Keep the interpreter the env already has when it satisfies
            // sleap-nn's Python requirement (`>=3.11,<3.14`). If upgrading
            // an older venv on Python 3.10 (or 3.14+), switch to `>=3.11,<3.14`
            // so the upgrade does not fail with a Python-version mismatch.
            let upgradePython: string | null = null;
            if (
              installed.pythonVersion &&
              !isPythonVersionCompatible(installed.pythonVersion)
            ) {
              upgradePython = SLEAP_NN_PYTHON_SPEC;
              set((state) => ({
                installLog: [
                  ...state.installLog,
                  `[env] Current sleap-nn Python ${installed.pythonVersion} is outside ${SLEAP_NN_PYTHON_SPEC} → switching to ${SLEAP_NN_PYTHON_SPEC}`,
                ],
              }));
            }
            set((state) => ({
              installLog: [
                ...state.installLog,
                `[env] GPU: ${gpu} (${channel}) → updating ${installPkg}`,
                "[env] Extras or install options added outside the app are not kept.",
              ],
            }));
            await installUvToolCmd(
              installPkg,
              upgradePython,
              false,
              onEvent,
              sleapNnUvExtraArgs(["--upgrade"], channel)
            );
          } else if (pkg === "sleap-connect") {
            const installPkg = sleapConnectToolSpec({
              commit: await commitToInstall(get(), "sleap-connect"),
            });
            set((state) => ({
              installLog: [
                ...state.installLog,
                `[env] Updating ${installPkg}`,
              ],
            }));
            await installUvToolCmd(installPkg, null, false, onEvent, ["--upgrade"]);
          } else {
            await upgradeUvToolCmd(pkg, onEvent);
          }
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      doSwitchSleapNnChannel: async () => {
        const {
          selectedPythonPath,
          interpreters,
          pythonCheck,
          extras: lastGood,
          sleapNnChannel: channel,
        } = get();
        set({
          installStatus: "installing",
          installTarget: `sleap-nn (${channel} channel)`,
          installLog: [],
        });

        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({
              installLog: [...state.installLog, event.data.line],
            }));
          } else if (event.event === "finished") {
            set({
              installStatus: event.data.success ? "done" : "error",
            });
          }
        };

        try {
          const [gpu, probed] = await Promise.all([
            detectGpu(),
            detectSleapNnExtras().catch(() => null),
          ]);
          const installed =
            probed && !probed.error
              ? probed
              : lastGood && !lastGood.error
                ? lastGood
                : null;
          const torchExtra = gpu === "cuda" ? "torch-cuda130" : "torch-cpu";
          const preserved = installed ? exportExtras(installed) : [];
          const installPkg = sleapNnInstallSpec(
            [torchExtra, ...preserved],
            channel,
            await commitToInstall(get(), "sleap-nn")
          );
          const extraArgs = sleapNnUvExtraArgs([], channel);

          let pythonArg: string | null = selectedPythonPath;
          const selectedVersion = selectedPythonPath
            ? (interpreters.find((i) => i.path === selectedPythonPath)?.version ??
              pythonCheck?.version ??
              null)
            : null;
          if (!selectedPythonPath) {
            pythonArg = SLEAP_NN_PYTHON_SPEC;
          } else if (
            selectedVersion &&
            !isPythonVersionCompatible(selectedVersion)
          ) {
            pythonArg = SLEAP_NN_PYTHON_SPEC;
            set((state) => ({
              installLog: [
                ...state.installLog,
                `[env] Selected Python ${selectedVersion} is outside ${SLEAP_NN_PYTHON_SPEC} required by sleap-nn → using ${SLEAP_NN_PYTHON_SPEC}`,
              ],
            }));
          }
          set((state) => ({
            installLog: [
              ...state.installLog,
              `[env] GPU: ${gpu} (${channel}) → switching to ${installPkg}`,
            ],
          }));

          await installUvToolCmd(installPkg, pythonArg, true, onEvent, extraArgs);
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      doReinstallTool: async (pkg: string) => {
        const { selectedPythonPath, interpreters, pythonCheck, extras: lastGood } = get();
        set({
          installStatus: "installing",
          installTarget: `${pkg} (reinstall)`,
          installLog: [],
        });

        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({
              installLog: [...state.installLog, event.data.line],
            }));
          } else if (event.event === "finished") {
            set({
              installStatus: event.data.success ? "done" : "error",
            });
          }
        };

        try {
          let installPkg = pkg;
          let extraArgs: string[] | undefined;
          let pythonArg: string | null = selectedPythonPath;

          if (pkg === "sleap-nn") {
            const channel = get().sleapNnChannel;
            const [gpu, probed] = await Promise.all([
              detectGpu(),
              detectSleapNnExtras().catch(() => null),
            ]);
            const installed =
              probed && !probed.error
                ? probed
                : lastGood && !lastGood.error
                  ? lastGood
                  : null;
            const torchExtra = gpu === "cuda" ? "torch-cuda130" : "torch-cpu";
            const preserved = installed ? exportExtras(installed) : [];
            installPkg = sleapNnInstallSpec(
              [torchExtra, ...preserved],
              channel,
              await commitToInstall(get(), "sleap-nn")
            );
            extraArgs = sleapNnUvExtraArgs([], channel);
            const selectedVersion = selectedPythonPath
              ? (interpreters.find((i) => i.path === selectedPythonPath)?.version ??
                pythonCheck?.version ??
                null)
              : null;
            if (!selectedPythonPath) {
              pythonArg = SLEAP_NN_PYTHON_SPEC;
            } else if (selectedVersion && !isPythonVersionCompatible(selectedVersion)) {
              pythonArg = SLEAP_NN_PYTHON_SPEC;
              set((state) => ({
                installLog: [
                  ...state.installLog,
                  `[env] Selected Python ${selectedVersion} is outside ${SLEAP_NN_PYTHON_SPEC} required by sleap-nn → using ${SLEAP_NN_PYTHON_SPEC}`,
                ],
              }));
            }
            set((state) => ({
              installLog: [
                ...state.installLog,
                `[env] GPU: ${gpu} (${channel}) → reinstalling ${installPkg}`,
              ],
            }));
          } else if (pkg === "sleap-connect") {
            installPkg = sleapConnectToolSpec({
              commit: await commitToInstall(get(), "sleap-connect"),
            });
            set((state) => ({
              installLog: [
                ...state.installLog,
                `[env] Reinstalling ${installPkg}`,
              ],
            }));
          }

          await installUvToolCmd(
            installPkg,
            pythonArg,
            true,
            onEvent,
            extraArgs
          );
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      switchToSleapConnect: async () => {
        const { selectedPythonPath } = get();
        set({
          installStatus: "installing",
          installTarget: "sleap-connect (replacing sleap-rtc)",
          installLog: [],
        });
        let failed = false;
        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({
              installLog: [...state.installLog, event.data.line],
            }));
          } else if (event.event === "finished" && !event.data.success) {
            failed = true;
          }
        };

        try {
          // Before anything is uninstalled: on the Dev channel it can fail.
          const installPkg = sleapConnectToolSpec({
            commit: await commitToInstall(get(), "sleap-connect"),
          });
          await uninstallUvToolCmd("sleap-rtc", onEvent);
          if (!failed) {
            await installUvToolCmd(
              installPkg,
              selectedPythonPath,
              false,
              onEvent
            );
          }
          set({ installStatus: failed ? "error" : "done" });
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      installSleapConnect: async () => {
        const { selectedPythonPath, interpreters, pythonCheck } = get();
        set({
          installStatus: "installing",
          installTarget: "sleap-connect (for sharing this computer)",
          installLog: [],
        });
        let failed = false;
        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({ installLog: [...state.installLog, event.data.line] }));
          } else if (event.event === "finished" && !event.data.success) {
            failed = true;
          }
        };
        try {
          const installPkg = sleapConnectToolSpec({
            commit: await commitToInstall(get(), "sleap-connect"),
            withNn: true,
          });
          if (get().tools.some((t) => t.name === "sleap-rtc")) {
            // Both provide the same executables; the worker's settings stay.
            await uninstallUvToolCmd("sleap-rtc", onEvent);
          }
          // The [nn] extra pulls sleap-nn, so use a Python it supports.
          const selectedVersion = selectedPythonPath
            ? (interpreters.find((i) => i.path === selectedPythonPath)?.version ??
              pythonCheck?.version ??
              null)
            : null;
          const pythonArg =
            selectedPythonPath && selectedVersion && isPythonVersionCompatible(selectedVersion)
              ? selectedPythonPath
              : SLEAP_NN_PYTHON_SPEC;
          set((state) => ({
            installLog: [
              ...state.installLog,
              `[env] Installing ${installPkg} (Python ${pythonArg})`,
            ],
          }));
          if (!failed) {
            await installUvToolCmd(installPkg, pythonArg, true, onEvent, [
              "--torch-backend=auto",
            ]);
          }
          set({ installStatus: failed ? "error" : "done" });
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      doUpdateUv: async () => {
        set({
          installStatus: "installing",
          installTarget: "uv (update)",
          installLog: [],
        });

        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({
              installLog: [...state.installLog, event.data.line],
            }));
          } else if (event.event === "finished") {
            set({
              installStatus: event.data.success ? "done" : "error",
            });
          }
        };

        try {
          await updateUvCmd(onEvent);
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      doInstallUv: async () => {
        set({
          installStatus: "installing",
          installTarget: "uv (install)",
          installLog: [],
        });

        const onEvent = (event: ProcessEvent) => {
          if (event.event === "stdout" || event.event === "stderr") {
            set((state) => ({
              installLog: [...state.installLog, event.data.line],
            }));
          } else if (event.event === "finished") {
            set({
              installStatus: event.data.success ? "done" : "error",
            });
          }
        };

        try {
          await installUvCmd(onEvent);
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          set((state) => ({
            installStatus: "error",
            installLog: [...state.installLog, `Error: ${msg}`],
          }));
        }
      },

      clearInstallLog: () => {
        set({ installStatus: "idle", installLog: [], installTarget: null });
      },

      // Lightweight, best-effort check (just `uv --version` + `uv tool list`,
      // not the full interpreters/downloadable-Pythons detection `refresh()`
      // does) — meant to run on every project open without adding noticeable
      // latency. Also the ONLY thing that populates `uv`/`tools` before the
      // Environment panel has ever been opened (refresh() otherwise only
      // runs on that panel's mount) — App.tsx's startup effect relies on
      // that so the Environment badge can reflect "uv/sleap-nn missing" from
      // the Welcome screen, not just sleap-nn update availability.
      checkSleapNnUpdateAndNotify: () => {
        if (!isTauri) return Promise.resolve();
        if (sleapNnCheckInFlight) return sleapNnCheckInFlight;

        sleapNnCheckInFlight = (async () => {
          try {
            const [uvInfo, listedTools, pypi] = await Promise.all([
              detectUv(),
              listUvTools(),
              safeCheckSleapNnVersions(),
            ]);
            const installedNn = listedTools.find((t) => t.name === "sleap-nn");
            let channel = get().sleapNnChannel;
            if (
              !get().sleapNnChannelExplicitlySet &&
              installedNn?.version &&
              isPep440Prerelease(installedNn.version)
            ) {
              channel = "prerelease";
            }
            const nextPypi = pypi ?? get().pypiVersions;
            // An update at or above the sleap-nn cap (or a channel downgrade) is not announced.
            const uvTools = reconcileTools(listedTools, {
              ...get(),
              sleapNnChannel: channel,
              pypiVersions: nextPypi,
            });
            set({
              uv: uvInfo,
              sleapNnChannel: channel,
              rawTools: listedTools,
              pypiVersions: nextPypi,
              tools: uvTools,
            });
            get().fetchDevBranchesInUse();

            const tool = uvTools.find((t) => t.name === "sleap-nn");
            if (!tool?.updateAvailable || !tool.latestVersion) return;
            if (tool.latestVersion === get().lastNotifiedSleapNnVersion) return;

            set({ lastNotifiedSleapNnVersion: tool.latestVersion });
            toast.info(`sleap-nn v${tool.latestVersion} is available`, {
              description: `You're on v${tool.version}.`,
              action: {
                label: "Release notes",
                onClick: () =>
                  openExternal(`${SLEAP_NN_RELEASES_URL}/v${tool.latestVersion}`),
              },
            });
          } catch (err) {
            console.error("[env] sleap-nn update check failed:", err);
          } finally {
            sleapNnCheckInFlight = null;
          }
        })();
        return sleapNnCheckInFlight;
      },
    }),
    {
      name: "sleap-app-environment",
      storage: crossWindowStorage<Partial<EnvironmentState>>(),
      // v1: v0.1.x persisted `sleapNnChannel: "stable"` by default (with
      // `sleapNnChannelExplicitlySet` absent/false). On 0.2 pre-releases, reset
      // non-explicit "stable" entries to the 0.2 default ("prerelease") once so
      // upgraders are not stuck on legacy 0.3 defaults unless they choose it.
      version: 1,
      migrate: (persisted, version) => {
        const p = (persisted ?? {}) as Partial<EnvironmentState>;
        if (
          version < 1 &&
          p.sleapNnChannel === "stable" &&
          !p.sleapNnChannelExplicitlySet
        ) {
          return {
            ...p,
            sleapNnChannel: DEFAULT_SLEAP_NN_CHANNEL,
          } as EnvironmentState;
        }
        return p as EnvironmentState;
      },
      partialize: (state) =>
        Object.fromEntries(
          PERSISTED_KEYS.map((key) => [key, state[key]])
        ) as Partial<EnvironmentState>,
    }
  )
);

// The Python picked or the sleap-nn channel chosen in another window applies here too.
followOtherWindows(useEnvironmentStore);
