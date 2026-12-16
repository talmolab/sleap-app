/**
 * Builds the protocol-v1 `track` job spec(s) for an `InferenceConfig` — shared
 * by standalone remote inference (inferenceStore) and remote post-training
 * inference (trainingStore). Pure: everything it needs from the live app
 * (current frame/video, per-video frame counts) is passed in.
 */
import type { TrackJobSpec } from "@/lib/sleapConnect";
import type { InferenceConfig } from "@/stores/inferenceStore";
import {
  hasNonDefaultBboxVisBeta,
  hasNonDefaultChiralityView,
  hasNonDefaultPoseNmsBoxIou,
  hasNonDefaultPoseNmsOksThreshold,
  hasNonDefaultProbposeThreshold,
  isBoxPipeline,
  normalizeIntegralRefinement,
} from "@/platform/inferenceArgs";
import {
  classicTrackingExtraFlags,
  configForBoxTracking,
  isMotTracker,
  motTrackingFlags,
  runTracks,
  type TrackerFlag,
} from "@/lib/trackerOptions";

export interface RemoteTrackSpecContext {
  /** Worker-side labels/data path. */
  dataPath: string;
  pathMappings: Record<string, string>;
  /** Frame count of each project video, in `labels.videos` order. */
  videoFrameCounts: number[];
  /** Current frame index (for the "frame" target). */
  currentFrameIdx: number;
  /** Frame count of the active video (for "random_video"). */
  activeVideoFrameCount: number;
  /** Injectable RNG for tests; defaults to Math.random. */
  random?: () => number;
  /**
   * Restrict track specs to these video indices — post-training inference
   * when the worker can't see every project video (trainingStore's remote
   * branch, PR3a). Omitted = unrestricted (every video, the pre-PR3
   * behavior). A target that implicitly covers every video server-side
   * (`all_videos`/`suggestions`/`user_labeled`/`predicted`, and `random`,
   * which already emits one spec per video) instead emits one spec PER
   * allowed video, each pinned via `video_index` — the worker has no
   * "every video except these" concept. A target that already names one
   * specific video (`frame`/`video`/`random_video`, or a frame-range
   * object) is dropped entirely (`[]`) if that video isn't allowed.
   */
  allowedVideoIndices?: number[];
}

// frame_filter: only for filter-based targets (worker-side filtering).
// Matches the PyQt GUI's _track_target_to_spec_fields mapper in dialog.py.
const FILTER_MAP: Record<string, string> = {
  suggestions: "suggested",
  user_labeled: "user",
  predicted: "predicted",
};

