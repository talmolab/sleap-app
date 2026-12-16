/**
 * Version & capability guards for remote `sleap-connect` workers (Split Policy):
 *
 * - CenterNet / SSD training: `sleap-nn >= 0.3.5`.
 * - CenterNet / SSD inference or post-training inference: `sleap-nn >= 0.3.5`
 *   AND (`"bbox_inference"` OR `"track_options_v2"`).
 * - `bbox_detr` and `pretrained` / `dinov2_windowed` backbones:
 *   `sleap-nn >= 0.4.0a0` + `backbones` extra (plus the inference feature above
 *   when running box inference / post-training inference).
 * - `worker-file` SLP 3.0 labels: `sleap-nn >= 0.4.0a5`, the first that reads
 *   the 3.0 files this app writes.
 *
 * Pure helpers shared by `trainingStore`, `TrainingPanel`, `InferencePanel`, and
 * `NewJobWizard` so incompatibilities surface cleanly before upload/submission.
 */
import type { WorkerInfo } from "@/lib/protocolV1/client";
import type { InferenceConfig } from "@/stores/inferenceStore";
import {
  bboxRemoteInferenceProblem,
  bboxRemoteProblem,
  isBboxHeadKey,
} from "@/lib/bboxModels";
import {
  isSleapNn04OrLater,
  isSleapNnBelowPredictOptionsV3,
  isSleapNnBelowPromptsQat,
  MIN_SLEAP_NN_PROMPTS_QAT_VERSION,
  isSleapNnVersionBelowFloor,
  MIN_SLEAP_NN_PREDICT_OPTIONS_V3_VERSION,
  MIN_SLEAP_NN_SLP3_VERSION,
  parseSleapNnVersion,
  sleapNnSupportsSlp3,
  UPDATE_SLEAP_NN_FOR_SLP3,
} from "@/lib/sleapNnVersion";
import { WORKER_PREDICT_OPTIONS_V3_FEATURE } from "@/lib/remoteInferenceSupport";
import { trainingFeatureVersionProblem } from "@/lib/trainingFeatureGates";
import { SLEAP_CONNECT_PRERELEASE_SPEC } from "@/lib/workerCommand";
import {
  nonDefaultPredictOptionsV3,
  normalizeIntegralRefinement,
  type PredictOptionsV3Config,
} from "@/platform/inferenceArgs";

/** Minimal config shape inspected by `remoteTrainingVersionProblem`. */
export interface GuardConfigEntry {
  reuse?: unknown;
  modelType?: string;
  hyperparams?: { backbone?: string; prompts?: { enabled?: boolean }; qat?: { enabled?: boolean }; embedding?: unknown; cropExtras?: unknown };
  rawYaml?: string;
  content?: string;
}

/**
 * Whether a remote worker supports box-detector jobs under the split policy:
 * - CenterNet / SSD training (default): `sleap-nn >= 0.3.5`.
 * - CenterNet / SSD inference (`inference: true`): `sleap-nn >= 0.3.5` AND
 *   (`"bbox_inference"` OR `"track_options_v2"`).
 * - DETR (`detr: true`): `sleap-nn >= 0.4.0a0` + `backbones` extra (and the
 *   inference feature above when `inference: true`).
 */
export function remoteWorkerSupportsBbox(
  info: WorkerInfo | undefined,
  opts?: { inference?: boolean; detr?: boolean },
): boolean {
  if (!info) return false;
  if (opts?.detr) {
    if (!isSleapNn04OrLater(info.sleapNnVersion)) return false;
    if (info.sleapNnExtras?.backbones === false) return false;
  } else if (bboxRemoteProblem(info.sleapNnVersion) !== null) {
    return false;
  }
  if (opts?.inference && bboxRemoteInferenceProblem(info.features) !== null) {
    return false;
  }
  return true;
}

/**
 * Why a worker can't read an SLP 3.0 labels file, or `null` when it can (or
 * when its sleap-nn version is unknown).
 */
function slp3LabelsProblem(sleapNnVersion: string | null | undefined): string | null {
  if (parseSleapNnVersion(sleapNnVersion) === null || sleapNnSupportsSlp3(sleapNnVersion)) return null;
  return (
    `SLP 3.0 labels files require a worker with sleap-nn >= ${MIN_SLEAP_NN_SLP3_VERSION} (worker has ${sleapNnVersion}). ` +
    `${UPDATE_SLEAP_NN_FOR_SLP3} on the worker, or start it with ${SLEAP_CONNECT_PRERELEASE_SPEC}.`
  );
}

