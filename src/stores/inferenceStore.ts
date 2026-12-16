import { create } from "zustand";
import { persist } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows } from "@/lib/settings/crossWindowStorage";
import { loadSlp, readSlpStreaming } from "@/lib/slpRead";
import type { JobResult } from "@/lib/sleapConnect";
import type { ProcessEvent } from "@/platform/backend";
import { cancelCommand, runInference } from "@/platform/backend";
import { getPlatform } from "@/platform";
import { commandContext } from "@/commands";
import { MergePredictions, MergeTracks, type ExistingPredictionsMode } from "@/commands/editCommands";
import { useAppStore } from "@/stores/appStore";
import { hasMultipleSkeletons } from "@/lib/multiSkeleton";
import {
  resolveSkeletonInferenceSettings,
  type SkeletonInferenceSettings,
  type SkeletonRunSpec,
} from "@/lib/multiSkeletonInference";
import type { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { configForNodeCount, type CandidatesMethod, type MotSimilarity, type TrackerMethod } from "@/lib/trackerOptions";
import { toast } from "@/lib/notify";
import { isTauri } from "@/platform/index";
import { appendLogLine, lastErrorLine, subprocessFailureMessage } from "@/lib/processLog";
import { buildRemoteTrackSpecs } from "@/lib/remoteTrackSpec";
import { mergeModeForRun } from "@/lib/predictionMergeMode";
import { videoTargetOf, type PredictionVideoTarget } from "@/lib/predictionVideoMatch";

export interface InferenceProgress {
  nProcessed: number;
  nTotal: number;
  rate: number;
  eta: number;
}

export type PipelineType =
  | "top-down"
  | "bottom-up"
  | "single-animal"
  | "top-down-id"
  | "bottom-up-id"
  /** A box detector alone: predicted boxes, no poses (sleap-nn >= 0.3.5). */
  | "bbox"
  /** Box detector + centered-instance model: poses, cropped to each predicted box. */
  | "top-down-bbox"
  /** Box detector + multi-class top-down model: poses and identities, cropped to each predicted box. */
  | "top-down-bbox-id"
  /**
   * One box-crop pose model on boxes given to it (sleap-nn 0.4 `predict
   * --boxes`, #659): no detector runs. See `InferenceConfig.givenBoxes`.
   */
  | "pose-from-boxes"
  /**
   * A centroid model alone (sleap-nn >= 0.3.5): one point per animal. On a
   * 1-node skeleton that point is the whole pose (a predicted instance); on a
   * larger skeleton it's a `PredictedCentroid` (see `centroidOutput`).
   */
  | "centroid";

import {
  mergeOptionsFor,
  normalizeIntegralRefinement,
  perVideoProjectTarget,
  type ChiralityView,
  type MergeOptions,
  type InferencePrecision,
  type InferenceSlpVersion,
  type IntegralRefinementMethod,
} from "@/platform/inferenceArgs";
export {
  normalizeIntegralRefinement,
  type ChiralityView,
  type InferencePrecision,
  type InferenceSlpVersion,
  type IntegralRefinementMethod,
};

export interface InferenceConfig {
  // Pipeline
  pipeline: PipelineType;
  modelPaths: string[];
  /**
   * Track-only mode: skip pose estimation entirely and just (re)track the
   * instances already present in the input .slp (user-labeled or predicted).
   * When true, modelPaths is ignored/empty — sleap-nn's `predict` CLI detects
   * "--tracking with no --model_paths" and takes its dedicated retrack-only
   * path (no model forward pass), so no other argv changes are needed. The
   * merge-back also differs: track-only never adds/removes instances, so it
   * goes through MergeTracks (sleap-io.js's "update_tracks" strategy: spatial
   * match + copy .track/.trackingScore only) instead of MergePredictions.
   */
  trackOnly: boolean;

  // Data
  videoIndex: number | "all";
  frameRange: "all_videos" | "video" | "suggestions" | "user_labeled" | "predicted" | "random_video" | "random" | "frame" | { start: number; end: number };
  sampleCount: number;
  excludeUserLabeled: boolean;
  /** How new predictions combine with existing ones (see ExistingPredictionsMode). */
  existingPredictions: ExistingPredictionsMode;

  // Inference
  batchSize: number;
  device: "auto" | "cuda" | "cpu" | "mps";
  /**
   * Inference runtime for an exported model directory (one containing
   * model.onnx / model.trt). "auto" lets sleap-nn choose (and is ignored for
   * plain checkpoints); "onnx"/"tensorrt" force that runtime.
   */
  runtime: "auto" | "onnx" | "tensorrt";
  maxInstances: number | null;
  peakThreshold: number;

  // Peak refinement & bottom-up advanced
  integralRefinement: IntegralRefinementMethod | boolean;
  integralPatchSize: number;
  /** Forward-pass autocast precision (sleap-nn >= 0.4.0a0, CUDA checkpoints). */
  precision?: InferencePrecision;
  /** Upload batches to GPU before resizing/cropping (`--upload_batches`, CUDA). */
  uploadBatches?: boolean;
  /** Horizontal flip test-time augmentation (`--flip_test`, centered-instance). */
  flipTest?: boolean;
  /** COCO/mmpose instance rescoring (`--rescore`). */
  rescore?: boolean;
  /** Class-wise IoU NMS threshold for box detectors (`--bbox_nms_iou`). */
  bboxNmsIou?: number | null;
  /** Visibility rescoring exponent for keypoint DETR detectors (`--bbox_vis_beta`, sleap-nn >= 0.4.0a2). */
  bboxVisBeta?: number | null;
  /** Minimum ProbPose in-crop probability to retain keypoints (`--probpose_threshold`, sleap-nn >= 0.4.0a2). */
  probposeThreshold?: number | null;
  /** Handedness prior for view-factored chirality models (`--chirality_view`, sleap-nn >= 0.4.0a2). */
  chiralityView?: ChiralityView;
  /** Stage-2 Pose-OKS duplicate NMS threshold in [0, 1] (`--pose_nms_oks_threshold`, sleap-nn >= 0.4.0a2). */
  poseNmsOksThreshold?: number | null;
  /** Box-IoU threshold in [0, 1] for unconditional duplicate suppression when Pose-NMS is enabled (`--pose_nms_box_iou`, sleap-nn >= 0.4.0a2). */
  poseNmsBoxIou?: number | null;
  /** Output .slp file layout (`--slp_version`, sleap-nn >= 0.4.0a0). */
  slpVersion?: InferenceSlpVersion;
  /**
   * "Poses on Boxes" (`pose-from-boxes`): which boxes seed the pose model.
   * "predicted": the project's predicted boxes; "drawn": the boxes drawn in
   * the project; "gt": a box around each labeled pose (`--boxes gt`).
   */
  givenBoxes?: "predicted" | "drawn" | "gt";
  /** The `.slp` holding the seed boxes, resolved when the run starts (not for "gt"). */
  givenBoxesPath?: string | null;
  /** `--box_score_threshold`: given boxes scoring below this are dropped. */
  boxScoreThreshold?: number;
  /** `--rescore_threshold`: with `--rescore`, keypoints scoring below this don't count (sleap-nn: 0.2). */
  rescoreThreshold?: number | null;
  /** Box pipelines: `--max_height` / `--max_width`, a smaller input for a DETR detector at inference. */
  inferMaxHeight?: number | null;
  inferMaxWidth?: number | null;
  /** Box pipelines: false sends `--no-trim_instances` (sleap-nn >= 0.4.0a3 trims unused instance slots by default). */
  trimInstances?: boolean;
  nPoints: number;
  maxEdgeLengthRatio: number;
  distPenaltyWeight: number;
  minLineScores: number;

  // Tracking
  tracking: boolean;
  /**
   * "simple" / "flow" / "kalman": the classic tracker. Any other value is a
   * modern MOT tracker (`--tracker`, sleap-nn >= 0.3.5); see lib/trackerOptions.ts.
   */
  trackerMethod: TrackerMethod;
  similarityMethod: "oks" | "iou" | "centroids" | "euclidean_dist";
  matchingMethod: "hungarian" | "greedy";
  trackingWindowSize: number;
  maxTracks: number | null;
  connectSingleBreaks: boolean;
  robust: number;
  minMatchPoints: number;
  minNewTrackPoints: number;
  scoringReduction: "mean" | "max" | "robust_quantile";
  trackingTargetInstanceCount: number | null;
  trackingPreCullToTarget: boolean;
  trackingPreCullIouThreshold: number;
  trackingCleanInstanceCount: number | null;
  trackingCleanIouThreshold: number;

  // MOT trackers (trackerMethod is a MOT tracker). Null = the tracker's preset.
  /** Geometric similarity (`--scoring_method`); "auto" = the tracker's preset. */
  motSimilarity: MotSimilarity;
  trackBuffer: number | null;
  minHits: number | null;
  trackHighThreshold: number | null;
  trackLowThreshold: number | null;
  newTrackThreshold: number | null;
  minMatchSimilarity: number | null;
  /**
   * OKS keypoint spread for a MOT tracker (`--oks_stddev`, MOT OKS similarity
   * only); null = sleap-nn's MOT default (0.1). Kept apart from the classic
   * tracker's `oksStddev`, whose default (0.025) is 4x smaller, so a value
   * tuned for one family never carries over to the other.
   */
  motOksStddev: number | null;
  /** Appearance trackers: a minimum cosine, "auto" (calibrated per video), or null (preset). */
  appearanceThreshold: number | "auto" | null;
  /** Identity linking at the end of each video (`--link_tracklets`), either tracker family. */
  linkTracklets: boolean;

  // Classic tracker additions
  /** Candidate maker (`--candidates_method`); "auto" = sleap-nn's choice. */
  candidatesMethod: CandidatesMethod;
  /** OKS keypoint spread for the classic tracker (`--oks_stddev`, OKS similarity only); null = sleap-nn's default (0.025). */
  oksStddev: number | null;
  /** Appearance blend weight (`--appearance_weight`, Simple tracker only); 0 = geometry only. */
  appearanceWeight: number;
  /** Distance scale in px for the appearance blend on a distance score (`--euclidean_scale`). */
  euclideanScale: number | null;

  // Optical flow
  flowImgScale: number;
  flowWindowSize: number;
  flowMaxLevels: number;

  // Kalman filter tracker
  kfTrackFeatures: "centroid" | "keypoints";
  kfInitFrameCount: number;
  kfNodeIndices: number[];
  kfResetGapSize: number;

  // Preprocessing
  ensureChannels: "auto" | "rgb" | "grayscale";

  // Post-processing
  filterOverlapping: boolean;
  filterMethod: "iou" | "oks";
  filterThreshold: number;
  filterMinVisibleNodes: number | null;
  filterMinVisibleNodeFraction: number | null;
  filterMinMeanNodeScore: number | null;
  filterMinInstanceScore: number | null;
  filterMinCentroidDistance: number | null;
  /**
   * Centroid Only runs: how sleap-nn packages the points (`--centroid-output`).
   * "instance" (sleap-nn's default) keeps a 1-node skeleton's own instances;
   * "centroid" writes `PredictedCentroid`s, for a model trained on a larger
   * skeleton, whose instances sleap-nn would otherwise put on a separate
   * 1-node "centroid" skeleton. See {@link centroidOutputFor}.
   */
  centroidOutput?: "instance" | "centroid";

  /**
   * Projects with several skeletons (#99): one run per skeleton, each with
   * the models whose node names match that skeleton (built by the Inference
   * panel from `planMultiSkeletonInference`). Required on such a project and
   * ignored otherwise; `modelPaths`/`pipeline` above are then unused.
   */
  skeletonRuns?: SkeletonRunSpec[];
}

/**
 * `--centroid-output` for a Centroid Only run on a skeleton with `nodeCount`
 * nodes: on one node the point is the pose ("instance"); on more, a centroid.
 */
export function centroidOutputFor(nodeCount: number): "instance" | "centroid" {
  return nodeCount > 1 ? "centroid" : "instance";
}

export interface RemoteInferenceOptions {
  remote: true;
  dataPath: string;
  workerId: string;
}

export type InferenceStatus =
  | "idle"
  | "running"
  | "completed"
  | "error"
  | "cancelled";

interface InferenceState {
  status: InferenceStatus;
  error: string | null;
  progress: InferenceProgress | null;
  log: string[];
  /** Recent stderr lines, used to surface the real cause in the error banner. */
  stderrTail: string[];
  minimized: boolean;
  outputPath: string | null;
  startedAt: number | null;
  /** Whether the current/last inference run targeted a remote Connect worker. */
  _isRemote: boolean;
  /**
   * A completed remote job's result(s), fetched but deliberately NOT yet
   * merged — the app only ever learns of remote completion while it's
   * live and connected (there's no reattach-time discovery of a job that
   * finished while disconnected, a known, accepted gap — item 2.4), so
   * merging automatically at that moment used to be safe-looking but
   * wasn't: closing the app between "job finished" and "merge ran" simply
   * dropped the merge with no trace, since nothing was persisted. Requiring
   * an explicit click (mirrors the local job's own "Load Results" button)
   * means a merge either happens because the user asked for it, or is
   * visibly still pending — never silently skipped.
   */
  pendingRemoteMerge: PendingRemoteMerge | null;

  handleProcessEvent: (event: ProcessEvent) => void;
  setMinimized: (minimized: boolean) => void;
  reset: () => void;
  cancelInference: () => Promise<void>;
  startInference: (config: InferenceConfig, remoteOpts?: RemoteInferenceOptions) => Promise<void>;
  loadAndMergeResults: (
    mode?: ExistingPredictionsMode,
    trackOnly?: boolean,
    videoTarget?: PredictionVideoTarget,
    opts?: MergeOptions,
  ) => Promise<void>;
  /** Explicit trigger for `pendingRemoteMerge` — see its own doc comment. */
  mergePendingRemoteResults: () => Promise<void>;
}

export interface PendingRemoteMerge {
  results: JobResult[];
  mode: ExistingPredictionsMode;
  trackOnly: boolean;
  /** The video each result was predicted on, in `results` order. */
  videoTargets?: PredictionVideoTarget[];
  /**
   * Several skeletons (#99): the project skeleton each result (same order as
   * `results`) was run for, by name + index in `labels.skeletons`, so Fetch &
   * Load merges it under that skeleton only. Absent for single-skeleton runs.
   */
  skeletons?: PendingMergeSkeleton[];
}

/** A skeleton a pending remote result belongs to (see `PendingRemoteMerge`). */
export interface PendingMergeSkeleton {
  name: string;
  index: number;
}

const NOTHING_TO_PREDICT =
  "Every frame of the target is already user-labeled, and Exclude user-labeled frames is on.";

const initialState = {
  status: "idle" as InferenceStatus,
  error: null as string | null,
  progress: null as InferenceProgress | null,
  log: [] as string[],
  stderrTail: [] as string[],
  minimized: false,
  outputPath: null as string | null,
  startedAt: null as number | null,
  _isRemote: false,
  pendingRemoteMerge: null as PendingRemoteMerge | null,
};

/** Shared merge dispatch — a `Labels` already loaded by whichever path
 * (bytes in memory, or read directly off a remote range-read source) gets
 * merged into the current project identically either way. */
async function mergePredictionsIntoProject(
  predictions: Awaited<ReturnType<typeof loadSlp>>,
  mode: ExistingPredictionsMode,
  trackOnly: boolean,
  videoTarget?: PredictionVideoTarget,
  skeleton?: Skeleton,
  opts: MergeOptions = {},
): Promise<void> {
  console.log(
    "[inference] Loaded predictions: %d videos, %d labeled frames, %d tracks",
    predictions.videos?.length ?? 0,
    predictions.labeledFrames?.length ?? 0,
    predictions.tracks?.length ?? 0,
  );
  // A View only project asks to allow editing first; on a decline this throws
  // PredictionsNotMerged, and callers keep the predictions pending.
  const { ensurePredictionsMergeable } = await import("@/lib/slpAccess");
  await ensurePredictionsMergeable();
  if (trackOnly) {
    await commandContext.execute(MergeTracks, { retracked: predictions, videoTarget });
  } else {
    await commandContext.execute(MergePredictions, { predictions, mode, videoTarget, skeleton, skipUserLabeled: opts.skipUserLabeled === true });
  }
}

export { mergeOptionsFor, perVideoProjectTarget, type MergeOptions } from "@/platform/inferenceArgs";

/**
 * Load a predictions .slp's bytes into a Labels object and merge it into
 * the current project — shared by the local (read from disk) and remote
 * WebSocket (fetched over HTTP as a result blob) paths. `filenameHint` only
 * needs to look like a real filename; sleap-io.js uses it as a parsing
 * hint, not to actually read anything from disk. A remote connection over
 * iroh does NOT go through this function — see `fetchAndMergeRemoteResult`.
 */
export async function loadAndMergePredictionBytes(
  bytes: Uint8Array,
  filenameHint: string,
  mode: ExistingPredictionsMode,
  trackOnly: boolean,
  videoTarget?: PredictionVideoTarget,
  /** Multi-skeleton run: the project skeleton these predictions belong to. */
  skeleton?: Skeleton,
  opts: MergeOptions = {},
): Promise<void> {
  const predictions = await loadSlp(bytes, {
    openVideos: false,
    h5: { filenameHint },
    // A job's own output, read once to merge into the project; the file
    // itself is not written again. An SLP format 3.0 file opens for editing
    // without asking: the predictions become part of the project, and the
    // project's saves write the 2.x layout, which drops any metadata or
    // not-labeled marks they carry, as for the project's own records.
    format3: "edit",
  });
  await mergePredictionsIntoProject(predictions, mode, trackOnly, videoTarget, skeleton, opts);
}

/**
 * Loads a remote job's predictions .slp into a `Labels` WITHOUT merging it
 * into anything — extracted from `fetchAndMergeRemoteResult` (PR5a) so the
 * launcher's Fetch & Load compatibility check (`mergeCompat.ts`'s
 * `checkMergeCompat`, PR5b's `MergePredictionsDialog`) can inspect the
 * predictions before deciding how, or whether, to merge them. Returns
 * `null` if the job carries no fetchable predictions blob — a worker not
 * yet running the blob HTTP server is a known interim gap, not an error.
 *
 * Two transports, two loading strategies — deliberately not unified into
 * one, because they have genuinely different memory characteristics (item
 * 2.4): a WebSocket connection has no range-read source yet (tracked
 * separately, task "HTTP blob fetch: switch to RangeSource"), so it still
 * downloads the whole blob into memory via `fetchResultBlob`/`loadSlp`. An
 * iroh connection reads only the byte ranges sleap-io.js's SLP/HDF5 parser
 * actually needs, straight off a dedicated blob stream on the existing
 * connection, via `readSlpStreaming`/`RangeSource` — never buffering the
 * whole file anywhere.
 */
export async function loadRemotePredictions(
  result: JobResult,
  opts?: { allowRelayedOverride?: boolean; workerId?: string },
): Promise<Awaited<ReturnType<typeof loadSlp>> | null> {
  const ref = result.resultBlobs?.predictions;
  if (!ref) return null;
  const { useConnectStore } = await import("@/stores/connectStore");
  const connectState = useConnectStore.getState();
  const { activeTransport, _client, selectedWorkerId, connections, connectionPaths } = connectState;
  const workerId = opts?.workerId ?? selectedWorkerId;
  const route = (workerId ? connections?.[workerId]?.route : undefined) ?? activeTransport;

  if (route === "iroh") {
    const { evaluateRelayTransferGuard, RelayedTransferBlockedError } = await import(
      "@/lib/protocolV1/relayGuard"
    );
    const pathInfo = workerId ? connectionPaths?.[workerId] : undefined;
    const guard = evaluateRelayTransferGuard({ route, pathInfo, bytes: ref.size });
    if (
      guard.kind === "block-hard" ||
      (guard.kind === "warn-overridable" && !opts?.allowRelayedOverride)
    ) {
      throw new RelayedTransferBlockedError(guard);
    }

    const connId = _client?.authenticated ? _client.irohConnectionId : null;
    if (connId === null || connId === undefined) throw new Error("Not connected to a worker");
    const { createTauriIrohBlobRangeSource } = await import("@/lib/protocolV1/tauriIrohBlob");
    const { source, dispose } = createTauriIrohBlobRangeSource(
      connId,
      ref.sha256,
      ref.size,
      undefined,
      { chunkHashesSha256: ref.chunk_hashes_sha256 },
    );
    try {
      return await readSlpStreaming(source, {
        openVideos: false,
        lazy: false,
        filenameHint: `${result.jobId}.predictions.slp`,
        // A job's output (see loadAndMergePredictionBytes): no question.
        format3: "edit",
      });
    } finally {
      await dispose();
    }
  }

  const bytes = await useConnectStore.getState().fetchResultBlob(ref);
  return loadSlp(bytes, {
    openVideos: false,
    h5: { filenameHint: `${result.jobId}.predictions.slp` },
    // A job's output (see loadAndMergePredictionBytes): no question.
    format3: "edit",
  });
}

/**
 * If a remote job's result carries a fetchable predictions blob, load it
 * (`loadRemotePredictions`) and merge it into the current project. A no-op
 * if there's nothing to fetch — see `loadRemotePredictions`'s own doc.
 */
export async function fetchAndMergeRemoteResult(
  result: JobResult,
  mode: ExistingPredictionsMode,
  trackOnly: boolean,
  videoTarget?: PredictionVideoTarget,
  /** Multi-skeleton run: the project skeleton these predictions belong to. */
  skeleton?: Skeleton,
): Promise<void> {
  const predictions = await loadRemotePredictions(result);
  if (!predictions) return;
  await mergePredictionsIntoProject(predictions, mode, trackOnly, videoTarget, skeleton);
}

/**
 * The live project skeleton a pending result was run for. Throws when the
 * project's skeletons changed since (renamed, removed or reordered) — merging
 * under a guessed skeleton could wipe another skeleton's predictions.
 */
async function pendingMergeSkeleton(ref: PendingMergeSkeleton): Promise<Skeleton> {
  const { skeletonLabel } = await import("@/lib/multiSkeletonInference");
  const skeletons = useAppStore.getState().labels?.skeletons ?? [];
  const skeleton = skeletons[ref.index];
  if (!skeleton || skeletonLabel(skeleton, skeletons) !== ref.name) {
    throw new Error(
      `The project's skeletons changed since the "${ref.name}" job ran — its predictions weren't merged.`,
    );
  }
  return skeleton;
}

/**
 * Fetch and merge every result of a pending remote merge, in order — the
 * body of the "Fetch & Load Results" action, shared by standalone remote
 * inference and remote post-training inference. Throws on the first
 * failure; the caller keeps its pending state so the action stays retriable.
 */
export async function mergeRemoteResults(pending: PendingRemoteMerge): Promise<void> {
  // Ask before fetching anything when the project is View only (and again,
  // as a no-op, per merge below).
  const { ensurePredictionsMergeable } = await import("@/lib/slpAccess");
  await ensurePredictionsMergeable();
  // "Clear all" is scoped to a skeleton on a multi-skeleton project, so it
  // applies to the first result of EACH skeleton (see mergeModeForRun).
  // The index counts merges that happened, so a result with no predictions
  // doesn't use up the clear.
  const mergedPerSkeleton = new Map<string, number>();
  for (let i = 0; i < pending.results.length; i++) {
    const ref = pending.skeletons?.[i];
    const key = ref ? `${ref.index}:${ref.name}` : "";
    const skeleton = ref ? await pendingMergeSkeleton(ref) : undefined;
    const predictions = await loadRemotePredictions(pending.results[i]!);
    if (!predictions) continue;
    const runIndex = mergedPerSkeleton.get(key) ?? 0;
    mergedPerSkeleton.set(key, runIndex + 1);
    await mergePredictionsIntoProject(
      predictions,
      mergeModeForRun(pending.mode, runIndex),
      pending.trackOnly,
      pending.videoTargets?.[i],
      skeleton,
    );
  }
}

type StoreSet = (
  partial: Partial<InferenceState> | ((state: InferenceState) => Partial<InferenceState>),
) => void;

/**
 * Local inference on a project with several skeletons: one sleap-nn run per
 * skeleton, in order. Each run gets a per-skeleton copy of the project as its
 * input (sleap-nn reads one skeleton; ≤ 0.3.5 also crashes on frames mixing
 * skeletons) and its predictions are merged under that skeleton only. Stops
 * at the first failed run; runs already merged stay (each is one undo step).
 */
async function runLocalSkeletonRuns(
  config: InferenceConfig,
  projectPath: string | null,
  labels: Labels,
  set: StoreSet,
  labelsCopy?: import("@/lib/jobLabelsFile").JobLabelsCopy,
): Promise<void> {
  const {
    configForSkeletonRun,
    describeRunSettings,
    labelsForSkeleton,
    runNeedsSkeletonCopy,
    skeletonFileTag,
    skeletonLabel,
    SKELETON_PIPELINE_LABELS,
  } = await import("@/lib/multiSkeletonInference");
  const runs = config.skeletonRuns ?? [];
  // Cancel (cancelInference) kills the running sleap-nn and sets "cancelled";
  // check it after every await so no later run starts and nothing reports
  // "completed" or a run failure instead.
  const cancelled = () => useInferenceStore.getState().status === "cancelled";

  // Progress + log only: a run's "finished" event must not end the whole job.
  const handler = (event: ProcessEvent) => {
    if (event.event === "stdout") {
      const line = event.data.line;
      try {
        const data = JSON.parse(line);
        if ("n_processed" in data && "n_total" in data) {
          set({ progress: { nProcessed: data.n_processed, nTotal: data.n_total, rate: data.rate ?? 0, eta: data.eta ?? 0 } });
          return;
        }
      } catch { /* not JSON */ }
      if (line.trim()) set((s) => ({ log: appendLogLine(s.log, line) }));
    } else if (event.event === "stderr") {
      const line = event.data.line;
      set((s) => ({ log: appendLogLine(s.log, line), stderrTail: appendLogLine(s.stderrTail, line, 25) }));
    }
  };

  try {
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i];
      const skeleton = labels.skeletons[run.skeletonIndex];
      if (!skeleton || skeletonLabel(skeleton, labels.skeletons) !== run.skeletonName) {
        set({ status: "error", error: `The project's skeletons changed since the models were matched — check the Models list and run again.` });
        return;
      }
      const runConfig = configForSkeletonRun(config, { ...run, nodeCount: skeleton.nodeNames.length });
      const outputTag = skeletonFileTag(run.skeletonName);
      set((s) => ({
        progress: null,
        stderrTail: [],
        log: [
          ...s.log,
          `── ${run.skeletonName} (${SKELETON_PIPELINE_LABELS[run.pipeline]}, ${run.modelPaths.length} model${run.modelPaths.length === 1 ? "" : "s"}; ${describeRunSettings(runConfig)}) — run ${i + 1} of ${runs.length} ──`,
        ],
      }));

      // "Random sample (all videos)" is one sleap-nn call per video, and so is
      // "All videos" (an "Entire video" run each: the project .slp alone would
      // predict only its already-labeled frames).
      const perVideo: InferenceConfig[] =
        runConfig.frameRange === "random"
          ? labels.videos.flatMap((v, vi) =>
              (v.shape?.[0] ?? 0) > 0
                ? [{ ...runConfig, videoIndex: vi, frameRange: "random_video" as const }]
                : [],
            )
          : runConfig.frameRange === "all_videos" && !runConfig.trackOnly
            ? labels.videos.map((_, vi) => ({ ...runConfig, videoIndex: vi, frameRange: "video" as const }))
            : [runConfig];
      let runIndex = 0;
      for (const cfg of perVideo) {
        if (cancelled()) return;
        // A per-skeleton copy only when sleap-nn would otherwise read frames
        // mixing skeletons (or the target means "labeled with THIS skeleton");
        // writing it re-serializes the project (see runNeedsSkeletonCopy).
        const inputLabels = runNeedsSkeletonCopy(labels, cfg, useAppStore.getState().frameIdx)
          ? labelsForSkeleton(labels, skeleton)
          : undefined;
        const result = await runInference(cfg, projectPath, handler, { inputLabels, outputTag, skeleton, labelsCopy });
        if (cancelled()) return;
        if (result.nothingToPredict) {
          set((s) => ({
            log: [...s.log, `— ${run.skeletonName}: every target frame is user-labeled; skipped.`],
          }));
          continue;
        }
        if (result.command) set((s) => ({ log: [...s.log, `$ ${result.command}`] }));
        if (!result.success) {
          set((s) => ({
            status: "error",
            error: `${run.skeletonName}: ${subprocessFailureMessage("Inference", null, s.stderrTail)}`,
          }));
          return;
        }
        if (result.outputPath) {
          set({ outputPath: result.outputPath });
          const platform = await getPlatform();
          const bytes = await platform.readFile(result.outputPath);
          if (cancelled()) return;
          await loadAndMergePredictionBytes(
            bytes,
            result.outputPath,
            mergeModeForRun(config.existingPredictions, runIndex++),
            false,
            videoTargetOf(cfg.videoIndex),
            skeleton,
            mergeOptionsFor(cfg),
          );
        }
      }
    }
    if (cancelled()) return;
    set({ status: "completed" });
    const finishedOutput = useInferenceStore.getState().outputPath;
    // Same settle-before-idle beat as loadAndMergeResults.
    setTimeout(() => {
      const st = useInferenceStore.getState();
      if (st.status === "completed" && st.outputPath === finishedOutput) set({ status: "idle" });
    }, 1500);
  } catch (e) {
    if (cancelled()) return;
    set({
      status: "error",
      error: `Failed to run inference: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
}

/**
 * `config` made to run its checkpoints with ONNX / TensorRT (`runtime`): each
 * set of models is exported once (lib/exportOnDemand.ts) and the run points at
 * the export. Returns `config` as it is when nothing needs exporting; when the
 * export can't be planned or fails, the run goes on with the checkpoints
 * (`runtime: "auto"`), as post-training inference does.
 */
async function withOnDemandExport(config: InferenceConfig, log: (line: string) => void): Promise<InferenceConfig> {
  const engine = config.runtime;
  if (engine !== "onnx" && engine !== "tensorrt") return config;
  // Track-only runs have no model; several skeletons keep their own models per run.
  if (config.trackOnly || config.skeletonRuns?.length || config.modelPaths.length === 0) return config;
  const { readModelHead } = await import("@/lib/modelDiscovery");
  const heads = await Promise.all(config.modelPaths.map((p) => readModelHead(p).catch(() => null)));
  const { needsOnDemandExport, planOnDemandExport, exportIsFresh } = await import("@/lib/exportOnDemand");
  if (!needsOnDemandExport(engine, heads.map((h) => h?.exported ?? null))) return config;

  const label = engine === "onnx" ? "ONNX" : "TensorRT";
  const checkpoints = (reason: string): InferenceConfig => {
    log(`— ${reason} Running the checkpoints instead.`);
    toast.warning(`Running the checkpoints, not ${label}`, { description: reason });
    return { ...config, runtime: "auto" };
  };
  const { sanitizeModelExportDefaults } = await import("@/lib/computeDefaults");
  // TensorRT build precision: Preferences ▸ Compute, as for the export after training.
  const precision = sanitizeModelExportDefaults(useAppStore.getState().modelExportDefaults).precision;
  const plan = planOnDemandExport(
    config.modelPaths.map((path, i) => ({ path, headKey: heads[i]?.headKey ?? null })),
    engine,
    precision,
  );
  if ("problem" in plan) return checkpoints(`Can't export these models to ${label}: ${plan.problem}`);

  // Reuse an earlier export unless a checkpoint is newer than it.
  const fsMod = await import("@tauri-apps/plugin-fs");
  const mtime = async (p: string) => {
    try {
      return (await fsMod.stat(p)).mtime?.getTime() ?? 0;
    } catch {
      return 0;
    }
  };
  const sep = (dir: string) => (dir.includes("\\") && !dir.includes("/") ? "\\" : "/");
  const newestCheckpoint = Math.max(
    0,
    ...(await Promise.all(config.modelPaths.map((p) => mtime(`${p}${sep(p)}best.ckpt`)))),
  );
  const outputs = await Promise.all(
    plan.jobs.map(async (j) => ({
      hasMetadata: await fsMod.exists(`${j.outputDir}${sep(j.outputDir)}export_metadata.json`).catch(() => false),
      mtimeMs: await mtime(`${j.outputDir}${sep(j.outputDir)}export_metadata.json`),
    })),
  );
  if (exportIsFresh(outputs, newestCheckpoint)) {
    log(`— Using the ${label} export in ${plan.jobs.map((j) => j.outputDir).join(", ")}`);
  } else {
    const { runExport } = await import("@/platform/backend");
    for (const job of plan.jobs) {
      log(`— Exporting to ${label} → ${job.outputDir}...`);
      const result = await runExport(job, (event) => {
        if ((event.event === "stdout" || event.event === "stderr") && event.data.line.trim()) log(event.data.line);
      });
      if (!result.success) return checkpoints(`The ${label} export failed (see the log).`);
    }
    log(`— ${label} export done.`);
  }
  // Exported ONNX can't run on the CoreML provider that "auto" picks on a
  // Mac: run it on the CPU there, on CUDA where there is one.
  let device = config.device;
  if (device === "auto" || device === "mps") {
    const { detectGpu } = await import("@/platform/backend");
    device = (await detectGpu()) === "cuda" ? "cuda" : "cpu";
  }
  return { ...config, modelPaths: plan.jobs.map((j) => j.outputDir), device };
}

export const useInferenceStore = create<InferenceState>()((set) => ({
  ...initialState,

  handleProcessEvent: (event: ProcessEvent) => {
    switch (event.event) {
      case "stdout": {
        const line = event.data.line;
        console.log("[inference:stdout]", line);
        try {
          const data = JSON.parse(line);
          if ("n_processed" in data && "n_total" in data) {
            set({
              progress: {
                nProcessed: data.n_processed,
                nTotal: data.n_total,
                rate: data.rate ?? 0,
                eta: data.eta ?? 0,
              },
            });
            return;
          }
        } catch {
          // Not JSON — fall through to log
        }
        set((state) => ({ log: appendLogLine(state.log, line) }));
        break;
      }
      case "stderr": {
        const line = event.data.line;
        console.warn("[inference:stderr]", line);
        set((state) => ({
          log: appendLogLine(state.log, line),
          stderrTail: appendLogLine(state.stderrTail, line, 25),
        }));
        break;
      }
      case "finished": {
        console.log(
          "[inference] Process finished: code=%s success=%s",
          event.data.code,
          event.data.success
        );
        if (event.data.success) {
          set({ status: "completed" });
        } else {
          set((state) => ({
            status: "error",
            error: subprocessFailureMessage(
              "Inference",
              event.data.code,
              state.stderrTail,
            ),
          }));
        }
        break;
      }
    }
  },

  setMinimized: (minimized: boolean) => set({ minimized }),

  reset: () => set({ ...initialState }),

  cancelInference: async () => {
    await cancelCommand();
    set({ status: "cancelled" });
  },

  startInference: async (requested: InferenceConfig, remoteOpts?: RemoteInferenceOptions) => {
    // One skeleton of 1 node (several skeletons: configForSkeletonRun does it
    // per run): OKS / IoU can't score a single point (sleap-nn fails), so the
    // run uses point distance, which is what the panel shows for it.
    let config: InferenceConfig = requested.skeletonRuns?.length
      ? requested
      : configForNodeCount(requested, useAppStore.getState().skeleton?.nodes?.length);
    // "Poses on Boxes" (#659) is one run over the project .slp: sleap-nn
    // predicts every frame with a seed box, and refuses a video or frame
    // selection with --boxes, so no per-video split or target applies.
    if (config.pipeline === "pose-from-boxes") {
      config = { ...config, videoIndex: "all", frameRange: "user_labeled", excludeUserLabeled: false };
    }
    // Several skeletons (#99): one run per skeleton (config.skeletonRuns),
    // each merged under its own skeleton. Refuse what can't run that way.
    const multiSkeleton = (() => {
      const { labels, skeleton } = useAppStore.getState();
      return hasMultipleSkeletons(labels, skeleton);
    })();
    if (multiSkeleton) {
      const { multiSkeletonRunProblem } = await import("@/lib/multiSkeletonInference");
      const problem = multiSkeletonRunProblem(config, !!remoteOpts?.remote);
      if (problem) {
        toast.info(problem);
        return;
      }
    }
    // predict_options_v3 version & capability guard: only triggers when any of
    // the 5 sleap-nn >= 0.4.0a2 options is non-default.
    {
      const { nonDefaultPredictOptionsV3 } = await import("@/platform/inferenceArgs");
      if (nonDefaultPredictOptionsV3(config).length > 0) {
        if (remoteOpts?.remote) {
          const [{ useConnectStore }, { remotePredictOptionsV3Problem }] = await Promise.all([
            import("@/stores/connectStore"),
            import("@/lib/remoteVersionGuard"),
          ]);
          const connectState = useConnectStore.getState();
          let wInfo = connectState.workerInfo?.[remoteOpts.workerId];
          if (!wInfo && connectState.connectionStatus === "connected") {
            await connectState.refreshWorkerInfo?.(remoteOpts.workerId).catch(() => {});
            wInfo = useConnectStore.getState().workerInfo?.[remoteOpts.workerId];
          }
          const v3Problem = remotePredictOptionsV3Problem(config, wInfo);
          if (v3Problem) {
            set({ status: "error", error: v3Problem });
            toast.error("Worker does not support selected inference options", {
              description: v3Problem,
            });
            return;
          }
        } else {
          const [
            { useEnvironmentStore },
            { installedSleapNnVersion },
            { localPredictOptionsV3Problem },
          ] = await Promise.all([
            import("@/stores/environmentStore"),
            import("@/lib/sleapNnVersion"),
            import("@/lib/remoteVersionGuard"),
          ]);
          const localVersion = installedSleapNnVersion(useEnvironmentStore.getState());
          const v3Problem = localPredictOptionsV3Problem(config, localVersion);
          if (v3Problem) {
            set({ status: "error", error: v3Problem });
            toast.error("Local sleap-nn does not support selected inference options", {
              description: v3Problem,
            });
            return;
          }
        }
      }
    }
    // Tracker options (MOT trackers, identity linking, appearance blend): a
    // sleap-nn too old for them, or settings it would refuse, stop here
    // instead of with a CLI usage error (or, for the appearance blend, after
    // the whole inference). Remote: only a worker that applies them
    // ("track_options_v3") is checked; any other runs the classic tracker
    // without them (the panel lists them as not applied).
    {
      const nodeCount = useAppStore.getState().skeleton?.nodes?.length;
      let trackerProblem: string | null;
      if (remoteOpts?.remote) {
        const [{ useConnectStore }, { remoteTrackingRunProblem }] = await Promise.all([
          import("@/stores/connectStore"),
          import("@/lib/multiSkeletonInference"),
        ]);
        const connectState = useConnectStore.getState();
        let wInfo = connectState.workerInfo?.[remoteOpts.workerId];
        if (!wInfo && connectState.connectionStatus === "connected") {
          await connectState.refreshWorkerInfo?.(remoteOpts.workerId).catch(() => {});
          wInfo = useConnectStore.getState().workerInfo?.[remoteOpts.workerId];
        }
        trackerProblem = remoteTrackingRunProblem(config, wInfo, nodeCount);
      } else {
        const [{ useEnvironmentStore }, { installedSleapNnVersion }, { localTrackingRunProblem }] =
          await Promise.all([
            import("@/stores/environmentStore"),
            import("@/lib/sleapNnVersion"),
            import("@/lib/multiSkeletonInference"),
          ]);
        trackerProblem = localTrackingRunProblem(
          config,
          installedSleapNnVersion(useEnvironmentStore.getState()),
          nodeCount,
        );
      }
      if (trackerProblem) {
        set({ status: "error", error: trackerProblem });
        toast.error("Tracking settings can't run", { description: trackerProblem });
        return;
      }
    }
    // The predictions come back into the project: a View only project asks
    // to allow editing first (Cancel stops the job). A local job reads a
    // 2.x copy of the project only when sleap-nn is < 0.4.0a5 (or unknown),
    // in which case nodes not labeled are announced as hidden; local sleap-nn
    // >= 0.4.0a5 reads the app's SLP 3.0 files, and a remote job reads its own file.
    {
      const [{ confirmJobFromProject }, { localSleapNnSupportsSlp3 }] = await Promise.all([
        import("@/lib/slpAccess"),
        import("@/lib/jobLabelsFile"),
      ]);
      const buildsFromProject = !remoteOpts?.remote && !(await localSleapNnSupportsSlp3());
      if (!(await confirmJobFromProject("inference", { buildsFromProject }))) {
        return;
      }
    }

    // Local inference reads the saved project file (see runInference); a run
    // on it while the window holds unsaved labels would predict the wrong
    // frames and miss newly labeled ones for "exclude user labeled".
    if (!remoteOpts?.remote) {
      // "Share This Computer" running a remote job holds the GPU: refuse local
      // inference up front (Rust's run_python_command enforces it too).
      if (isTauri) {
        const { localGpuBlockReason } = await import("@/stores/managedWorkerStore");
        const blocked = await localGpuBlockReason("inference");
        if (blocked) {
          set({ status: "error", error: blocked });
          toast.error("Local inference can't start", { description: blocked });
          return;
        }
      }
      const { confirmSaveBeforeRun } = await import("@/lib/unsavedGuard");
      if (!(await confirmSaveBeforeRun(useAppStore.getState().projectPath, "inference"))) return;
    }

    set({
      status: "running",
      error: null,
      progress: null,
      log: [],
      stderrTail: [],
      minimized: false,
      outputPath: null,
      startedAt: Date.now(),
      _isRemote: !!remoteOpts?.remote,
    });

    // "Run with" ONNX / TensorRT on checkpoints: export them first (or reuse
    // an earlier export of the same models), then run the export.
    if (!remoteOpts?.remote && isTauri) {
      config = await withOnDemandExport(config, (line) => set((s) => ({ log: appendLogLine(s.log, line) })));
      if (useInferenceStore.getState().status !== "running") return; // cancelled while exporting
    }

    if (remoteOpts?.remote) {
      // ── Remote inference via sleap-connect worker ─────────
      const { useConnectStore } = await import("@/stores/connectStore");
      const { submitJob, workerMounts: mounts } = useConnectStore.getState();
      const { handleProcessEvent } = useInferenceStore.getState();

      // Collect video paths from the loaded project
      const { labels } = useAppStore.getState();
      const videoPaths: string[] = [];
      if (labels) {
        for (const video of labels.videos) {
          if (typeof video.filename === "string") {
            videoPaths.push(video.filename);
          } else if (Array.isArray(video.filename)) {
            videoPaths.push(video.filename[0]);
          }
        }
      }

      // All paths to resolve: data_path + video paths
      const allLocalPaths = [remoteOpts.dataPath, ...videoPaths];

      // Load saved mappings and get worker mounts
      const { loadSavedMappings, resolveProjectPaths, buildPathMappings } =
        await import("@/lib/pathMappings");
      const savedMappings = await loadSavedMappings();
      const workerMounts = mounts.map((m) => m.path);

      // Resolve paths using saved prefix mappings
      const resolvedPaths = resolveProjectPaths(allLocalPaths, savedMappings, workerMounts);

      // Show PathResolutionDialog for user confirmation
      const confirmedPaths = await new Promise<
        Array<{ local: string; worker: string }> | null
      >((resolve) => {
        window.dispatchEvent(
          new CustomEvent("sleap:path-resolution", {
            detail: { paths: resolvedPaths, resolve },
          }),
        );
      });

      if (!confirmedPaths) {
        // User cancelled path resolution
        set({ status: "idle" });
        return;
      }

      // Build path_mappings dict from confirmed resolutions
      const pathMappings = buildPathMappings(confirmedPaths);

      // Use the resolved data path (first entry)
      const resolvedDataPath = confirmedPaths[0]?.worker ?? remoteOpts.dataPath;

      // Build the TrackJobSpec(s) from the inference target — shared with
      // remote post-training inference (see lib/remoteTrackSpec.ts). Several
      // skeletons: one set of specs per skeleton's models; each result is
      // merged under the skeleton its node names match (MergePredictions).
      const { frameIdx, video: activeVideo } = useAppStore.getState();
      const msi = multiSkeleton ? await import("@/lib/multiSkeletonInference") : null;
      const runConfigs: { config: InferenceConfig; skeleton?: PendingMergeSkeleton }[] = msi
        ? config.skeletonRuns!.map((run) => ({
            config: msi.configForSkeletonRun(config, {
              ...run,
              nodeCount: labels?.skeletons[run.skeletonIndex]?.nodeNames.length ?? run.nodeCount,
            }),
            skeleton: { name: run.skeletonName, index: run.skeletonIndex },
          }))
        : [{ config }];
      const specRuns = runConfigs.flatMap(({ config: runConfig, skeleton }) =>
        buildRemoteTrackSpecs(runConfig, {
          dataPath: resolvedDataPath,
          pathMappings,
          videoFrameCounts: (labels?.videos ?? []).map((v) => v.shape?.[0] ?? 0),
          currentFrameIdx: frameIdx,
          activeVideoFrameCount: activeVideo?.shape?.[0] ?? 0,
        }).map((spec) => ({ spec, skeleton })),
      );
      const specs = specRuns.map((r) => r.spec);
      // Several skeletons: each result is merged under its own skeleton.
      const specSkeletons = msi ? specRuns.map((r) => r.skeleton!) : undefined;
      // The worker reads its own copy of the project file; sleap-nn (≤ 0.3.5)
      // crashes on frames mixing skeletons, so refuse a job that would read one.
      if (msi && labels) {
        for (const { spec, skeleton } of specRuns) {
          const problem = msi.remoteMixedFramesProblem(labels, msi.remoteSpecScope(spec));
          if (problem) {
            set({ status: "error", error: `${skeleton?.name ?? "Inference"}: ${problem}` });
            return;
          }
        }
      }

      if (config.frameRange === "random" || specs.length > 1) {
        // Random sample / all videos (one spec per video) or several skeletons
        // (one set per skeleton): submitted sequentially.
        set((state) => ({
          log: [`$ Remote (${specs.length} jobs): ${JSON.stringify(specs, null, 2)}`, ...state.log],
        }));

        try {
          const collectedResults: JobResult[] = [];
          for (let i = 0; i < specs.length; i++) {
            const spec = specs[i]!;
            set((state) => ({
              log: [...state.log, `── Job ${i + 1} of ${specs.length} ──`],
            }));
            const result = await submitJob(spec, (line: string) => {
              handleProcessEvent({ event: "stdout", data: { line } });
            });
            if (!result.success) {
              set({ status: "error", error: result.error || `Job ${i + 1} of ${specs.length} failed` });
              return;
            }
            collectedResults.push(result);
          }
          set({
            status: "completed",
            pendingRemoteMerge: {
              results: collectedResults,
              mode: config.existingPredictions,
              trackOnly: config.trackOnly,
              videoTargets: specs.map((s) => videoTargetOf(s.video_index)),
              skeletons: specSkeletons,
            },
          });
        } catch (e) {
          set({
            status: "error",
            error: `Remote inference error: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
        return;
      }

      const spec = specs[0];

      // Log the spec
      set((state) => ({
        log: [`$ Remote: ${JSON.stringify(spec, null, 2)}`, ...state.log],
      }));

      try {
        const result = await submitJob(spec, (line: string) => {
          handleProcessEvent({ event: "stdout", data: { line } });
        });

        if (result.success) {
          set({
            status: "completed",
            outputPath: result.outputPath || null,
            pendingRemoteMerge: {
              results: [result],
              mode: config.existingPredictions,
              trackOnly: config.trackOnly,
              videoTargets: [videoTargetOf(spec.video_index)],
              skeletons: specSkeletons,
            },
          });
        } else {
          set({
            status: "error",
            error: result.error || "Remote inference failed",
          });
        }
      } catch (e) {
        set({
          status: "error",
          error: `Remote inference error: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    } else {
      // ── Local inference via subprocess ─────
      const { projectPath, labels } = useAppStore.getState();
      if (!labels) {
        set({ status: "error", error: "No project loaded" });
        return;
      }

      console.log("[inference] Starting with config:", config);
      const { handleProcessEvent } = useInferenceStore.getState();
      // One 2.x copy of the project for the whole job when its file is still
      // in SLP format 3.0 (written on first need, shared by the per-video
      // runs), deleted when the job ends.
      const { createJobLabelsCopy } = await import("@/lib/jobLabelsFile");
      const labelsCopy = createJobLabelsCopy("inference", (line) =>
        set((s) => ({ log: [...s.log, line] })),
      );
      // Hold "Share This Computer"'s GPU lock across every per-video run.
      let gpuHold: import("@/lib/localGpuHold").LocalGpuHold | null = null;
      try {
        gpuHold = await (await import("@/lib/localGpuHold")).beginLocalGpuHold("inference");
        if (multiSkeleton) {
          await runLocalSkeletonRuns(config, projectPath, labels, set, labelsCopy);
          return;
        }
        if (config.frameRange === "random") {
          // "random (all videos)": run per-video, merge each result
          const multiVideoHandler = (event: ProcessEvent) => {
            if (event.event === "stdout") {
              const line = event.data.line;
              try {
                const data = JSON.parse(line);
                if ("n_processed" in data && "n_total" in data) {
                  set({ progress: { nProcessed: data.n_processed, nTotal: data.n_total, rate: data.rate ?? 0, eta: data.eta ?? 0 } });
                  return;
                }
              } catch { /* not JSON */ }
              if (line.trim()) set((s) => ({ log: [...s.log, line] }));
            } else if (event.event === "stderr") {
              const line = event.data.line;
              if (line.trim()) set((s) => ({ log: [...s.log, line] }));
            }
          };

          let merged = 0;
          for (let vi = 0; vi < labels.videos.length; vi++) {
            const video = labels.videos[vi];
            const nFrames = video.shape?.[0] ?? 0;
            if (nFrames === 0) continue;
            const perVideoConfig = {
              ...config,
              videoIndex: vi as number | "all",
              frameRange: "random_video" as InferenceConfig["frameRange"],
            };
            set((s) => ({
              progress: null,
              log: [...s.log, `— Video ${vi + 1}/${labels.videos.length}: sampling ${Math.min(config.sampleCount, nFrames)} of ${nFrames} frames...`],
            }));
            const result = await runInference(perVideoConfig, projectPath, multiVideoHandler, labelsCopy);
            if (result.outputPath) {
              set({ outputPath: result.outputPath });
              const platform = await getPlatform();
              const bytes = await platform.readFile(result.outputPath);
              await loadAndMergePredictionBytes(
                bytes,
                result.outputPath,
                mergeModeForRun(config.existingPredictions, merged++),
                config.trackOnly,
                undefined,
                undefined,
                mergeOptionsFor(config),
              );
            }
            if (!result.success) {
              set({ status: "error", error: `Video ${vi + 1} failed` });
              return;
            }
          }
          set({ status: "completed" });
        } else if ((config.frameRange === "all_videos" || perVideoProjectTarget(config)) && !config.trackOnly) {
          // One "Entire video" run per video, as PyQt's "All videos" makes one
          // item per video: a run on the project .slp alone would predict only
          // its already-labeled frames. A box detector excluding labeled frames
          // runs a project target (suggested, labeled, predicted frames) per
          // video too, each with the frames it lists itself (listsFramesItself).
          const perVideoHandler = (event: ProcessEvent) => {
            if (event.event !== "finished") handleProcessEvent(event);
          };
          const nVideos = labels.videos.length;
          let runIndex = 0;
          for (let vi = 0; vi < nVideos; vi++) {
            set((s) => ({ progress: null, log: [...s.log, `— Video ${vi + 1}/${nVideos}...`] }));
            const result = await runInference(
              { ...config, videoIndex: vi, frameRange: config.frameRange === "all_videos" ? "video" : config.frameRange },
              projectPath,
              perVideoHandler,
              labelsCopy,
            );
            if (useInferenceStore.getState().status === "cancelled") return;
            if (result.nothingToPredict) {
              set((s) => ({
                log: [...s.log, `— Video ${vi + 1}/${nVideos}: every target frame is user-labeled; skipped.`],
              }));
              continue;
            }
            if (result.command) set((s) => ({ log: [...s.log, `$ ${result.command}`] }));
            if (!result.success) {
              set((s) => {
                const cause = lastErrorLine(s.stderrTail);
                return { status: "error", error: `Video ${vi + 1} failed${cause ? `: ${cause}` : ""}` };
              });
              return;
            }
            if (result.outputPath) {
              set({ outputPath: result.outputPath });
              const platform = await getPlatform();
              const bytes = await platform.readFile(result.outputPath);
              await loadAndMergePredictionBytes(
                bytes,
                result.outputPath,
                mergeModeForRun(config.existingPredictions, runIndex++),
                config.trackOnly,
                vi,
                undefined,
                mergeOptionsFor(config),
              );
            }
          }
          set({ status: "completed" });
        } else {
          const result = await runInference(config, projectPath, handleProcessEvent, labelsCopy);
          if (result.nothingToPredict) {
            set({ status: "idle" });
            const { toast } = await import("@/lib/notify");
            toast.info("Nothing to predict", { description: NOTHING_TO_PREDICT });
            return;
          }
          if (result.command) {
            set((state) => ({
              log: [`$ ${result.command}`, ...state.log],
            }));
          }
          if (result.outputPath) {
            set({ outputPath: result.outputPath });
            await useInferenceStore
              .getState()
              .loadAndMergeResults(
                config.existingPredictions,
                config.trackOnly,
                // "Poses on Boxes" read a temp copy of the project (same video order).
                config.pipeline === "pose-from-boxes" && config.givenBoxes !== "gt" ? "copy" : videoTargetOf(config.videoIndex),
                mergeOptionsFor(config),
              );
          }
        }
      } catch (e) {
        set({
          status: "error",
          error: `Failed to start inference: ${e instanceof Error ? e.message : String(e)}`,
        });
      } finally {
        await labelsCopy.release();
        await gpuHold?.release();
      }
    }
  },

  loadAndMergeResults: async (
    mode: ExistingPredictionsMode = "replace",
    trackOnly = false,
    videoTarget?: PredictionVideoTarget,
    opts: MergeOptions = {},
  ) => {
    const { outputPath } = useInferenceStore.getState();
    if (!outputPath) return;

    try {
      const platform = await getPlatform();
      const bytes = await platform.readFile(outputPath);
      console.log("[inference] Read predictions file: %d bytes from %s", bytes.byteLength, outputPath);
      await loadAndMergePredictionBytes(bytes, outputPath, mode, trackOnly, videoTarget, undefined, opts);

      set({ status: "completed" });
      // Keep the "Complete" banner (checkmark, progress bar, log) on screen
      // for a beat before resetting to idle, rather than clearing it the
      // instant the merge finishes. A track-only run in particular can
      // complete this entire cycle -- spawn, track, save, merge -- in well
      // under a second, too fast to ever perceive without this pause
      // (confirmed via a live run: nothing appeared to flash by at all).
      // Deliberately NOT awaited: this is a purely cosmetic delay before the
      // NEXT state transition, not part of what "the merge finished" means —
      // callers (including tests) that await loadAndMergeResults() only care
      // about the merge itself, not this visual timing.
      setTimeout(() => {
        // Only reset if nothing else has started a new run in the meantime —
        // a fresh startInference() call resets outputPath to null immediately,
        // so this comparison fails and we correctly leave its state alone.
        if (useInferenceStore.getState().outputPath === outputPath) {
          set({ status: "idle" });
        }
      }, 1500);
    } catch (e) {
      set({
        status: "error",
        error: `Failed to load results: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  },

  mergePendingRemoteResults: async () => {
    const { pendingRemoteMerge } = useInferenceStore.getState();
    if (!pendingRemoteMerge) return;
    try {
      await mergeRemoteResults(pendingRemoteMerge);
      set({ pendingRemoteMerge: null, status: "completed" });
      // Same cosmetic settle-before-idle delay as loadAndMergeResults above —
      // only reset if nothing else started a new run in the meantime.
      setTimeout(() => {
        if (useInferenceStore.getState().pendingRemoteMerge === null) {
          set({ status: "idle" });
        }
      }, 1500);
    } catch (e) {
      // A failed fetch/merge is transient and retriable — the underlying job
      // already completed successfully on the worker, only pulling its
      // result blob(s) failed (e.g. a dropped connection). Keep `status:
      // "completed"` and `pendingRemoteMerge` as-is so the "Fetch & Load
      // Results" button (gated on both) stays usable; clearing either here
      // used to force a full job resubmit to recover from what's often just
      // a flaky fetch.
      set({
        error: (e as Error)?.name === "PredictionsNotMerged"
          ? (e as Error).message
          : `Failed to fetch/merge remote result: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  },
}));

// ── Per-skeleton inference settings (multi-skeleton projects, #99) ─────────

/** localStorage key the per-skeleton inference settings are saved under. */
export const SKELETON_INFERENCE_SETTINGS_STORAGE_KEY = "sleap-app-inference-skeleton-settings";

interface SkeletonInferenceSettingsState {
  /** Saved settings by `skeletonSettingsKey` (skeleton name + node set). */
  bySkeleton: Record<string, Partial<SkeletonInferenceSettings>>;
  /** Change some of one skeleton's settings (the rest keep their values). */
  update: (key: string, patch: Partial<SkeletonInferenceSettings>) => void;
  /** Back to defaults for one skeleton. */
  resetSkeleton: (key: string) => void;
  /** Back to defaults for every skeleton (Reset Preferences, Reset inference defaults). */
  resetAll: () => void;
}

/**
 * The Inference panel's per-skeleton tabs (several skeletons): each
 * skeleton's Max instances, peak threshold and tracking settings, saved
 * across sessions and projects by skeleton name + node set. Read them with
 * {@link skeletonInferenceSettings}.
 */
export const useSkeletonInferenceSettingsStore = create<SkeletonInferenceSettingsState>()(
  persist(
    (set) => ({
      bySkeleton: {},
      update: (key, patch) =>
        set((s) => ({
          bySkeleton: {
            ...s.bySkeleton,
            [key]: { ...resolveSkeletonInferenceSettings(s.bySkeleton[key]), ...patch },
          },
        })),
      resetSkeleton: (key) =>
        set((s) => {
          const next = { ...s.bySkeleton };
          delete next[key];
          return { bySkeleton: next };
        }),
      resetAll: () => set({ bySkeleton: {} }),
    }),
    {
      name: SKELETON_INFERENCE_SETTINGS_STORAGE_KEY,
      storage: crossWindowStorage<{ bySkeleton: SkeletonInferenceSettingsState["bySkeleton"] }>(),
      partialize: (s) => ({ bySkeleton: s.bySkeleton }),
    },
  ),
);
followOtherWindows(useSkeletonInferenceSettingsStore);

/** One skeleton's settings (saved ones, filled out with defaults). */
export function skeletonInferenceSettings(
  bySkeleton: Record<string, Partial<SkeletonInferenceSettings>>,
  key: string,
): SkeletonInferenceSettings {
  return resolveSkeletonInferenceSettings(bySkeleton[key]);
}
