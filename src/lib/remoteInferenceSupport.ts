/**
 * Which Inference panel settings a Connect worker leaves out.
 *
 * The worker (talmolab/sleap-connect, `jobs/spec.py` + `jobs/builder.py` on
 * `main`) builds a `sleap-nn track` command from a fixed set of job fields and
 * drops any other field the app sends. It applies: the models, batch size,
 * peak threshold, the frame targets, skip user-labeled frames, the classic and
 * optical-flow trackers with their similarity / matching / window / robust /
 * max tracks / connect single breaks, and the color conversion. Everything
 * else in the panel runs with sleap-nn's default on a worker: e.g. a MOT
 * tracker (`tracker: "bytetrack"`) runs as the classic tracker, and its
 * options, identity linking and the classic candidate / OKS / appearance
 * options aren't applied.
 *
 * The app still sends every setting (named like sleap-nn's own CLI flags), so
 * a worker that learns them applies them. Such a worker advertises
 * {@link WORKER_ALL_TRACK_OPTIONS_FEATURE} in `worker.info.features`, and then
 * nothing is reported here.
 */
import type { InferenceConfig } from "@/stores/inferenceStore";
import { isBoxPipeline, normalizeIntegralRefinement } from "@/platform/inferenceArgs";
import { INFERENCE_DEFAULTS as D } from "@/lib/inferenceDefaults";
import { classicBlendsAppearance, isMotTracker, trackerLabel } from "@/lib/trackerOptions";

/** `worker.info.features` entry for a worker that applies every inference field the app sends. */
export const WORKER_ALL_TRACK_OPTIONS_FEATURE = "track_options_v2";

/** `worker.info.features` entry for a worker that supports `predict_options_v3` fields (sleap-nn >= 0.4.0a2). */
export const WORKER_PREDICT_OPTIONS_V3_FEATURE = "predict_options_v3";

/**
 * Names of the settings in `config` that differ from the default but that a
 * worker without {@link WORKER_ALL_TRACK_OPTIONS_FEATURE} won't apply. Empty
 * when there are none (or the worker applies everything).
 */
export function remoteIgnoredSettings(config: InferenceConfig, workerFeatures: readonly string[] = []): string[] {
  if (workerFeatures.includes(WORKER_ALL_TRACK_OPTIONS_FEATURE)) return [];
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
    if (isMotTracker(c.trackerMethod)) {
      out.push(`${trackerLabel(c.trackerMethod)} tracker and its settings (the worker runs the classic tracker)`);
    }
    if (c.linkTracklets) out.push("Identity linking");
    if (!isMotTracker(c.trackerMethod)) {
      if ((c.candidatesMethod ?? D.candidatesMethod) !== D.candidatesMethod) out.push("Candidates method");
      if (c.similarityMethod === "oks" && c.oksStddev != null) out.push("OKS stddev");
      if (classicBlendsAppearance(c)) out.push("Appearance weight");
    }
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
