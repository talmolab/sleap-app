/**
 * Backend command wrappers for Tauri invoke calls.
 *
 * Provides typed wrappers around Tauri `invoke()` for Rust backend commands.
 * In browser mode, these return stub/unavailable results.
 */

import { isTauri } from "./index";
import { sleapCmd } from "@/lib/sleapPlugin";
import { saveSlpToBytes, type Labels, type Skeleton } from "@talmolab/sleap-io.js";
import type { JobLabelsCopy } from "@/lib/jobLabelsFile";
import { legacyV2WriteOptions } from "@/lib/slpFormat";
import { assertRangeBackendsValid } from "@/lib/rangeReadGuard";
import { installedSleapNnVersion, sleapNnSupportsSlp3 } from "@/lib/sleapNnVersion";
import type { InferenceConfig } from "@/stores/inferenceStore";
import {
  buildInferenceArgs,
  formatFramesArg,
  framesExcludingUserLabeled,
  isPredictSupported,
  listsFramesItself,
  MAX_FRAMES_ARG_LENGTH,
  pickInferenceSubcommand,
  PROJECT_TARGETS,
  projectTargetFrames,
  randomSampleFrameCount,
  userLabeledFramesOf,
} from "./inferenceArgs";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { formatRunTimestamp as formatPredictionsTimestamp } from "@/lib/timestamp";
import { buildTrainingArgs } from "./trainingArgs";
import { buildExportArgs, type BuildExportArgsOptions } from "./exportArgs";

function sampleRandomFrames(totalFrames: number, count: number): number[] {
  const n = Math.min(count, totalFrames);
  const indices = Array.from({ length: totalFrames }, (_, i) => i);
  for (let i = indices.length - 1; i > 0 && i >= indices.length - n; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  return indices.slice(indices.length - n).sort((a, b) => a - b);
}

// === Types matching Rust structs ===

export interface UvInfo {
  available: boolean;
  version: string | null;
  path: string | null;
  pythonDir: string | null;
  /** `null` = the self-update check couldn't run or doesn't apply (offline, timed out, or see selfUpdateSupported); otherwise whether a newer uv version is available. */
  updateAvailable: boolean | null;
  latestVersion: string | null;
  /** `false` = uv was installed via a package manager (brew/pip/etc.) and refuses to self-update; `null` = not determined yet. */
  selfUpdateSupported: boolean | null;
}

export interface UvTool {
  name: string;
  version: string | null;
  commands: string[];
  /** `null` = update check couldn't run (offline, timed out); otherwise whether a newer version is available. */
  updateAvailable: boolean | null;
  latestVersion: string | null;
  /** The commit it was installed from, when it came from a branch (Dev channel) rather than PyPI. */
  commit?: string | null;
}

export interface PythonInterpreter {
  key: string;
  version: string;
  path: string | null;
  source: "managed" | "system" | "download";
}

export interface PythonInfo {
  path: string;
  version: string | null;
  sleapNnVersion: string | null;
}

export type ProcessEvent =
  | { event: "stdout"; data: { line: string } }
  | { event: "stderr"; data: { line: string } }
  | { event: "finished"; data: { success: boolean; code: number | null } };

// === Helpers ===

async function invokeCmd<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(sleapCmd(cmd), args);
}

// === Detection commands ===

/** Detect whether `uv` is installed and get its version. */
export async function detectUv(): Promise<UvInfo> {
  if (!isTauri) {
    return {
      available: false,
      version: null,
      path: null,
      pythonDir: null,
      updateAvailable: null,
      latestVersion: null,
      selfUpdateSupported: null,
    };
  }
  return invokeCmd<UvInfo>("detect_uv");
}

/** List tools installed via `uv tool`. */
export async function listUvTools(): Promise<UvTool[]> {
  if (!isTauri) return [];
  return invokeCmd<UvTool[]>("list_uv_tools");
}

/** List installed Python interpreters (via `uv python list --only-installed`). */
export async function listPythonInterpreters(): Promise<PythonInterpreter[]> {
  if (!isTauri) return [];
  return invokeCmd<PythonInterpreter[]>("list_python_interpreters");
}

/** List Python versions available for download. */
export async function listDownloadablePythons(): Promise<PythonInterpreter[]> {
  if (!isTauri) return [];
  return invokeCmd<PythonInterpreter[]>("list_downloadable_pythons");
}

/** Check a specific Python interpreter for version and package availability. */
export async function checkPython(pythonPath: string): Promise<PythonInfo> {
  if (!isTauri) {
    return {
      path: pythonPath,
      version: null,
      sleapNnVersion: null,
    };
  }
  return invokeCmd<PythonInfo>("check_python", { pythonPath });
}

// === Install commands (streaming via Channel) ===

