/**
 * Version & capability guards for remote `sleap-connect` workers (SLP 3.0 / sleap-nn 0.4).
 *
 * Pure helpers shared by `trainingStore`, `TrainingPanel`, `InferencePanel`, and
 * `NewJobWizard` so incompatibilities (e.g. submitting SLP 3.0 files, `bbox_detr`,
 * pretrained backbones, or DARK refinement to a `0.3.x` worker) surface cleanly
 * before upload/submission.
 */
import type { WorkerInfo } from "@/lib/protocolV1/client";
import type { InferenceConfig } from "@/stores/inferenceStore";
import { WORKER_ALL_TRACK_OPTIONS_FEATURE } from "@/lib/remoteInferenceSupport";
import {
  isSleapNnVersionBelowFloor,
  parseSleapNnVersion,
  sleapNnSupportsSlp3,
} from "@/lib/sleapNnVersion";
import { normalizeIntegralRefinement } from "@/platform/inferenceArgs";

/** Whether a remote worker supports box-detector training & predict (`track_options_v2` + `sleap-nn >= 0.4.0a0`). */
export function remoteWorkerSupportsBbox(info: WorkerInfo | undefined): boolean {
  if (!info) return false;
  return (
    info.features.includes(WORKER_ALL_TRACK_OPTIONS_FEATURE) &&
    sleapNnSupportsSlp3(info.sleapNnVersion)
  );
}

/** Whether a training config YAML / hyperparams entry requires the `backbones` extra (timm/transformers) or sleap-nn 0.4. */
function configRequirements(cf: {
  hyperparams?: { backbone?: string };
  rawYaml?: string;
}): { needs04: boolean; needsBackbones: boolean; label: string | null } {
  const backbone = cf.hyperparams?.backbone;
  const yaml = cf.rawYaml ?? "";
  const isBboxDetr = /bbox_detr\s*:/i.test(yaml);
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
 * version metadata isn't available yet for non-bbox jobs).
 */
export function remoteTrainingVersionProblem(opts: {
  modelType: string;
  configs: ReadonlyArray<{
    reuse?: unknown;
    hyperparams?: { backbone?: string };
    rawYaml?: string;
  }>;
  workerInfo: WorkerInfo | undefined;
  labelsSource?: "window" | "worker-file";
  isSlp3Labels?: boolean;
  bboxUnsupportedMessage: string;
}): string | null {
  const isBbox = opts.modelType === "bbox" || opts.modelType === "top_down_bbox";
  if (isBbox && !remoteWorkerSupportsBbox(opts.workerInfo)) {
    return opts.bboxUnsupportedMessage;
  }

  const info = opts.workerInfo;
  if (!info) return null;

  const knownVersion = parseSleapNnVersion(info.sleapNnVersion) !== null;
  const below04 = knownVersion && isSleapNnVersionBelowFloor(info.sleapNnVersion);

  for (const cf of opts.configs) {
    if (cf.reuse) continue;
    const req = configRequirements(cf);
    if (req.needs04 && below04) {
      return `${req.label} requires sleap-nn >= 0.4.0a0 (worker has ${info.sleapNnVersion}). Start the worker using the Pre-release (0.4) command.`;
    }
    if (req.needsBackbones && info.sleapNnExtras?.backbones === false) {
      return `${req.label} requires the pretrained backbones extra (timm/transformers), which isn't installed on this worker. Start it with sleap-connect[nn]>=0.1.0a0.`;
    }
  }

  if (opts.labelsSource === "worker-file" && opts.isSlp3Labels && below04) {
    return `SLP 3.0 labels files require a worker with sleap-nn >= 0.4.0a0 (worker has ${info.sleapNnVersion}). Start the worker using the Pre-release (0.4) command.`;
  }

  return null;
}

/**
 * Returns a warning string if the selected remote inference options require
 * `sleap-nn >= 0.4.0a0` while the worker is known to run `< 0.4.0a0`, or `null`.
 */
export function remoteInferenceVersionWarning(
  config: InferenceConfig,
  workerInfo: WorkerInfo | undefined,
): string | null {
  if (!workerInfo) return null;
  if (
    parseSleapNnVersion(workerInfo.sleapNnVersion) === null ||
    !isSleapNnVersionBelowFloor(workerInfo.sleapNnVersion)
  ) {
    return null;
  }
  const needs04: string[] = [];
  if (config.pipeline === "bbox" || config.pipeline === "top-down-bbox") {
    needs04.push("Box detector pipeline");
  }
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
  if (needs04.length === 0) return null;
  return `This worker runs sleap-nn ${workerInfo.sleapNnVersion}; ${needs04.join(", ")} require sleap-nn >= 0.4.0a0 (Pre-release channel).`;
}
