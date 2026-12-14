/**
 * Which Inference panel settings a Connect worker leaves out.
 *
 * The worker (talmolab/sleap-connect, `jobs/spec.py` + `jobs/builder.py` on
 * `main`) builds a `sleap-nn track` command from a fixed set of job fields and
 * drops any other field the app sends. It applies: the models, batch size,
 * peak threshold, the frame targets, skip user-labeled frames, the classic and
 * optical-flow trackers with their similarity / matching / window / robust /
 * max tracks / connect single breaks, and the color conversion. Everything
 * else in the panel runs with sleap-nn's default on a worker.
 *
 * The app still sends every setting (named like sleap-nn's own CLI flags), so
 * a worker that learns them applies them. Such a worker advertises
 * {@link WORKER_ALL_TRACK_OPTIONS_FEATURE} in `worker.info.features`, and then
 * only the newer tracker options below can be reported.
 *
 * The box inference options (rescore keypoint threshold, detector input size,
 * trim off) need {@link WORKER_PREDICT_OPTIONS_V4_FEATURE}, also on a
 * `track_options_v2` worker.
 *
 * The MOT trackers, their options, identity linking and the classic tracker's
 * candidates / OKS stddev / appearance blend came later: only a worker that
 * advertises {@link WORKER_TRACK_OPTIONS_V3_FEATURE} applies them. Any other
 * worker, `track_options_v2` included, treats a MOT tracker name
 * (`tracker: "bytetrack"`) as the classic tracker and drops the rest.
 */
import type { InferenceConfig } from "@/stores/inferenceStore";
import { isBoxPipeline, normalizeIntegralRefinement } from "@/platform/inferenceArgs";
import { INFERENCE_DEFAULTS as D } from "@/lib/inferenceDefaults";
import { classicBlendsAppearance, isMotTracker, trackerLabel } from "@/lib/trackerOptions";

/** `worker.info.features` entry for a worker that applies every inference field the app sends. */
export const WORKER_ALL_TRACK_OPTIONS_FEATURE = "track_options_v2";

/**
 * `worker.info.features` entry for a worker that applies the MOT trackers
 * (`tracker` = a MOT name), their options, identity linking and the classic
 * tracker's candidates / OKS stddev / appearance blend (job fields named like
 * sleap-nn's flags; see `remoteTrackSpec.ts`).
 */
export const WORKER_TRACK_OPTIONS_V3_FEATURE = "track_options_v3";

/** `worker.info.features` entry for a worker that supports `predict_options_v3` fields (sleap-nn >= 0.4.0a2). */
export const WORKER_PREDICT_OPTIONS_V3_FEATURE = "predict_options_v3";

/**
 * `worker.info.features` entry for a worker that applies the box inference
 * options `rescore_threshold`, `max_height` / `max_width` and
 * `trim_instances: false`. Workers before it drop them, `track_options_v2`
 * ones included.
 */
export const WORKER_PREDICT_OPTIONS_V4_FEATURE = "predict_options_v4";

/** The box inference settings in `c` a worker without {@link WORKER_PREDICT_OPTIONS_V4_FEATURE} drops. */
function ignoredBoxInferenceOptions(c: InferenceConfig, workerFeatures: readonly string[]): string[] {
  if (workerFeatures.includes(WORKER_PREDICT_OPTIONS_V4_FEATURE)) return [];
  const out: string[] = [];
  if (c.rescore && c.rescoreThreshold != null) out.push("Rescore keypoint threshold");
  if (isBoxPipeline(c.pipeline) && (c.inferMaxHeight != null || c.inferMaxWidth != null)) out.push("Detector input size");
  if (isBoxPipeline(c.pipeline) && c.trimInstances === false) out.push("Trim unused instance slots: off");
  return out;
}

/**
 * The newer tracker settings in `config` that a worker without
 * {@link WORKER_TRACK_OPTIONS_V3_FEATURE} won't apply (it runs the classic
 * tracker without them). Empty when there are none or the worker applies them.
 */