async function streamingInvoke<T = void>(
  cmd: string,
  args: Record<string, unknown>,
  onEvent: (event: ProcessEvent) => void
): Promise<T> {
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  const channel = new Channel<ProcessEvent>();
  channel.onmessage = onEvent;
  return invoke<T>(sleapCmd(cmd), { ...args, onEvent: channel });
}

/** Install a Python version via `uv python install`. */
export async function installPython(
  version: string,
  onEvent: (event: ProcessEvent) => void
): Promise<void> {
  if (!isTauri) return;
  await streamingInvoke("install_python", { version }, onEvent);
}

/** Detect GPU type: "cuda", "mps", or "cpu". */
export async function detectGpu(): Promise<string> {
  return invokeCmd<string>("detect_gpu", {});
}

/**
 * Accelerator + GPU info for the installed sleap-nn, as reported by the torch
 * inside its own uv-tool venv (sleap-nn's `get_system_info_dict()`, the same
 * data `sleap-nn system` prints).
 *
 * Distinct from `detectGpu()` above, which probes the MACHINE with nvidia-smi
 * to choose a torch extra at install time. Here the question is whether the
 * torch that's actually installed can use the GPU — a CUDA box with a CPU-only
 * wheel reports `accelerator: "cpu"`, which is the "reinstall sleap-nn" signal.
 */
export interface AcceleratorInfo {
  /** `null` only when nothing could be probed (see `error`); no GPU is `"cpu"`. */
  accelerator: "cuda" | "mps" | "cpu" | null;
  /**
   * Devices torch can use: the CUDA device count, or 0 for CPU.
   *
   * MPS reports 1 — Lightning's `devices=1` convention, not a real device
   * count (Metal exposes one unified GPU that isn't enumerable). Don't render
   * it as "1 GPU" on a Mac; `summarizeAccelerator` shows a count for CUDA only.
   */
  gpuCount: number;
  /** Per-device descriptions, e.g. "NVIDIA RTX 4090 (23.6 GB)". CUDA only. */
  gpus: string[];
  torchVersion: string | null;
  cudaVersion: string | null;
  /** Present even when CUDA isn't usable — a driver with no CUDA means a CPU-only wheel. */
  driverVersion: string | null;
  /** Whether `driverVersion` meets `driverMinRequired`; `null` when undeterminable. */
  driverCompatible: boolean | null;
  driverMinRequired: string | null;
  /** "macos" | "windows" | "linux" — gates which accelerator is even reachable. */
  os: string;
  error: string | null;
}

const NO_ACCELERATOR_INFO: AcceleratorInfo = {
  accelerator: null,
  gpuCount: 0,
  gpus: [],
  torchVersion: null,
  cudaVersion: null,
  driverVersion: null,
  driverCompatible: null,
  driverMinRequired: null,
  os: "",
  error: "GPU detection is only available in the desktop app.",
};

export async function detectAccelerator(): Promise<AcceleratorInfo> {
  if (!isTauri) return NO_ACCELERATOR_INFO;
  return invokeCmd<AcceleratorInfo>("detect_accelerator", {});
}

/**
 * Which optional extras the installed sleap-nn carries, probed by looking for
 * the modules they bring in — `uv tool list` reports the tool's version but
 * not which extras it was built with.
 */
export interface SleapNnExtras {
  /** sleap-nn's `[export]` extra: onnx + onnxruntime. */
  onnx: boolean;
  /** sleap-nn's `[tensorrt]` extra: tensorrt + torch_tensorrt. */
  tensorrt: boolean;
  /** sleap-nn's `[backbones]` extra: timm + transformers (DETR & pretrained ViT backbones). */
  backbones?: boolean;
  /** Python version of the installed sleap-nn venv (e.g. `"3.12.7"`), when probed. */
  pythonVersion?: string | null;
  /** Installed `sleap-io` version inside sleap-nn's venv (e.g. `"0.10.0a0"`), when probed. */
  sleapIoVersion?: string | null;
  /**
   * Whether TensorRT is installable here at all. sleap-nn marks both tensorrt
   * deps linux/win-only, so on macOS the extra resolves to nothing — asking
   * for it would install nothing and silently "succeed".
   */
  tensorrtSupported: boolean;
  error: string | null;
}

export async function detectSleapNnExtras(): Promise<SleapNnExtras> {
  if (!isTauri) {
    return {
      onnx: false,
      tensorrt: false,
      sleapIoVersion: null,
      tensorrtSupported: false,
      error: "Extras detection is only available in the desktop app.",
    };
  }
  return invokeCmd<SleapNnExtras>("detect_sleap_nn_extras", {});
}

/**
 * Available non-yanked PyPI versions for `sleap-nn` and `sleap-io`.
 * Used for channel-aware update checks (`stable` vs `prerelease`) and
 * tracking `--with sleap-io` companion updates that `uv tool list --outdated`
 * doesn't inspect.
 */