/** Sample `count` distinct sorted indices from [0, totalFrames). */
function sampleRandom(totalFrames: number, count: number, random: () => number): number[] {
  const n = Math.min(count, totalFrames);
  const indices = Array.from({ length: totalFrames }, (_, i) => i);
  // Fisher-Yates shuffle, take first n
  for (let i = indices.length - 1; i > 0 && i >= indices.length - n; i--) {
    const j = Math.floor(random() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  return indices.slice(indices.length - n).sort((a, b) => a - b);
}

/**
 * Job fields for tracker flags: each flag's name is its field's name (see
 * `TrackJobSpec`), except the MOT `--scoring_method`, which rides in
 * `similarity`. `skip`: flags already set by the caller.
 */
function trackerFlagFields(flags: readonly TrackerFlag[], skip: readonly string[] = []): Partial<TrackJobSpec> {
  return Object.fromEntries(flags.filter(([name]) => !skip.includes(name))) as Partial<TrackJobSpec>;
}

/** Model/tracking/filter fields common to every track spec of a run. */
function trackOptionFields(requested: InferenceConfig) {
  // A box detector's run tracks its boxes by IoU, without the pose-only clean-ups.
  const config = configForBoxTracking(requested);
  const refinement = normalizeIntegralRefinement(config.integralRefinement);
  const trackOn = runTracks({ ...config, trackOnly: false });
  // A MOT tracker (worker feature "track_options_v3") gets its own settings and
  // none of the classic tracker's: sleap-nn refuses those under a MOT tracker.
  // The same lists build the local argv, so both send the same settings.
  const motRun = trackOn && isMotTracker(config.trackerMethod);
  const classicRun = trackOn && !motRun;
  const motFlags = motRun ? motTrackingFlags(config) : [];
  const motScoring = motFlags.find(([name]) => name === "scoring_method")?.[1];
  return {
    model_paths: config.modelPaths,
    batch_size: config.batchSize,
    peak_threshold: config.peakThreshold,
    max_instances: config.maxInstances ?? undefined,
    integral_refinement: refinement,
    integral_patch_size:
      refinement !== "none" && refinement !== "dark" && refinement !== "local"
        ? config.integralPatchSize
        : undefined,
    precision: config.precision && config.precision !== "32" ? config.precision : undefined,
    upload_batches: config.uploadBatches || undefined,
    flip_test: config.flipTest || undefined,
    rescore: config.rescore || undefined,
    rescore_threshold: config.rescore && config.rescoreThreshold != null ? config.rescoreThreshold : undefined,
    // Box pipelines (#659): a smaller DETR input, and the trim-instances opt-out.
    max_height: isBoxPipeline(config.pipeline) && config.inferMaxHeight != null ? config.inferMaxHeight : undefined,
    max_width: isBoxPipeline(config.pipeline) && config.inferMaxWidth != null ? config.inferMaxWidth : undefined,
    trim_instances: isBoxPipeline(config.pipeline) && config.trimInstances === false ? false : undefined,
    bbox_nms_iou: isBoxPipeline(config.pipeline) && config.bboxNmsIou != null ? config.bboxNmsIou : undefined,
    ...(hasNonDefaultBboxVisBeta(config.bboxVisBeta)
      ? { bbox_vis_beta: config.bboxVisBeta }
      : {}),
    ...(hasNonDefaultProbposeThreshold(config.probposeThreshold)
      ? { probpose_threshold: config.probposeThreshold }
      : {}),
    ...(hasNonDefaultChiralityView(config.chiralityView)
      ? { chirality_view: config.chiralityView }
      : {}),
    ...(hasNonDefaultPoseNmsOksThreshold(config.poseNmsOksThreshold)
      ? { pose_nms_oks_threshold: config.poseNmsOksThreshold }
      : {}),
    ...(hasNonDefaultPoseNmsBoxIou(config.poseNmsBoxIou)
      ? { pose_nms_box_iou: config.poseNmsBoxIou }
      : {}),
    slp_version: config.slpVersion && config.slpVersion !== "auto" ? config.slpVersion : undefined,
    centroid_only: config.pipeline === "centroid" ? true : undefined,
    centroid_output:
      config.pipeline === "centroid" && config.centroidOutput === "centroid"
        ? ("centroid" as const)
        : undefined,
    ...(config.pipeline === "bottom-up" || config.pipeline === "bottom-up-id"
      ? {
          n_points: config.nPoints,
          max_edge_length_ratio: config.maxEdgeLengthRatio,
          dist_penalty_weight: config.distPenaltyWeight,
          min_line_scores: config.minLineScores,
        }
      : {}),
    device: config.device !== "auto" ? config.device : undefined,
    runtime: config.runtime && config.runtime !== "auto" ? config.runtime : undefined,
    exclude_user_labeled: config.excludeUserLabeled || undefined,
    robust: classicRun ? config.robust : undefined,
    ensure_channels: config.ensureChannels !== "auto" ? config.ensureChannels : undefined,
    tracker: trackOn ? config.trackerMethod : undefined,
    similarity: motRun ? (motScoring as string | undefined) : classicRun ? config.similarityMethod : undefined,
    match: classicRun ? config.matchingMethod : undefined,
    track_window: classicRun ? config.trackingWindowSize : undefined,
    max_tracks: trackOn && config.maxTracks != null ? config.maxTracks : undefined,
    connect_single_breaks: classicRun && config.connectSingleBreaks ? true : undefined,
    min_match_points: classicRun ? config.minMatchPoints : undefined,
    min_new_track_points: classicRun ? config.minNewTrackPoints : undefined,
    scoring_reduction: classicRun ? config.scoringReduction : undefined,
    tracking_target_instance_count:
      classicRun && config.trackingTargetInstanceCount != null
        ? config.trackingTargetInstanceCount
        : undefined,
    tracking_pre_cull_to_target:
      classicRun && config.trackingPreCullToTarget ? true : undefined,
    tracking_pre_cull_iou_threshold:
      classicRun && config.trackingPreCullToTarget
        ? config.trackingPreCullIouThreshold
        : undefined,
    tracking_clean_instance_count:
      classicRun && config.trackingCleanInstanceCount != null
        ? config.trackingCleanInstanceCount
        : undefined,
    tracking_clean_iou_threshold:
      classicRun && config.trackingCleanInstanceCount != null
        ? config.trackingCleanIouThreshold
        : undefined,
    of_img_scale: trackOn && config.trackerMethod === "flow" ? config.flowImgScale : undefined,
    of_window_size:
      trackOn && config.trackerMethod === "flow" ? config.flowWindowSize : undefined,
    of_max_levels:
      trackOn && config.trackerMethod === "flow" ? config.flowMaxLevels : undefined,
    use_kalman: trackOn && config.trackerMethod === "kalman" ? true : undefined,
    kf_track_features:
      trackOn && config.trackerMethod === "kalman" ? config.kfTrackFeatures : undefined,
    kf_init_frame_count:
      trackOn && config.trackerMethod === "kalman" ? config.kfInitFrameCount : undefined,
    kf_node_indices:
      trackOn && config.trackerMethod === "kalman" && config.kfNodeIndices.length > 0
        ? config.kfNodeIndices.join(",")
        : undefined,
    kf_reset_gap_size:
      trackOn && config.trackerMethod === "kalman" ? config.kfResetGapSize : undefined,
    ...(motRun ? trackerFlagFields(motFlags, ["tracker", "scoring_method", "max_tracks"]) : {}),
    ...(classicRun ? trackerFlagFields(classicTrackingExtraFlags(config)) : {}),
    filter_overlapping: config.filterOverlapping || undefined,
    filter_overlapping_method: config.filterOverlapping ? config.filterMethod : undefined,
    filter_overlapping_threshold: config.filterOverlapping ? config.filterThreshold : undefined,
    filter_min_visible_nodes: config.filterMinVisibleNodes ?? undefined,
    filter_min_visible_node_fraction: config.filterMinVisibleNodeFraction ?? undefined,
    filter_min_mean_node_score: config.filterMinMeanNodeScore ?? undefined,
    filter_min_instance_score: config.filterMinInstanceScore ?? undefined,
    filter_min_centroid_distance: config.filterMinCentroidDistance ?? undefined,
  };
}

/**
 * One spec for every target except "random" (random sample across all
 * videos), which a single track job can't express — that returns one spec
 * per non-empty video, each with its own sampled `frames` — and "all_videos",
 * which returns one spec per video pinned via `video_index`.
 */
export function buildRemoteTrackSpecs(
  config: InferenceConfig,
  ctx: RemoteTrackSpecContext,
): TrackJobSpec[] {
  const random = ctx.random ?? Math.random;
  const pathMappings = Object.keys(ctx.pathMappings).length > 0 ? ctx.pathMappings : undefined;
  const target = typeof config.frameRange === "string" ? config.frameRange : null;
  const currentVideoIdx = config.videoIndex !== "all" ? config.videoIndex : undefined;
  const isAllowed = (i: number) => !ctx.allowedVideoIndices || ctx.allowedVideoIndices.includes(i);

  if (target === "random") {
    const specs: TrackJobSpec[] = [];
    ctx.videoFrameCounts.forEach((nFrames, i) => {
      if (nFrames === 0 || !isAllowed(i)) return;
      specs.push({
        type: "track",
        data_path: ctx.dataPath,
        ...trackOptionFields(config),
        video_index: i,
        frames: sampleRandom(nFrames, config.sampleCount, random).join(","),
        path_mappings: pathMappings,
      });
    });
    return specs;
  }

  // frames + video_index: depends on target type. all_videos, suggestions,
  // user_labeled, predicted need neither.
  let frames: string | undefined;
  let videoIndex: number | undefined;
  if (typeof config.frameRange === "object") {
    frames = `${config.frameRange.start}-${config.frameRange.end}`;
    videoIndex = currentVideoIdx;
  } else if (target === "frame") {
    frames = String(ctx.currentFrameIdx);
    videoIndex = currentVideoIdx;
  } else if (target === "video") {
    videoIndex = currentVideoIdx;
  } else if (target === "random_video") {
    // Client-side random sampling: pick N frames from the current video.
    if (ctx.activeVideoFrameCount > 0) {
      frames = sampleRandom(ctx.activeVideoFrameCount, config.sampleCount, random).join(",");
    }
    videoIndex = currentVideoIdx;
  }

  const buildSpec = (vi: number | undefined): TrackJobSpec => ({
    type: "track",
    data_path: ctx.dataPath,
    ...trackOptionFields(config),
    frame_filter: target && target in FILTER_MAP ? FILTER_MAP[target] : undefined,
    video_index: vi,
    frames,
    path_mappings: pathMappings,
  });

  // A bare .slp data_path predicts only its already-labeled frames, so "All
  // videos" asks for each video by index, as the local runner does. Track-only
  // retracks the existing instances, which the bare .slp already covers.
  if (target === "all_videos" && !config.trackOnly && ctx.videoFrameCounts.length > 0) {
    return ctx.videoFrameCounts.flatMap((_n, i) => (isAllowed(i) ? [buildSpec(i)] : []));
  }

  // A target that already names one specific video: unchanged if it's
  // allowed, dropped entirely otherwise (never widened to other videos).
  if (videoIndex !== undefined) {
    return isAllowed(videoIndex) ? [buildSpec(videoIndex)] : [];
  }

  // An implicit "every video" target (all_videos/suggestions/user_labeled/
  // predicted): one spec covering every video server-side when
  // unrestricted, else one spec per allowed video (see the doc comment on
  // `allowedVideoIndices` — there's no "all except these" to ask the worker
  // for instead).
  return ctx.allowedVideoIndices ? ctx.allowedVideoIndices.map(buildSpec) : [buildSpec(undefined)];
}