function ignoredTrackerOptions(c: InferenceConfig, workerFeatures: readonly string[]): string[] {
  if (!c.tracking || workerFeatures.includes(WORKER_TRACK_OPTIONS_V3_FEATURE)) return [];
  const out: string[] = [];
  if (isMotTracker(c.trackerMethod)) {
    out.push(`${trackerLabel(c.trackerMethod)} tracker and its settings (the worker runs the classic tracker)`);
  }
  if (c.linkTracklets) out.push("Identity linking");
  if (!isMotTracker(c.trackerMethod)) {
    if ((c.candidatesMethod ?? D.candidatesMethod) !== D.candidatesMethod) out.push("Candidates method");
    if (c.similarityMethod === "oks" && c.oksStddev != null) out.push("OKS stddev");
    if (classicBlendsAppearance(c)) out.push("Appearance weight");
  }
  return out;
}

/**
 * Names of the settings in `config` that differ from the default but that the
 * worker won't apply: the older ones unless it advertises
 * {@link WORKER_ALL_TRACK_OPTIONS_FEATURE}, the newer tracker options unless it
 * advertises {@link WORKER_TRACK_OPTIONS_V3_FEATURE}. Empty when there are none.
 */
export function remoteIgnoredSettings(config: InferenceConfig, workerFeatures: readonly string[] = []): string[] {
  const trackerOptions = ignoredTrackerOptions(config, workerFeatures);
  const boxOptions = ignoredBoxInferenceOptions(config, workerFeatures);
  if (workerFeatures.includes(WORKER_ALL_TRACK_OPTIONS_FEATURE)) return [...boxOptions, ...trackerOptions];
  const out: string[] = [];
  const c = config;
  if (c.maxInstances != null) out.push("Max instances");
  const refinement = normalizeIntegralRefinement(c.integralRefinement);
  const defaultRefinement = normalizeIntegralRefinement(D.integralRefinement);
  if (
    refinement !== defaultRefinement ||
    (refinement !== "none" && c.integralPatchSize !== D.integralPatchSize)
  ) {
    out.push("Integral refinement");
  }
  if (c.precision && c.precision !== D.precision) out.push("Precision");
  if (c.uploadBatches) out.push("Upload batches to GPU");
  if (c.flipTest) out.push("Flip test");
  if (c.rescore) out.push("Rescore");
  if (isBoxPipeline(c.pipeline) && c.bboxNmsIou != null) out.push("Box overlap (NMS IoU)");
  out.push(...boxOptions);
  if (c.slpVersion && c.slpVersion !== D.slpVersion) out.push("Output SLP format");
  if (
    (c.pipeline === "bottom-up" || c.pipeline === "bottom-up-id") &&
    (c.nPoints !== D.nPoints ||
      c.maxEdgeLengthRatio !== D.maxEdgeLengthRatio ||
      c.distPenaltyWeight !== D.distPenaltyWeight ||
      c.minLineScores !== D.minLineScores)
  ) {
    out.push("Bottom-up grouping");
  }
  if (c.device !== D.device) out.push("Device");
  if (c.runtime !== D.runtime) out.push("Runtime");
  if (c.tracking) {
    if (c.trackerMethod === "kalman") out.push("Kalman tracker (the worker runs the classic tracker)");
    out.push(...trackerOptions);
  }
  // A MOT run sends none of the classic tracker's fields (see remoteTrackSpec.ts).
  if (c.tracking && !isMotTracker(c.trackerMethod)) {
    if (
      c.trackerMethod === "flow" &&
      (c.flowImgScale !== D.flowImgScale || c.flowWindowSize !== D.flowWindowSize || c.flowMaxLevels !== D.flowMaxLevels)
    ) {
      out.push("Optical flow settings");
    }
    if (c.similarityMethod === "iou") out.push("IoU similarity (the worker compares keypoints, not boxes)");
    if (
      c.minMatchPoints !== D.minMatchPoints ||
      c.minNewTrackPoints !== D.minNewTrackPoints ||
      c.scoringReduction !== D.scoringReduction
    ) {
      out.push("Track matching settings");
    }
    if (c.trackingTargetInstanceCount != null || c.trackingPreCullToTarget || c.trackingCleanInstanceCount != null) {
      out.push("Target instance count / cull / clean");
    }
  }
  if (c.filterOverlapping) out.push("Filter overlapping instances");
  if (
    c.filterMinVisibleNodes != null ||
    c.filterMinVisibleNodeFraction != null ||
    c.filterMinMeanNodeScore != null ||
    c.filterMinInstanceScore != null ||
    c.filterMinCentroidDistance != null
  ) {
    out.push("Instance filters");
  }
  return out;
}