export interface PyPiPackageVersions {
  sleapNn: string[];
  sleapIo: string[];
  error: string | null;
}

export async function checkSleapNnVersions(): Promise<PyPiPackageVersions> {
  if (!isTauri) {
    return { sleapNn: [], sleapIo: [], error: null };
  }
  return invokeCmd<PyPiPackageVersions>("check_sleap_nn_versions", {});
}

/** Point-in-time GPU stats (NVIDIA util/VRAM via nvidia-smi; backend-only on mps/cpu). */
export interface GpuStats {
  backend: string;
  name: string | null;
  memoryTotalMb: number | null;
  memoryUsedMb: number | null;
  utilizationPct: number | null;
}

export async function gpuStats(): Promise<GpuStats> {
  return invokeCmd<GpuStats>("gpu_stats", {});
}

/** WandB auth status detected from the local machine (env var or ~/.netrc). */
export interface WandbAuth {
  authenticated: boolean;
  source: string | null;
  username: string | null;
}

/**
 * Detect whether WandB is already authenticated on this (desktop) machine —
 * `WANDB_API_KEY` env var or cached `~/.netrc` credentials — so the training
 * dialog can tell the user the API key is optional. Returns a
 * not-authenticated result in the browser (the training machine isn't this one).
 */
export async function checkWandbAuth(): Promise<WandbAuth> {
  if (!isTauri) return { authenticated: false, source: null, username: null };
  return invokeCmd<WandbAuth>("check_wandb_auth", {});
}

/** An account a training or inference tool signs in to (credentials.rs). */
export type CredentialService = "wandb" | "huggingface";

/** Sign-in state of one account on this computer, read from the tool's own credential store. */
export interface CredentialStatus {
  service: CredentialService;
  signedIn: boolean;
  /** `env` (an environment variable the app can't change) or `file`. */
  source: "env" | "file" | null;
  /** The variable name or file path it came from. */
  location: string | null;
  /** Where a sign-in made here is written. */
  storePath: string | null;
  /** Account name, when known (after signing in or checking with the service). */
  username: string | null;
}

/** Whether this computer is signed in, without contacting the service. Desktop only. */
export async function credentialStatus(service: CredentialService): Promise<CredentialStatus> {
  return invokeCmd<CredentialStatus>("credential_status", { service });
}

/** Ask the service whose account the stored credential is; rejects if it refuses it. */
export async function credentialVerify(service: CredentialService): Promise<CredentialStatus> {
  return invokeCmd<CredentialStatus>("credential_verify", { service });
}

/** Check `key` with the service, then save it in the tool's own credential store. */
export async function credentialSignIn(service: CredentialService, key: string): Promise<CredentialStatus> {
  return invokeCmd<CredentialStatus>("credential_sign_in", { service, key });
}

/** Remove the saved credential from the tool's store (not one set by an environment variable). */
export async function credentialSignOut(service: CredentialService): Promise<CredentialStatus> {
  return invokeCmd<CredentialStatus>("credential_sign_out", { service });
}

/** Install a uv tool (e.g., sleap-nn). */
export async function installUvTool(
  pkg: string,
  pythonPath: string | null,
  force: boolean,
  onEvent: (event: ProcessEvent) => void,
  extraArgs?: string[]
): Promise<void> {
  if (!isTauri) return;
  await streamingInvoke(
    "install_uv_tool",
    { package: pkg, pythonPath, force, extraArgs: extraArgs ?? null },
    onEvent
  );
}

/** Upgrade a uv tool to its latest version. */
export async function upgradeUvTool(
  pkg: string,
  onEvent: (event: ProcessEvent) => void
): Promise<void> {
  if (!isTauri) return;
  await streamingInvoke("upgrade_uv_tool", { package: pkg }, onEvent);
}

/** Uninstall a uv tool via `uv tool uninstall`. */
export async function uninstallUvTool(
  pkg: string,
  onEvent: (event: ProcessEvent) => void
): Promise<void> {
  if (!isTauri) return;
  await streamingInvoke("uninstall_uv_tool", { package: pkg }, onEvent);
}

/** Update uv itself via `uv self update`. */
export async function updateUv(
  onEvent: (event: ProcessEvent) => void
): Promise<void> {
  if (!isTauri) return;
  await streamingInvoke("update_uv", {}, onEvent);
}

/** Install uv via the official install script. */
export async function installUv(
  onEvent: (event: ProcessEvent) => void
): Promise<void> {
  if (!isTauri) return;
  await streamingInvoke("install_uv", {}, onEvent);
}

/**
 * Spawn a long-running command and stream stdout/stderr via Channel.
 * Returns true if the process exited successfully.
 *
 * `gpuJob` marks local training/inference: Rust refuses it while "Share This
 * Computer" runs a remote job, and holds the worker's GPU lock while it runs
 * (src-tauri/src/managed_worker.rs, `begin_local_gpu_job`). Rust also infers
 * it for `sleap-nn train|track|predict` when not given.
 */