function isBboxDetrConfig(cf: GuardConfigEntry): boolean {
  if (cf.modelType !== undefined) {
    return cf.modelType === "bbox_detr";
  }
  const yaml = cf.rawYaml ?? cf.content ?? "";
  if (!/bbox_detr\s*:/i.test(yaml)) return false;
  return !/^\s*bbox_detr\s*:\s*(?:null|~)\s*(?:#.*)?$/im.test(yaml);
}

/** Whether a training config YAML / hyperparams entry requires the `backbones` extra (timm/transformers) or sleap-nn 0.4. */
function configRequirements(cf: GuardConfigEntry): {
  needs04: boolean;
  needsBackbones: boolean;
  label: string | null;
} {
  const backbone = cf.hyperparams?.backbone;
  const isBboxDetr = isBboxDetrConfig(cf);
  const isPretrained = backbone === "pretrained" || backbone === "dinov2_windowed";
  if (isBboxDetr) {
    return { needs04: true, needsBackbones: true, label: "DETR box detector (bbox_detr)" };
  }
  if (isPretrained) {
    return {
      needs04: true,
      needsBackbones: true,
      label:
        backbone === "dinov2_windowed"
          ? "DINOv2 windowed backbone"
          : "pretrained backbone (timm/transformers)",
    };
  }
  return { needs04: false, needsBackbones: false, label: null };
}

/**
 * Returns an actionable error string if the target worker cannot run this
 * remote training configuration, or `null` when compatible (or when worker
 * version metadata isn't available yet and no `pendingMessage` was supplied).
 */
export function remoteTrainingVersionProblem(opts: {
  modelType: string;
  configs: ReadonlyArray<GuardConfigEntry>;
  workerInfo: WorkerInfo | undefined;
  /** True when post-training inference is enabled on the worker. */
  postInference?: boolean;
  labelsSource?: "window" | "worker-file";
  isSlp3Labels?: boolean;
  /** Error recorded while fetching `worker.info`, if any. */
  workerInfoError?: string | null;
  /** Optional message returned while `workerInfo` is still loading for a bbox job. */
  pendingMessage?: string | null;
}): string | null {
  const isBbox =
    opts.modelType === "bbox" || opts.modelType === "top_down_bbox" || opts.modelType === "top_down_bbox_id";
  const info = opts.workerInfo;

  if (!info) {
    if (isBbox) {
      if (opts.workerInfoError) return bboxRemoteProblem(null);
      if (opts.pendingMessage) return opts.pendingMessage;
    }
    return null;
  }

  if (isBbox) {
    const bboxVersionErr = bboxRemoteProblem(info.sleapNnVersion);
    if (bboxVersionErr) return bboxVersionErr;
  }

  // Training options newer than some workers' sleap-nn (lib/trainingFeatureGates.ts).
  const featureErr = trainingFeatureVersionProblem({
    modelType: opts.modelType,
    configs: opts.configs,
    version: info.sleapNnVersion,
  });
  if (featureErr) return `${featureErr} Start the worker with ${SLEAP_CONNECT_PRERELEASE_SPEC}.`;

  const knownVersion = parseSleapNnVersion(info.sleapNnVersion) !== null;
  const below04 = knownVersion && isSleapNnVersionBelowFloor(info.sleapNnVersion);

  for (const cf of opts.configs) {
    if (cf.reuse) continue;
    if (cf.hyperparams?.prompts?.enabled && isSleapNnBelowPromptsQat(info.sleapNnVersion)) {
      return `Spatial prompts require sleap-nn >= ${MIN_SLEAP_NN_PROMPTS_QAT_VERSION} (worker has ${info.sleapNnVersion}). Start the worker with ${SLEAP_CONNECT_PRERELEASE_SPEC}.`;
    }
    if (cf.hyperparams?.qat?.enabled && isSleapNnBelowPromptsQat(info.sleapNnVersion)) {
      return `Quantization-aware training requires sleap-nn >= ${MIN_SLEAP_NN_PROMPTS_QAT_VERSION} (worker has ${info.sleapNnVersion}). Start the worker with ${SLEAP_CONNECT_PRERELEASE_SPEC}.`;
    }
    const req = configRequirements(cf);
    if (req.needs04 && below04) {
      return `${req.label} requires sleap-nn >= 0.4.0a0 (worker has ${info.sleapNnVersion}). Start the worker with ${SLEAP_CONNECT_PRERELEASE_SPEC}.`;
    }
    if (req.needsBackbones && info.sleapNnExtras?.backbones === false) {
      return `${req.label} requires the pretrained backbones extra (timm/transformers), which isn't installed on this worker. Start it with ${SLEAP_CONNECT_PRERELEASE_SPEC}.`;
    }
  }

  if (opts.labelsSource === "worker-file" && opts.isSlp3Labels) {
    const slp3Err = slp3LabelsProblem(info.sleapNnVersion);
    if (slp3Err) return slp3Err;
  }

  if (isBbox && opts.postInference) {
    const inferErr = bboxRemoteInferenceProblem(info.features);
    if (inferErr) return inferErr;
  }

  return null;
}

/**
 * Blocking version/capability check for remote worker-file inference
 * (`NewJobWizard` Inference tab):
 * - Any box head (`bbox_centernet`, `bbox_ssd`, `bbox_detr`): requires
 *   `sleap-nn >= 0.3.5` AND (`"bbox_inference"` OR `"track_options_v2"`).
 * - `bbox_detr`: additionally requires `sleap-nn >= 0.4.0a0` + `backbones` extra.
 * - SLP 3.0 worker-file labels: requires `sleap-nn >= 0.4.0a5`.
 */
export function remoteWorkerInferenceProblem(opts: {
  modelHeadTypes: readonly string[];
  workerInfo: WorkerInfo | undefined;
  isSlp3Labels?: boolean;
}): string | null {
  const info = opts.workerInfo;
  if (!info) return null;

  const hasBbox = opts.modelHeadTypes.some((h) => isBboxHeadKey(h));
  const hasDetr = opts.modelHeadTypes.includes("bbox_detr");
  const knownVersion = parseSleapNnVersion(info.sleapNnVersion) !== null;
  const below04 = knownVersion && isSleapNnVersionBelowFloor(info.sleapNnVersion);

  if (hasBbox) {
    const versionErr = bboxRemoteProblem(info.sleapNnVersion);
    if (versionErr) return versionErr;
  }
  if (hasDetr) {
    if (below04) {
      return `DETR box detector (bbox_detr) requires sleap-nn >= 0.4.0a0 (worker has ${info.sleapNnVersion}). Start the worker with ${SLEAP_CONNECT_PRERELEASE_SPEC}.`;
    }
    if (info.sleapNnExtras?.backbones === false) {
      return `DETR box detector (bbox_detr) requires the pretrained backbones extra (timm/transformers), which isn't installed on this worker. Start it with ${SLEAP_CONNECT_PRERELEASE_SPEC}.`;
    }
  }
  if (hasBbox) {
    const inferErr = bboxRemoteInferenceProblem(info.features);
    if (inferErr) return inferErr;
  }
  return opts.isSlp3Labels ? slp3LabelsProblem(info.sleapNnVersion) : null;
}

/**
 * Local version guard for `predict_options_v3` inference options
 * (`bboxVisBeta`, `probposeThreshold`, `chiralityView`, `poseNmsOksThreshold`,
 * `poseNmsBoxIou`): returns an actionable message when any non-default option
 * is set and the local `sleap-nn` version is known to be `< 0.4.0a2`, or `null`
 * otherwise (including when all 5 options are at defaults or version is unknown).
 */
export function localPredictOptionsV3Problem(
  config: PredictOptionsV3Config,
  sleapNnVersion: string | null | undefined,
): string | null {
  const v3Options = nonDefaultPredictOptionsV3(config);
  if (v3Options.length === 0) return null;
  if (!isSleapNnBelowPredictOptionsV3(sleapNnVersion)) return null;
  const verb = v3Options.length === 1 ? "requires" : "require";
  return (
    `${v3Options.join(", ")} ${verb} sleap-nn >= ${MIN_SLEAP_NN_PREDICT_OPTIONS_V3_VERSION} ` +
    `(installed: ${sleapNnVersion}). Update sleap-nn in the Environment panel, or reset these options to defaults.`
  );
}

/**
 * Remote version & capability guard for `predict_options_v3` inference options:
 * returns an actionable message when any non-default option is set and the
 * remote worker either has `sleap-nn < 0.4.0a2` OR is missing
 * `"predict_options_v3"` in `workerInfo.features`.
 *
 * Returns `null` when all 5 options are at defaults/unset (zero warnings or
 * blocks for `0.4.0a1` / `v0.1.0a0` workers), when `workerInfo` isn't available
 * yet, or when the worker has BOTH `sleap-nn >= 0.4.0a2` and `"predict_options_v3"`.
 */
export function remotePredictOptionsV3Problem(
  config: PredictOptionsV3Config,
  workerInfo: WorkerInfo | undefined,
): string | null {
  const v3Options = nonDefaultPredictOptionsV3(config);
  if (v3Options.length === 0 || !workerInfo) return null;

  const missingFeature = !(workerInfo.features ?? []).includes(
    WORKER_PREDICT_OPTIONS_V3_FEATURE,
  );
  const belowV3 = isSleapNnBelowPredictOptionsV3(workerInfo.sleapNnVersion);
  if (!missingFeature && !belowV3) return null;

  const list = v3Options.join(", ");
  const verb = v3Options.length === 1 ? "requires" : "require";
  const upgrade = `Upgrade the worker with "${SLEAP_CONNECT_PRERELEASE_SPEC}" (which requires sleap-nn >= ${MIN_SLEAP_NN_PREDICT_OPTIONS_V3_VERSION}) or reset these options to defaults.`;

  if (missingFeature && belowV3) {
    return (
      `This worker runs sleap-nn ${workerInfo.sleapNnVersion} and does not advertise "${WORKER_PREDICT_OPTIONS_V3_FEATURE}"; ` +
      `${list} ${verb} sleap-nn >= ${MIN_SLEAP_NN_PREDICT_OPTIONS_V3_VERSION} and an updated sleap-connect worker. ${upgrade}`
    );
  }
  if (missingFeature) {
    return (
      `This worker's sleap-connect does not advertise "${WORKER_PREDICT_OPTIONS_V3_FEATURE}"; ` +
      `${list} ${verb} an updated sleap-connect worker with sleap-nn >= ${MIN_SLEAP_NN_PREDICT_OPTIONS_V3_VERSION}. ${upgrade}`
    );
  }
  return (
    `This worker runs sleap-nn ${workerInfo.sleapNnVersion}; ` +
    `${list} ${verb} sleap-nn >= ${MIN_SLEAP_NN_PREDICT_OPTIONS_V3_VERSION}. ${upgrade}`
  );
}

/**
 * Returns a warning string if the selected remote inference options require
 * `sleap-nn >= 0.4.0a0` (on a `< 0.4.0a0` worker) or `sleap-nn >= 0.4.0a2` +
 * `"predict_options_v3"` (when any v3 predict option is non-default), or the
 * worker can't use the chosen Runtime / Precision (no GPU, missing extras,
 * bf16 on a pre-Ampere GPU), or `null`.
 *
 * CenterNet/SSD box pipelines work on `sleap-nn >= 0.3.5` (guarded by
 * `bboxRemoteProblem` / `bboxRemoteInferenceProblem`), so they are NOT flagged
 * here as requiring `0.4.0a0`.
 */
export function remoteInferenceVersionWarning(
  config: InferenceConfig,
  workerInfo: WorkerInfo | undefined,
): string | null {
  if (!workerInfo) return null;
  const warnings: string[] = [];
  if (
    parseSleapNnVersion(workerInfo.sleapNnVersion) !== null &&
    isSleapNnVersionBelowFloor(workerInfo.sleapNnVersion)
  ) {
    const needs04: string[] = [];
    const refinement = normalizeIntegralRefinement(config.integralRefinement);
    if (refinement === "dark" || refinement === "local") {
      needs04.push(`${refinement.toUpperCase()} peak refinement`);
    }
    if (config.precision && config.precision !== "32") {
      needs04.push(`Precision (${config.precision})`);
    }
    if (config.slpVersion === "v3") {
      needs04.push("SLP 3.0 output");
    }
    if (needs04.length > 0) {
      warnings.push(
        `This worker runs sleap-nn ${workerInfo.sleapNnVersion}; ${needs04.join(", ")} require sleap-nn >= 0.4.0a0. Start the worker with ${SLEAP_CONNECT_PRERELEASE_SPEC}.`,
      );
    }
  }
  const v3Problem = remotePredictOptionsV3Problem(config, workerInfo);
  if (v3Problem) {
    warnings.push(v3Problem);
  }
  warnings.push(...remoteComputeOptionWarnings(config, workerInfo));
  return warnings.length > 0 ? warnings.join(" ") : null;
}

/**
 * Why a worker can't run one choice of an option, for a greyed-out select
 * item: `short` goes in the item's label (disabled items take no hover), and
 * `reason` is the full sentence for warnings and the item's title.
 */
export interface RemoteOptionBlock {
  short: string;
  reason: string;
}

/** Whether `worker.info` says the worker has no NVIDIA GPU (false while unknown). */
function workerHasNoCudaGpu(info: WorkerInfo | undefined): boolean {
  return !!info && info.gpuCount === 0;
}

/**
 * Whether the worker can use an Inference "Runtime" choice: ONNX needs
 * sleap-nn's export extra (onnx + onnxruntime), TensorRT also an NVIDIA GPU
 * and the tensorrt package (`worker.info.sleap_nn_extras`). `null` when it
 * can, or when the worker hasn't said.
 */
export function remoteRuntimeOptionBlock(
  runtime: InferenceConfig["runtime"],
  info: WorkerInfo | undefined,
): RemoteOptionBlock | null {
  if (!info || runtime === "auto") return null;
  if (runtime === "tensorrt" && workerHasNoCudaGpu(info)) {
    return { short: "no NVIDIA GPU on worker", reason: "TensorRT needs an NVIDIA GPU, and this worker has none." };
  }
  if (info.sleapNnExtras?.export === false) {
    const name = runtime === "onnx" ? "ONNX" : "TensorRT";
    return {
      short: "not installed on worker",
      reason: `${name} needs sleap-nn's export extra (onnx, onnxruntime), which isn't installed on this worker. Reinstall the worker with sleap-nn[export].`,
    };
  }
  if (runtime === "tensorrt" && info.sleapNnExtras?.tensorrt === false) {
    return {
      short: "not installed on worker",
      reason: "TensorRT isn't installed in this worker's sleap-nn environment. Install the tensorrt package there.",
    };
  }
  return null;
}

/** Below this compute capability (Ampere), a GPU emulates bf16 slowly. */
const MIN_BF16_COMPUTE_CAPABILITY = 8.0;

function isAutocastPrecision(precision: string | undefined): boolean {
  return !!precision && precision !== "32";
}

/**
 * Whether the worker can use an inference "Precision" choice: autocast (bf16,
 * fp16 and their encoder-only variants) runs on CUDA only, so a worker without
 * an NVIDIA GPU (a Mac or CPU box) would run fp32 anyway. `null` when it can
 * or when the worker hasn't said.
 */
export function remotePrecisionOptionBlock(
  precision: string | undefined,
  info: WorkerInfo | undefined,
): RemoteOptionBlock | null {
  if (!isAutocastPrecision(precision) || !workerHasNoCudaGpu(info)) return null;
  return {
    short: "no NVIDIA GPU on worker",
    reason: `Precision ${precision} has no effect on this worker: autocast runs on NVIDIA GPUs only, and it has none (it runs fp32).`,
  };
}

/**
 * A note (not a block) when bf16 would run emulated: the worker's GPU is
 * older than Ampere (compute capability < 8.0). `null` otherwise or unknown.
 */
export function remotePrecisionNote(precision: string | undefined, info: WorkerInfo | undefined): string | null {
  if (!precision?.startsWith("bf16") || !info?.gpuComputeCapability) return null;
  const cc = Number.parseFloat(info.gpuComputeCapability);
  if (!Number.isFinite(cc) || cc >= MIN_BF16_COMPUTE_CAPABILITY) return null;
  return `This worker's GPU (compute capability ${info.gpuComputeCapability}) emulates bf16 slowly; fp16 is faster there.`;
}

/**
 * Why a gated Hugging Face model won't download on the worker: it reports no
 * Hugging Face token (`worker.info.hf_logged_in: false`). `null` when it has
 * one or hasn't said.
 */
export function remoteGatedModelProblem(info: WorkerInfo | undefined): string | null {
  if (info?.hfLoggedIn !== false) return null;
  const name = info.workerName ? `The worker ${info.workerName}` : "The selected worker";
  return `${name} isn't logged in to Hugging Face, so it can't download this model: run \`hf auth login\` there (with an account that accepted the license) before training on it.`;
}

/** The runtime / precision problems of `config` on the worker, as sentences (empty when none). */
function remoteComputeOptionWarnings(config: InferenceConfig, info: WorkerInfo | undefined): string[] {
  const out: string[] = [];
  const runtime = remoteRuntimeOptionBlock(config.runtime, info);
  if (runtime) out.push(runtime.reason);
  const precision = remotePrecisionOptionBlock(config.precision, info);
  if (precision) out.push(precision.reason);
  const note = remotePrecisionNote(config.precision, info);
  if (note) out.push(note);
  return out;
}