export async function runPythonCommand(
  program: string,
  args: string[],
  onEvent: (event: ProcessEvent) => void,
  gpuJob?: "training" | "inference",
): Promise<boolean> {
  if (!isTauri) {
    console.warn("runPythonCommand is only available in Tauri");
    return false;
  }
  return streamingInvoke<boolean>(
    "run_python_command",
    { program, args, gpuJob: gpuJob ?? null },
    onEvent,
  );
}

/**
 * Cancel the currently running subprocess.
 */
export async function cancelCommand(): Promise<void> {
  if (!isTauri) return;
  return invokeCmd<void>("cancel_command");
}

/**
 * Convert a SLEAP `.slp` file (on disk) to NWB (ndx-pose) by running sleap-io in
 * the sleap-nn uv-tool venv — the same interpreter as training/inference, which
 * already carries `pynwb` + `ndx-pose`. Rust removes `slpPath` (a temp handoff
 * file) after. Rejects with `SLEAP_NN_NOT_INSTALLED` when the sleap-nn env is
 * missing, or the trailing line of the Python error otherwise. Desktop only.
 */
export async function exportNwb(slpPath: string, nwbPath: string): Promise<void> {
  if (!isTauri) throw new Error("NWB export requires the desktop app");
  return invokeCmd<void>("export_nwb", { slpPath, nwbPath });
}

/**
 * Start ZMQ PUB relay on port 9000 for sending stop commands to sleap-nn.
 * Cleans up any stale processes on the port before binding.
 */
export async function startZmqRelay(): Promise<void> {
  if (!isTauri) return;
  return invokeCmd<void>("start_zmq_relay");
}

/**
 * Send stop command to sleap-nn via ZMQ relay.
 * sleap-nn finishes the current epoch, saves checkpoint, exits with code 0.
 */
export async function sendTrainingStop(): Promise<void> {
  if (!isTauri) return;
  console.log("[backend] Sending stop via ZMQ relay...");
  await invokeCmd<void>("send_training_stop");
  console.log("[backend] Stop command sent");
}

/**
 * Kill the ZMQ relay process.
 */
export async function stopZmqRelay(): Promise<void> {
  if (!isTauri) return;
  return invokeCmd<void>("stop_zmq_relay");
}

/**
 * Spawn the warm overlay-serve sidecar (resolving the app's sleap-nn env + bundled
 * script in Rust) and return its loopback port. The app then fetches confidence maps
 * from `http://127.0.0.1:<port>/infer`. Desktop-only.
 *
 * @param modelPaths Trained model directories (top-down = centroid +
 *   centered-instance, in any order — the type is detected from each config).
 * @param device Torch device: "mps" | "cuda" | "cpu".
 */
export async function spawnOverlayServe(
  modelPaths: string[],
  device: string,
): Promise<number> {
  if (!isTauri) throw new Error("Model-output overlays require the desktop app");
  return invokeCmd<number>("start_overlay_serve", { modelPaths, device });
}

/** Kill the overlay-serve sidecar. No-op outside Tauri. */
export async function killOverlayServe(): Promise<void> {
  if (!isTauri) return;
  return invokeCmd<void>("stop_overlay_serve");
}

/**
 * Start the ZMQ SUB progress relay (binds :9001) that forwards sleap-nn
 * training loss telemetry to the frontend as "training-progress" events.
 * No-op outside Tauri.
 */
export async function startProgressRelay(): Promise<void> {
  if (!isTauri) return;
  return invokeCmd<void>("start_progress_relay");
}

/** Stop the ZMQ SUB progress relay. No-op outside Tauri. */
export async function stopProgressRelay(): Promise<void> {
  if (!isTauri) return;
  return invokeCmd<void>("stop_progress_relay");
}

/**
 * Subscribe to training-progress events emitted by the Rust SUB relay.
 * Each payload is one raw sleap-nn ZMQ message (JSON string). Returns an
 * unlisten function. No-op (returns a noop unlisten) outside Tauri.
 */
export async function listenTrainingProgress(
  cb: (msg: string) => void,
): Promise<UnlistenFn> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<string>("training-progress", (event) => cb(event.payload));
}

/**
 * Run a single sleap-nn train command for one config.
 * 1. Write the YAML config to a temp file
 * 2. Build `sleap-nn train --config-name <name> --config-dir <dir>` with Hydra overrides
 * 3. Spawn process with streaming
 */
export async function runTraining(
  configYaml: string,
  labelsPath: string,
  runName: string,
  onEvent: (event: ProcessEvent) => void,
  modelDir?: string,
  dryRun = false,
): Promise<{ success: boolean; command: string; modelPath: string }> {
  if (!isTauri) {
    console.warn("Training is only available in Tauri desktop mode");
    return { success: false, command: "", modelPath: "" };
  }

  const { writeFile } = await import("@tauri-apps/plugin-fs");
  const { tempDir, join } = await import("@tauri-apps/api/path");

  const tmp = await tempDir();
  const configFileName = `sleap_train_config_${Date.now()}.yaml`;
  // join() (not string concat) — tempDir() is not guaranteed to end in a separator
  // (e.g. Linux "/tmp", or a slash-less $TMPDIR), which would mangle the path.
  const configPath = await join(tmp, configFileName);

  await writeFile(configPath, new TextEncoder().encode(configYaml));
  console.log("[training] Wrote config to:", configPath);

  // Use provided modelDir or default to temp/models
  const ckptDir = modelDir || (await join(tmp, "sleap_models"));
  const modelPath = `${ckptDir}/${runName}`;

  // Hydra reads these as `key=value` overrides; interpolated values are quoted
  // so a run name's legacy `.n=<count>` suffix (or a project path containing
  // `=`) can't crash the parser. See ./trainingArgs.ts.
  const args = buildTrainingArgs({
    configFileName,
    configDir: tmp,
    labelsPath,
    runName,
    ckptDir,
    dryRun,
  });

  const command = `sleap-nn ${args.join(" ")}`;
  console.log("[training] Running:", command);
  console.log("[training] Model will be saved to:", modelPath);

  const success = await runPythonCommand("sleap-nn", args, onEvent, "training");
  console.log("[training] Process finished: success=%s", success);

  return { success, command, modelPath };
}

/**
 * Run sleap-nn inference. Orchestrates the full pipeline:
 * 1. Serialize current Labels to a temp .slp file
 * 2. Build CLI args with data path, output path, and config
 * 3. Spawn process with streaming
 */
export interface RunInferenceOptions {
  /**
   * Labels to give sleap-nn instead of the project file (written to a temp
   * .slp) — a multi-skeleton run's per-skeleton copy (see
   * `labelsForSkeleton`). Ignored when the run reads the video file directly.
   */
  inputLabels?: Labels;
  /** Extra tag in the predictions filename (e.g. the skeleton's name). */
  outputTag?: string;
  /**
   * Multi-skeleton run: the skeleton it predicts. "Exclude user-labeled
   * frames" then skips only frames with a user instance of THIS skeleton,
   * as sleap-nn does on the per-skeleton copy.
   */
  skeleton?: Skeleton;
  /**
   * The job's 2.x copy of the project, shared by its runs (see
   * `jobLabelsFile.ts`); used only when the project file is still in SLP
   * format 3.0. Without one, a run that needs a copy writes its own and
   * deletes it when sleap-nn exits.
   */
  labelsCopy?: JobLabelsCopy;
}

export async function runInference(
  config: InferenceConfig,
  projectPath: string | null,
  onEvent: (event: ProcessEvent) => void,
  optsOrCopy: RunInferenceOptions | JobLabelsCopy = {},
): Promise<{
  success: boolean;
  outputPath: string | null;
  command: string;
  /** Not run: Exclude user-labeled frames left no frame of the target to predict. */
  nothingToPredict?: boolean;
}> {
  const opts: RunInferenceOptions =
    typeof optsOrCopy === "object" &&
    optsOrCopy !== null &&
    "path" in optsOrCopy &&
    typeof (optsOrCopy as JobLabelsCopy).path === "function"
      ? { labelsCopy: optsOrCopy as JobLabelsCopy }
      : (optsOrCopy as RunInferenceOptions);
  const labelsCopy = opts.labelsCopy;
  if (!isTauri) {
    console.warn("Inference is only available in Tauri desktop mode");
    return { success: false, outputPath: null, command: "" };
  }

  const { tempDir, join, dirname, basename } = await import("@tauri-apps/api/path");

  const tmp = await tempDir();
  const ts = Date.now();

  // Resolve the installed sleap-nn version up front (preferring the uv-tool
  // entry, which is what actually runs, with pythonCheck as fallback). This
  // drives both SLP 3.0 native passthrough (>= 0.4.0a5) and `predict` vs
  // legacy `track` subcommand selection.
  const program = "sleap-nn";
  let sleapNnVersion: string | null = null;
  try {
    const { useEnvironmentStore } = await import("@/stores/environmentStore");
    sleapNnVersion = installedSleapNnVersion(useEnvironmentStore.getState());
  } catch {
    sleapNnVersion = null;
  }
  const nativeSlp3 = sleapNnSupportsSlp3(sleapNnVersion);

  // Use the original project file if available, otherwise serialize. A
  // project file still in SLP format 3.0 is read through the job's 2.x copy
  // only when the installed sleap-nn is < 0.4.0a5 (or unknown); sleap-nn
  // 0.4.0a5+ reads the app's SLP 3.0 files (via sleap-io >= 0.10.0a3). A per-skeleton
  // input (opts.inputLabels) is written further down — both only when the run
  // doesn't read the video file directly.
  const { projectFileIsFormat3, createJobLabelsCopy } = await import("@/lib/jobLabelsFile");
  let dataPath: string | null = null;
  if (opts.inputLabels) {
    if (projectPath) console.log("[inference] Using project file:", projectPath);
  } else if (projectPath) {
    const { useAppStore } = await import("@/stores/appStore");
    if (!projectFileIsFormat3(useAppStore.getState().labels) || nativeSlp3) {
      dataPath = projectPath;
      console.log("[inference] Using project file:", dataPath);
    }
  } else {
    const { writeFile } = await import("@tauri-apps/plugin-fs");
    // Lazy import to avoid pulling in saveSlpToBytes when not needed
    const { useAppStore } = await import("@/stores/appStore");
    const labels = useAppStore.getState().labels;
    if (!labels) throw new Error("No project loaded");
    assertRangeBackendsValid(labels);
    dataPath = await join(tmp, `sleap_inference_input_${ts}.slp`);
    console.log("[inference] Serializing project to temp file:", dataPath);
    const bytes = nativeSlp3
      ? await saveSlpToBytes(labels)
      : await saveSlpToBytes(labels, legacyV2WriteOptions());
    await writeFile(dataPath, bytes);
    console.log("[inference] Wrote %d bytes to %s", bytes.byteLength, dataPath);
  }

  // "frame"/"video"/"random_video"/a custom range all scope to a single video
  // (config.videoIndex is a real index, not "all"). If that video has its own
  // file — i.e. it's not embedded in a .pkg.slp and not an image sequence —
  // point --data_path directly at it and drop --video_index, so sleap-nn reads
  // it via VideoProvider instead of silently subsetting only already-labeled
  // frames via LabelsProvider when --data_path is a .slp (talmolab/sleap#2848).
  // Embedded/image-sequence videos have no file of their own, so they keep the
  // project-file route below.
  //
  // NEVER for track-only: sleap-nn's retrack-only path requires --data_path to
  // be a .slp (it needs the existing instances to retrack; a raw video has
  // none) — pointing it at the video file errors with "Tracking-only mode
  // requires --data_path to be a .slp file." Verified against a real run.
  let videoDataPath: string | null = null;
  // "Poses on Boxes" needs the .slp (sleap-nn refuses --boxes with a video file or --video_index).
  if (!config.trackOnly && config.videoIndex !== "all" && config.pipeline !== "pose-from-boxes") {
    const { useAppStore } = await import("@/stores/appStore");
    const video = useAppStore.getState().labels?.videos[config.videoIndex] ?? null;
    const filename = video?.filename;
    if (video && !video.hasEmbeddedImages && typeof filename === "string") {
      videoDataPath = filename;
    }
  }

  // "Poses on Boxes" (#659): sleap-nn reads seed boxes from a .slp's predicted
  // boxes. Write the project (from memory, so unsaved boxes count) to a temp
  // .slp used as both --data_path and --boxes: as it is for predicted boxes,
  // or with a score-1 predicted copy of each drawn box. "gt" needs no file.
  if (config.pipeline === "pose-from-boxes" && config.givenBoxes !== "gt") {
    const { useAppStore } = await import("@/stores/appStore");
    const { projectWithSeedBoxes, seedEmbedPairs } = await import("@/lib/boxInference");
    const labels = useAppStore.getState().labels;
    if (!labels) throw new Error("No project loaded");
    const seeded = projectWithSeedBoxes(labels, config.givenBoxes === "drawn" ? "drawn" : "predicted");
    const { writeFile } = await import("@tauri-apps/plugin-fs");
    const seededPath = await join(tmp, `sleap_inference_boxes_${ts}.slp`);
    // A video embedded in the project (.pkg.slp) has no file a copy could
    // reference: re-embed just its frames. Videos with their own file stay references.
    const embed = seedEmbedPairs(seeded);
    const bytes = nativeSlp3
      ? await saveSlpToBytes(seeded, { embed })
      : await saveSlpToBytes(seeded, legacyV2WriteOptions({ embed }));
    await writeFile(seededPath, bytes);
    console.log("[inference] Wrote the project with its seed boxes to %s", seededPath);
    dataPath = seededPath;
    config = { ...config, givenBoxesPath: seededPath };
  }

  // The current-frame index for frameRange === "frame" (needs the app store).
  let currentFrameIdx: number | undefined;
  if (config.frameRange === "frame") {
    const { useAppStore } = await import("@/stores/appStore");
    currentFrameIdx = useAppStore.getState().frameIdx;
  }

  // Pick the sleap-nn subcommand by installed version: the new `predict`
  // (Predictor) pipeline when available (>= 0.3.2), else fall back to the legacy
  // `track` command — present in every sleap-nn version and exactly what the app
  // invoked before the `predict` migration. Older installs are never blocked and
  // see no regression; only newer installs get the new pipeline.
  const subcommand = pickInferenceSubcommand(sleapNnVersion);
  if (subcommand === "track") {
    console.log(
      "[inference] sleap-nn v%s predates the 'predict' command; using legacy 'track'.",
      sleapNnVersion
    );
  }

  // Resolve random-video frame sampling here (needs the app store + RNG); the
  // rest of the argv is built by the pure buildInferenceArgs helper.
  let sampledFrames: number[] | undefined;
  if (config.frameRange === "random_video") {
    const { useAppStore } = await import("@/stores/appStore");
    const { labels, video: activeVideo } = useAppStore.getState();
    const nFrames = randomSampleFrameCount(config.videoIndex, labels?.videos, activeVideo);
    if (nFrames === 0) {
      const which = config.videoIndex === "all" ? "the current video" : `video ${config.videoIndex + 1}`;
      throw new Error(`Cannot sample: ${which} has an unknown frame count`);
    }
    sampledFrames = sampleRandomFrames(nFrames, config.sampleCount);
  }

  // A raw video has no annotations, so sleap-nn ignores --exclude_user_labeled
  // for it and predicts every frame. List the target's frames minus the
  // user-labeled ones here instead. A list too long for one command line goes
  // back to the project-file route, where sleap-nn >= 0.3.5 filters the video's
  // frames by its annotations itself.
  let frames: number[] | undefined;
  // A box detector run lists its frames itself too, on the project file: sleap-nn
  // counts only frames with a user pose as labeled, not ones with drawn boxes.
  const ownList = listsFramesItself(config);
  if ((videoDataPath || ownList) && config.excludeUserLabeled && config.videoIndex !== "all") {
    const { useAppStore } = await import("@/stores/appStore");
    const labels = useAppStore.getState().labels;
    const video = labels?.videos[config.videoIndex];
    const nFrames = video?.shape?.[0] ?? 0;
    const userLabeledFrames =
      ownList && labels && video
        ? userLabeledFramesOf(labels, video)
        : new Set(
            (labels?.labeledFrames ?? [])
              .filter((lf) =>
                lf.video === video &&
                (opts.skeleton
                  ? lf.userInstances.some((inst) => inst.skeleton === opts.skeleton)
                  : lf.hasUserInstances),
              )
              .map((lf) => lf.frameIdx),
          );
    const fr = config.frameRange;
    const projectTarget = typeof fr === "string" && PROJECT_TARGETS.has(fr);
    const targetFrames = ownList && projectTarget && labels && video ? projectTargetFrames(labels, video, fr) : undefined;
    const listed =
      (fr === "video" && nFrames === 0) || (projectTarget && !targetFrames)
        ? null
        : framesExcludingUserLabeled(config, {
            nFrames,
            userLabeledFrames,
            currentFrameIdx,
            sampledFrames,
            targetFrames,
          });
    if (listed?.length === 0) {
      return { success: true, outputPath: null, command: "", nothingToPredict: true };
    }
    if (listed && formatFramesArg(listed).length <= MAX_FRAMES_ARG_LENGTH) {
      frames = listed;
      if (ownList) console.log("[inference] Predicting %d frame(s) not yet labeled (listed by the app)", listed.length);
    } else if (!videoDataPath) {
      // The project file: sleap-nn's own filter, then the merge drops the
      // predictions on frames with drawn boxes (mergeOptionsFor).
    } else if (subcommand === "predict" && isPredictSupported(sleapNnVersion, "0.3.5")) {
      videoDataPath = null;
    } else {
      throw new Error(
        "Too many frames to list for \"Exclude user-labeled frames\" with this sleap-nn " +
          "version. Update sleap-nn to 0.3.5 or later, or turn the option off."
      );
    }
  }

  if (videoDataPath) {
    dataPath = videoDataPath;
    console.log("[inference] Video-scoped run targeting the video file directly:", dataPath);
  } else if (opts.inputLabels) {
    assertRangeBackendsValid(opts.inputLabels);
    const { writeFile } = await import("@tauri-apps/plugin-fs");
    const tag = opts.outputTag ? `_${opts.outputTag}` : "";
    dataPath = await join(tmp, `sleap_inference_input_${ts}${tag}.slp`);
    const bytes = nativeSlp3
      ? await saveSlpToBytes(opts.inputLabels)
      : await saveSlpToBytes(opts.inputLabels, legacyV2WriteOptions());
    await writeFile(dataPath, bytes);
    console.log("[inference] Wrote per-skeleton input (%d bytes) to %s", bytes.byteLength, dataPath);
  }

  // Resolve where to write the predictions file, matching legacy SLEAP GUI
  // (sleap/gui/learning/runners.py): a `predictions/` folder next to the saved
  // project file, or next to the source video when the project has never been
  // saved. Falls back to the OS temp dir only when neither is resolvable.
  const ensurePredictionsDirNextToProject = async (pPath: string): Promise<string> => {
    const dir = await join(await dirname(pPath), "predictions");
    const { mkdir } = await import("@tauri-apps/plugin-fs");
    await mkdir(dir, { recursive: true });
    return dir;
  };

  let predictionsDir: string;
  let sourceName: string;
  let videoPrefix = "";
  if (videoDataPath) {
    // Named after the video, matching legacy's basename(item.path) post-#2848.
    sourceName = await basename(videoDataPath);
    predictionsDir = projectPath
      ? await ensurePredictionsDirNextToProject(projectPath)
      : await dirname(videoDataPath);
  } else if (projectPath) {
    predictionsDir = await ensurePredictionsDirNextToProject(projectPath);
    sourceName = await basename(projectPath);
    // Embedded/image-sequence videos in a project all share one filename, so
    // the index is the only thing that disambiguates per-video runs.
    if (typeof config.videoIndex === "number") {
      videoPrefix = `video${config.videoIndex}_`;
    }
  } else {
    const { useAppStore } = await import("@/stores/appStore");
    const activeVideo = useAppStore.getState().video;
    const videoFilename = activeVideo?.filename;
    const videoPath = Array.isArray(videoFilename) ? videoFilename[0] : videoFilename;
    if (videoPath) {
      predictionsDir = await dirname(videoPath);
      sourceName = await basename(videoPath);
    } else {
      predictionsDir = tmp;
      sourceName = "sleap_inference_output";
    }
  }
  const outputPath = await join(
    predictionsDir,
    `${videoPrefix}${sourceName}${opts.outputTag ? `.${opts.outputTag}` : ""}.${formatPredictionsTimestamp()}.predictions.slp`
  );

  // The project file is in format 3.0 and the run reads the project: use the
  // job's 2.x copy (or this run's own, deleted when sleap-nn exits).
  let ownCopy: JobLabelsCopy | null = null;
  try {
    if (dataPath === null) {
      const copy = labelsCopy ?? (ownCopy = createJobLabelsCopy("inference"));
      dataPath = await copy.path();
    }
    const args = buildInferenceArgs(config, {
      dataPath,
      outputPath,
      sampledFrames,
      currentFrameIdx,
      suppressVideoIndex: videoDataPath !== null,
      subcommand,
      frames,
    });

    const command = `${program} ${args.join(" ")}`;
    console.log("[inference] Running:", command);
    const success = await runPythonCommand(program, args, onEvent, "inference");
    console.log("[inference] Process finished: success=%s, output=%s", success, outputPath);
    return { success, outputPath, command };
  } finally {
    await ownCopy?.release();
  }
}

/**
 * Track a predictions .slp by appearance with a trained Re-ID (embedding)
 * model: `sleap-nn predict -i <predictions> -m <model> --tracking`
 * (lib/reidTracking.ts). Desktop only.
 */
export async function runReidTracking(
  opts: import("@/lib/reidTracking").ReidTrackArgsOptions,
  onEvent: (event: ProcessEvent) => void,
): Promise<{ success: boolean; command: string; outputPath: string }> {
  if (!isTauri) {
    console.warn("Re-ID tracking is only available in Tauri desktop mode");
    return { success: false, command: "", outputPath: opts.outputPath };
  }
  const { buildReidTrackArgs } = await import("@/lib/reidTracking");
  const args = buildReidTrackArgs(opts);
  const command = `sleap-nn ${args.join(" ")}`;
  console.log("[reid-tracking] Running:", command);
  const success = await runPythonCommand("sleap-nn", args, onEvent, "inference");
  return { success, command, outputPath: opts.outputPath };
}

/**
 * Run `sleap-nn export` to convert trained model directory(ies) to ONNX /
 * TensorRT. `opts.modelPaths` are run directories (a top-down model passes both
 * the centroid + centered_instance dirs together); the exported model.onnx /
 * model.trt land in `opts.outputDir`. Streams stdout/stderr like train/predict
 * via the existing `run_python_command` — no dedicated Rust command needed.
 */
export async function runExport(
  opts: BuildExportArgsOptions,
  onEvent: (event: ProcessEvent) => void,
): Promise<{ success: boolean; command: string; outputDir: string }> {
  if (!isTauri) {
    console.warn("Model export is only available in Tauri desktop mode");
    return { success: false, command: "", outputDir: opts.outputDir };
  }
  const args = buildExportArgs(opts);
  const command = `sleap-nn ${args.join(" ")}`;
  console.log("[export] Running:", command);
  const success = await runPythonCommand("sleap-nn", args, onEvent);
  console.log("[export] Process finished: success=%s", success);
  return { success, command, outputDir: opts.outputDir };
}
