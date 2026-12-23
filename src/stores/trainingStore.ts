import { create } from "zustand";
import { planModelExports, type ExportPlan } from "@/lib/exportPlan";
import yaml from "js-yaml";
import { detrCropAugmentation } from "@/lib/detr";
import { pickBoxEpochLogs } from "@/lib/boxMonitor";
import { cancelCommand } from "@/platform/backend";
import { ZMQ_CONTROLLER_PORT, ZMQ_PUBLISH_PORT } from "@/platform/trainingArgs";
import { isTauri } from "@/platform";
import { computeRuntimeMetrics } from "@/lib/trainingMetrics";
import { lastErrorLine } from "@/lib/processLog";
import {
  isDryRunUnsupported,
  removeDryRunLeftovers,
  parseDryRunSummary,
  type DryRunSummaryField,
} from "@/lib/trainingDryRun";
import { formatRunTimestamp } from "@/lib/timestamp";
import { computeInstanceSizeStats, recommendMaxStride, detectVideoChannels, resolveInputChannels, formatBytes } from "@/lib/modelStats";
import { confirmDialog } from "@/stores/confirmStore";
import { useAppStore } from "@/stores/appStore";
import { sanitizeModelExportDefaults, sanitizeTrainingDefaults, withTrainingDefaults } from "@/lib/computeDefaults";
import type { Labels } from "@/types";
import type { JobResult, TrainJobSpec } from "@/lib/sleapConnect";
import { buildRemoteTrackSpecs } from "@/lib/remoteTrackSpec";
import { effectivePostTrainingTarget, resolvePostTrainingTarget } from "@/lib/postTrainingTarget";
import { mergeModeForRun, type ExistingPredictionsMode } from "@/lib/predictionMergeMode";
import { videoTargetOf, type PredictionVideoTarget } from "@/lib/predictionVideoMatch";
import {
  LABELS_EMBED_WARN_BYTES,
  LABELS_EMBED_HARD_CAP_BYTES,
} from "@/lib/remoteLabelsPayload";
import {
  parseDownloadLogLine,
  type RemoteDownloadProgress,
} from "@/lib/remoteDownloadProgress";
import type { VideoVisibility } from "@/lib/remoteVisibility";
import { sanitizeWandbUrl, type JobTelemetry } from "@/lib/protocolV1/jobTelemetry";
import type { WorkerInfo } from "@/lib/protocolV1/client";
import {
  evaluateRelayTransferGuard,
  type RelayTransferDecision,
} from "@/lib/protocolV1/relayGuard";
import type { InferenceConfig, PendingRemoteMerge } from "@/stores/inferenceStore";
import { mergeOptionsFor, perVideoProjectTarget } from "@/platform/inferenceArgs";
import { TRACKER_OPTION_DEFAULTS } from "@/lib/trackerOptions";
import { isBboxHeadKey, setDetectorCategories } from "@/lib/bboxModels";
import {
  DEFAULT_EMBEDDING_SETTINGS,
  EMBEDDING_HEAD_KEY,
  readEmbeddingSettings,
  writeEmbeddingSettings,
  type EmbeddingSettings,
} from "@/lib/embeddingModel";
import {
  DEFAULT_CROP_HEAD_EXTRAS,
  readCropHeadExtras,
  syncSimccCropSize,
  writeCropHeadExtras,
  type CropHeadExtras,
} from "@/lib/cropHeadExtras";
import {
  DEFAULT_VIT_SETTINGS,
  defaultPretrainedBlock,
  defaultWindowedBlock,
  readVitSettings,
  writePretrainedBlock,
  writeVitOptimizer,
  writeWindowedBlock,
  type VitSettings,
} from "@/lib/vitBackbone";
import {
  DEFAULT_PROMPT_SETTINGS,
  readPromptSettings,
  writeDetectorPromptKeypoints,
  writeInstancePrompts,
  type PromptSettings,
} from "@/lib/spatialPrompts";
import { DEFAULT_QAT_SETTINGS, readQatSettings, writeQatSettings, type QatSettings } from "@/lib/qat";
import { convertLegacyConfig, isLegacySleapConfig } from "@/lib/legacyTrainingConfig";
import { toast } from "@/lib/notify";
import { projectHeadContext, reconcileHeadNameLists, type ProjectHeadContext } from "@/lib/trainingConfigProject";
import { configSlotsFor, pipelineTypeFor } from "@/lib/models/pipelines";
import type {
  SkeletonQueueRunState,
  SkeletonQueueRunStatus,
  SkeletonQueueState,
  TargetRun,
} from "@/lib/skeletonTrainingQueue";
import {
  applyReusePins,
  pipelineModelPaths,
  readModelFolder,
  reusedModelsStartProblem,
  reuseStartProblem,
  slotsToTrain,
  type ReuseSelection,
} from "@/lib/reuseTrainedModel";

const MAX_BATCH_SAMPLES = 20000; // bound batchSamples; drop oldest beyond this
const MAX_LOG_LINES = 1000; // bound the training log so it doesn't grow unbounded during long runs

function appendLog(prev: string[], ...lines: string[]): string[] {
  const next = [...prev, ...lines];
  return next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next;
}

// A tqdm/Lightning progress-bar line contains a "<pct>%|" segment, e.g.
// "Epoch 0:  85%|████▌ | 17/20 [00:03<00:00, 5.4it/s, loss=0.012]". tqdm rewrites
// these in place via carriage return many times/sec.
const PROGRESS_LINE_RE = /\d+%\|/;

/** One buffered log line; `progress` marks an in-place progress-bar redraw. */
export interface LogLine {
  line: string;
  progress: boolean;
}

/**
 * Normalize one raw output line before buffering. A line with embedded `\r`
 * (an old worker forwarding tqdm's raw carriage-return redraws) is treated
 * as its last non-empty `\r` segment — what a terminal would show — and
 * flagged as progress, same as an explicit `progress: true` line.
 */
export function normalizeLogLine(raw: string, progress = false): LogLine {
  if (!raw.includes("\r")) return { line: raw, progress };
  const segments = raw.split("\r").filter((seg) => seg.trim());
  return { line: segments[segments.length - 1] ?? "", progress: true };
}

/**
 * Merge a batch of raw output lines into the bounded training log. Strips
 * ANSI codes, drops blanks, and — to emulate a terminal carriage return —
 * REPLACES the trailing log line (instead of appending) when both it and the
 * incoming line are progress bars, so a tqdm bar shows as ONE in-place-
 * updating line rather than thousands. A line counts as a progress bar when
 * it looks like one (`PROGRESS_LINE_RE`) or was explicitly flagged
 * (`LogLine.progress`); `progressTail` carries the last flagged line across
 * calls, since the log itself is plain strings. Pure + synchronous so it is
 * unit-testable. Bounded to MAX_LOG_LINES.
 */
export function mergeLogLines(
  prev: string[],
  rawLines: Array<string | LogLine>,
  progressTail: string | null = null,
): { log: string[]; progressTail: string | null } {
  const next = prev.slice();
  let tail = progressTail;
  for (const raw of rawLines) {
    const { line, progress } = typeof raw === "string" ? { line: raw, progress: false } : raw;
    const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!clean) continue;
    const isProgress = progress || PROGRESS_LINE_RE.test(clean);
    const last = next[next.length - 1];
    const lastIsProgress =
      last !== undefined && ((tail !== null && last === tail) || PROGRESS_LINE_RE.test(last));
    if (isProgress && lastIsProgress) {
      next[next.length - 1] = clean; // coalesce in place (carriage-return behavior)
    } else {
      next.push(clean);
    }
    tail = progress ? clean : null;
  }
  return {
    log: next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next,
    progressTail: tail,
  };
}

/** `mergeLogLines` for plain (unflagged) lines — the local stdout path. */
export function mergeStdoutIntoLog(prev: string[], rawLines: string[]): string[] {
  return mergeLogLines(prev, rawLines).log;
}

const TQDM_EPOCH_LOSS_RE = /Epoch (\d+):\s+(\d+)%\|.*?loss=([\d.]+)/;

export interface LogFlusher {
  /** Buffer one raw line; never touches the store. */
  push: (raw: string, progress?: boolean) => void;
  /** Apply everything buffered as ONE store update, attributing tqdm epoch/loss to `modelIndex` (default: current model). */
  flush: (modelIndex?: number) => void;
  /** Stop the timer and drain whatever is left. */
  stop: () => void;
}

type TrainingSet = (fn: (s: TrainingState) => Partial<TrainingState>) => void;
type TrainingGet = () => TrainingState;

/**
 * Buffered, throttled training-log writer shared by local and remote
 * training. Output lines (tqdm repaints many times/sec) must NEVER be
 * applied per line — that was an unthrottled re-render storm that froze the
 * UI (#128 follow-up). Lines are buffered and flushed every `intervalMs`
 * through `mergeLogLines`, and the latest tqdm epoch/loss in the batch drives
 * the live per-model progress — all in a single `set` per flush.
 */
export function createLogFlusher(set: TrainingSet, get: TrainingGet, intervalMs = 250): LogFlusher {
  const buffer: LogLine[] = [];
  let progressTail: string | null = null;
  const flush = (modelIndex?: number) => {
    if (buffer.length === 0) return;
    const lines = buffer.splice(0, buffer.length);
    const idx = modelIndex ?? get().currentModelIndex;
    let tqdmEpoch: number | null = null;
    let tqdmLoss: number | null = null;
    for (const l of lines) {
      const m = l.line.match(TQDM_EPOCH_LOSS_RE);
      if (m) { tqdmEpoch = parseInt(m[1]); tqdmLoss = parseFloat(m[3]); }
    }
    set((s) => {
      const merged = mergeLogLines(s.log, lines, progressTail);
      progressTail = merged.progressTail;
      return {
        log: merged.log,
        models:
          tqdmEpoch !== null
            ? s.models.map((m, j) =>
                j === idx
                  ? {
                      ...m,
                      // tqdm's epoch is 0-based and a flush can land AFTER
                      // recordEpoch's 1-based completed count — Math.max
                      // keeps it from dragging the final "5/5" back to "4/5".
                      epoch: Math.max(m.epoch, tqdmEpoch as number),
                      loss: tqdmLoss ?? m.loss,
                    }
                  : m,
              )
            : s.models,
      };
    });
  };
  const timer = setInterval(() => flush(), intervalMs);
  return {
    push: (raw, progress = false) => {
      const l = normalizeLogLine(raw, progress);
      if (l.line.trim()) buffer.push(l);
    },
    flush,
    stop: () => {
      clearInterval(timer);
      flush();
    },
  };
}

// ── Types ─────────────────────────────────────────────────────────

export type ModelType =
  | "single_animal"
  | "top_down"
  | "bottom_up"
  | "top_down_id"
  | "bottom_up_id"
  /** A box detector alone (sleap-nn `bbox_centernet` / `bbox_ssd`): boxes, no poses. */
  | "bbox"
  /** sleap-nn's `topdown_bbox_*`: a box detector, then a centered-instance model on each box. */
  | "top_down_bbox"
  /** A box detector, then a multi-class top-down (poses + identity) model on each box. */
  | "top_down_bbox_id"
  /** sleap-nn's `embedding` (re-ID) model: an appearance vector per instance crop, for appearance tracking (lib/embeddingModel.ts). */
  | "embedding"
  /**
   * A centroid model alone: one point per animal (its anchor node, or its
   * center). For a 1-node skeleton (a pellet) that point is the pose. Offered
   * only when training several skeletons (see skeletonTrainingQueue.ts).
   */
  | "centroid";

/** The model types that train a box detector (and so need sleap-nn >= 0.3.5). */
export function isBboxModelType(modelType: ModelType): boolean {
  return modelType === "bbox" || isBoxPairModelType(modelType);
}

/**
 * The two-stage box pipelines: a box detector, then a crop model (slot
 * "centered_instance": a centered-instance model, or a multi-class top-down
 * one for `top_down_bbox_id`) on each detected box.
 */
export function isBoxPairModelType(modelType: ModelType): boolean {
  return modelType === "top_down_bbox" || modelType === "top_down_bbox_id";
}

/** How a top-down crop model centers its training crops (`confmaps.centroid_method`). */
export type CentroidMethod = "center_of_mass" | "bbox_center" | "geometric_median" | "anchor";

/** Where box models read their ground-truth boxes (`data_config.bbox_source`). */
export type BboxSource = "auto" | "bboxes" | "instances" | "masks";

/** Metrics a box detector can select its best checkpoint on (sleap-nn `_BBOX_SELECT_METRICS` + `val_loss`). */
export type BboxSelectMetric = "bbox_mAP" | "bbox_AP50" | "bbox_AP75" | "bbox_AR" | "bbox_f1" | "val_loss";

/** How a box crop is made square (`data_config.preprocessing.crop_bbox_aspect`). */
export type CropBboxAspect = "square" | "letterbox" | "stretch";

/**
 * Box settings a `top_down_bbox` detector and its centered-instance model must
 * share: sleap-nn derives the instance model's training boxes the same way as
 * the detector's ground truth, so the pair should be trained with the same
 * values (see `crop_mode` in sleap_nn/config/data_config.py). Editing one in
 * a top-down-box pipeline sets it on both configs.
 */
export const SHARED_BBOX_HYPERPARAMS = ["bboxSource", "bboxPadding", "prompts"] as const;

export type Backbone = "unet" | "convnext" | "swint" | "pretrained" | "dinov2_windowed";

/** Size variant of a ConvNeXt/SwinT backbone — sleap-nn's `model_type`.
 *  ConvNeXt has all four; SwinT has no "large". */
export type BackboneSize = "tiny" | "small" | "base" | "large";

export const BACKBONE_SIZES: Record<"convnext" | "swint", BackboneSize[]> = {
  convnext: ["tiny", "small", "base", "large"],
  swint: ["tiny", "small", "base"],
};

/** torchvision ImageNet weight names sleap-nn accepts for
 *  `backbone_config.<convnext|swint>.pre_trained_weights`, by size. */
const PRETRAINED_WEIGHT_NAMES: Record<"convnext" | "swint", Partial<Record<BackboneSize, string>>> = {
  convnext: {
    tiny: "ConvNeXt_Tiny_Weights",
    small: "ConvNeXt_Small_Weights",
    base: "ConvNeXt_Base_Weights",
    large: "ConvNeXt_Large_Weights",
  },
  swint: {
    tiny: "Swin_T_Weights",
    small: "Swin_S_Weights",
    base: "Swin_B_Weights",
  },
};

/** Clamp a size to one the backbone supports (SwinT has no "large"). */
export function resolveBackboneSize(backbone: "convnext" | "swint", size: BackboneSize): BackboneSize {
  return BACKBONE_SIZES[backbone].includes(size) ? size : "tiny";
}

/** Defaults for a fresh UNet block (switching to UNet on a config that
 *  shipped as ConvNeXt/SwinT) — the medium-RF baseline profile's values.
 *  sleap-nn's own UNetConfig defaults differ (e.g. output_stride 1, which
 *  would decode at full resolution), so every key is spelled out. */
const UNET_BLOCK_DEFAULTS = {
  in_channels: 1,
  kernel_size: 3,
  filters: 16,
  filters_rate: 2.0,
  max_stride: 16,
  stem_stride: null,
  middle_block: true,
  up_interpolate: true,
  stacks: 1,
  convs_per_block: 2,
  output_stride: 2,
};

/** UI-level data-pipeline choice; maps to sleap-nn's `data_config.data_pipeline_fw`. */
export type DataPipeline = "stream" | "memory" | "disk";

/** UI-level color-conversion choice; maps to sleap-nn's `data_config.preprocessing.{ensure_rgb,ensure_grayscale}`. */
export type ColorMode = "auto" | "rgb" | "grayscale";

/**
 * UI enum → sleap-nn `data_pipeline_fw` value. One-directional only — never
 * read back out of an uploaded config; see the "machine-specific settings"
 * comment in `parseYamlConfig` (dataPipeline is treated the same as
 * accelerator/numDevices/dataloaderWorkers: always a fresh default).
 */
const DATA_PIPELINE_FW: Record<DataPipeline, string> = {
  stream: "torch_dataset",
  memory: "torch_dataset_cache_img_memory",
  disk: "torch_dataset_cache_img_disk",
};

export interface TrainingConfig {
  // Model
  modelType: ModelType;
  configs: ConfigFile[];

  // Data
  trainingLabelsPath: string;
  validationLabelsPath: string;
}

/** Per-config hyperparameters parsed from YAML */
export interface ConfigHyperparams {
  backbone: Backbone | "";
  maxEpochs: number;
  batchSize: number;
  learningRate: number;
  runName: string;
  useWandb: boolean;
  wandbEntity: string;
  wandbProject: string;
  // Layer 1 quick-tune params
  validationFraction: number;
  overfitMode: boolean;
  earlyStoppingPatience: number;
  sigma: number;
  scale: number;
  // Model — backbone
  stemStride: number | null;
  /** A fixed max stride (the default, as in SLEAP), or `null` = Auto
   *  (opt-in: live-recomputed from the loaded project's instance sizes,
   *  see recommendMaxStride in modelStats.ts). */
  maxStride: number | null;
  filters: number;
  filtersRate: number;
  middleBlock: boolean;
  upInterpolate: boolean;
  /** ConvNeXt/SwinT size variant (sleap-nn `model_type`); ignored for UNet. */
  backboneSize: BackboneSize;
  /** ConvNeXt/SwinT: initialize the encoder from torchvision's ImageNet
   *  weights (sleap-nn `pre_trained_weights`); ignored for UNet. */
  pretrainedWeights: boolean;
  /** Pretrained (HuggingFace / timm) and DINOv2 windowed backbones, sleap-nn
   *  >= 0.4: the `pretrained` / `dinov2_windowed` block and the encoder LR
   *  keys (see lib/vitBackbone.ts); ignored for the other backbones. */
  vit: VitSettings;
  /** Spatial keypoint prompts of a box-crop centered-instance model, and the
   *  DETR detector's keypoints that feed them (sleap-nn >= 0.4.0a3; see
   *  lib/spatialPrompts.ts). Shared by a top-down-box pair. */
  prompts: PromptSettings;
  /** NVFP4 quantization-aware training, `trainer_config.qat` (sleap-nn >= 0.4.0a3; lib/qat.ts). */
  qat: QatSettings;
  /** The re-ID `embedding` model's head, objective, identity and crop settings (sleap-nn >= 0.3.4;
   *  lib/embeddingModel.ts). Written only to an embedding config. */
  embedding: EmbeddingSettings;
  /** A centered-instance model's experimental heads: ProbPose, cosine, ImCorr, chirality
   *  (sleap-nn >= 0.4.0a1–a3; lib/cropHeadExtras.ts). The SimCC decoder lives in `vit.decoder`. */
  cropExtras: CropHeadExtras;
  // Model — head
  outputStride: number;
  anchorPart: string | null;
  /**
   * `confmaps.centroid_method`: what a crop model's training crops are
   * centered on (`null` = sleap-nn's default: the anchor part if set, else the
   * center of mass). A box pair's crop model always uses `bbox_center`, the
   * center inference crops around (see `syncBoxPairCrops`).
   */
  centroidMethod: CentroidMethod | null;
  // Loss weights (per sub-head, only used by multi-head model types)
  confmapsLossWeight: number;
  pafsLossWeight: number;
  classLossWeight: number;
  // Sub-head params (PyQt "Sigma for Edges" etc.). Written only to configs
  // that have the sub-head: `pafs` (bottom-up), `class_maps` (bottom-up ID),
  // `class_vectors` (top-down ID). Sigma/Output Stride above cover `confmaps`.
  pafsSigma: number;
  pafsOutputStride: number;
  classMapsSigma: number;
  classMapsOutputStride: number;
  classVectorsFcLayers: number;
  classVectorsFcUnits: number;
  classVectorsGlobalPool: boolean;
  // Augmentation — individual controls (PyQt model)
  rotationPreset: "off" | "15" | "180" | "custom";
  rotationCustomAngle: number;
  scaleEnabled: boolean;
  scaleMin: number;
  scaleMax: number;
  uniformNoiseEnabled: boolean;
  uniformNoiseMin: number;
  uniformNoiseMax: number;
  gaussianNoiseEnabled: boolean;
  gaussianNoiseMean: number;
  gaussianNoiseStd: number;
  contrastEnabled: boolean;
  contrastMin: number;
  contrastMax: number;
  brightnessEnabled: boolean;
  brightnessMin: number;
  brightnessMax: number;
  /** Left/right mirror augmentation (sleap-nn >= 0.3.0 `geometric.flip_p`);
   *  symmetric nodes are swapped using the skeleton's symmetries. */
  flipEnabled: boolean;
  flipProbability: number;
  // Data
  cropSize: number | null;
  randomSeed: number | null;
  /** sleap-nn `data_config.use_negative_frames` (PyQt "Use Negative Frames"). */
  useNegativeFrames: boolean;
  /** sleap-nn `data_config.negative_loss_weight` (PyQt "Negative Loss Weight"); must be > 0. */
  negativeLossWeight: number;
  // Optimization
  optimizerName: "Adam" | "AdamW";
  /** `trainer_config.train_steps_per_epoch`; `null` = one pass over the
   *  training data, or `minTrainStepsPerEpoch` if that's larger. */
  trainStepsPerEpoch: number | null;
  minTrainStepsPerEpoch: number;
  stopOnPlateau: boolean;
  plateauMinDelta: number;
  onlineMining: boolean;
  minHardKeypoints: number;
  maxHardKeypoints: number | null;
  hardToEasyRatio: number;
  lossScale: number;
  // LR scheduler (trainer_config.lr_scheduler — only the selected type's
  // sub-config is ever written; the other three are nulled)
  lrSchedulerType: "reduce_lr_on_plateau" | "step_lr" | "cosine_annealing_warmup" | "linear_warmup_linear_decay" | "none";
  stepLRStepSize: number;
  stepLRGamma: number;
  reduceLRThreshold: number;
  reduceLRThresholdMode: "rel" | "abs";
  reduceLRCooldown: number;
  reduceLRPatience: number;
  reduceLRFactor: number;
  reduceLRMinLR: number;
  cosineWarmupEpochs: number;
  cosineWarmupStartLR: number;
  cosineEtaMin: number;
  linearWarmupEpochs: number;
  linearWarmupStartLR: number;
  linearEndLR: number;
  trainingMode: "reuse_config" | "resume" | "finetune";
  accelerator: "auto" | "cuda" | "mps" | "cpu";
  /** Multi-GPU distribution strategy; only meaningful when numDevices > 1. */
  trainerStrategy: "auto" | "ddp" | "fsdp";
  // Performance
  dataPipeline: DataPipeline;
  dataloaderWorkers: number;
  numDevices: number | "auto";
  /** `trainer_config.trainer_device_indices`: which GPUs to train on (e.g.
   *  `[1]`). Overrides `numDevices`; `null` = start from device 0. */
  deviceIndices: number[] | null;
  // Output — checkpoint saving
  saveBestModel: boolean;
  saveLastModel: boolean;
  saveTopKCount: number;
  checkpointMonitor: string;
  checkpointMode: "min" | "max";
  // Output — visualization
  visualizePredictions: boolean;
  keepVizImages: boolean;
  // Data — color conversion
  colorMode: ColorMode;
  // Epoch-end evaluation (distinct from the regular per-epoch validation loop)
  evalEnabled: boolean;
  evalFrequency: number;
  evalOksStddev: number;
  evalOksScale: number | null;
  evalMatchThreshold: number;
  // W&B extras (entity/project are above, near useWandb)
  wandbUploadViz: boolean;
  wandbPrevRunId: string;
  wandbGroup: string;
  // "offline" logs to local disk only (no network/login); sync later with `wandb sync`.
  wandbMode: "online" | "offline";
  wandbApiKey: string;
  // Bounding boxes (sleap-nn >= 0.3.5). Written only to configs that use them:
  // a box detector head, or a centered-instance head with box crops.
  /** `data_config.bbox_source`: user boxes, boxes around poses, or mask extents ("auto" = first that exists). */
  bboxSource: BboxSource;
  /** `data_config.bbox_padding`: pixels added to boxes derived from poses or masks. */
  bboxPadding: number;
  /** `preprocessing.crop_mode`: "bbox" crops each animal to its box and resizes it. */
  cropMode: "fixed" | "bbox";
  cropBboxAspect: CropBboxAspect;
  /** `preprocessing.crop_bbox_padding`: margin on each side, as a fraction of the box's longest side. */
  cropBboxPadding: number;
  /** `preprocessing.crop_bbox_min_size`: smallest crop window side in pixels (`null` = set at training time). */
  cropBboxMinSize: number | null;
  // DETR box detectors (`bbox_detr`, sleap-nn 0.4). Written only to DETR configs.
  /** `preprocessing.max_height` / `max_width`: the DETR input size (frames are fitted to it). */
  maxHeight: number | null;
  maxWidth: number | null;
  /** `preprocessing.resize_mode`: letterbox keeps proportions; squash stretches (imported RF-DETR weights). */
  resizeMode: "letterbox" | "squash";
  /** `bbox_detr.detr.num_queries` (and `num_select`): detections the decoder proposes per frame. */
  detrNumQueries: number | null;
  /** `bbox_detr.detr.dec_layers`. */
  detrDecLayers: number | null;
  /** `model_config.init_from.path`: start from another DETR model (e.g. an imported RF-DETR checkpoint). */
  initFromPath: string | null;
  /** `model_config.init_from.node_map`: new class → source class it starts from. */
  initFromNodeMap: Record<string, string> | null;
  // Box detector training options (sleap-nn 0.4). Written only to detector configs.
  /** Zoom-out augmentation (`augmentation_config.detr.zoom_out_*`): shrink the frame onto a canvas so animals appear smaller. CenterNet, SSD and DETR. */
  zoomOutEnabled: boolean;
  zoomOutP: number;
  zoomOutMin: number;
  zoomOutMax: number;
  /** What fills the canvas around a zoomed-out frame: zeros, or other parts of the frame (more animals per sample). */
  zoomOutCanvas: "zero" | "frame";
  /** DETR's own augmentation (`augmentation_config.detr.crop_p`, `flip_p`, `multi_scale`). */
  detrCropP: number;
  detrFlipP: number;
  detrMultiScale: boolean;
  /** `data_config.val_negative_frames`: also validate on frames marked empty (detectors only, experimental). */
  valNegativeFrames: boolean;
  /**
   * `trainer_config.eval.select_metric` for a detector: which metric picks
   * `best.ckpt` and drives early stopping. `null` = sleap-nn's default (box mAP
   * when evaluation is on, else the validation loss).
   */
  bboxSelectMetric: BboxSelectMetric | null;
  /** DETR: `data_config.ignore_box_category`, the box category that marks ignore regions (experimental). */
  ignoreBoxCategory: string | null;
  /** DETR: `data_config.ignore_box_min_cover`, how much of a predicted box must lie in an ignore box to be ignored. */
  ignoreBoxMinCover: number;
}

/**
 * Intensity augmentation ranges, as sleap-nn's IntensityConfig defaults them
 * (and legacy SLEAP's profiles): noise is a fraction of full intensity (0–1,
 * sleap-nn multiplies by 255); contrast and brightness are factors, 1 meaning
 * unchanged. Used for a new config and for a loaded one missing a field.
 */
export const INTENSITY_DEFAULTS = {
  uniformNoiseMin: 0.0,
  uniformNoiseMax: 0.04,
  gaussianNoiseMean: 0.0,
  gaussianNoiseStd: 0.02,
  contrastMin: 0.9,
  contrastMax: 1.1,
  brightnessMin: 0.9,
  brightnessMax: 1.1,
};

export const defaultHyperparams: ConfigHyperparams = {
  backbone: "",
  maxEpochs: 100,
  batchSize: 4,
  learningRate: 0.0001,
  runName: "",
  useWandb: false,
  wandbEntity: "",
  wandbProject: "",
  validationFraction: 0.1,
  overfitMode: false,
  earlyStoppingPatience: 10,
  sigma: 5.0,
  scale: 1.0,
  stemStride: null,
  maxStride: 16,
  filters: 16,
  filtersRate: 2.0,
  middleBlock: true,
  upInterpolate: true,
  backboneSize: "tiny",
  pretrainedWeights: true,
  vit: DEFAULT_VIT_SETTINGS,
  prompts: DEFAULT_PROMPT_SETTINGS,
  qat: DEFAULT_QAT_SETTINGS,
  embedding: DEFAULT_EMBEDDING_SETTINGS,
  cropExtras: DEFAULT_CROP_HEAD_EXTRAS,
  outputStride: 2,
  anchorPart: null,
  centroidMethod: null,
  confmapsLossWeight: 1.0,
  pafsLossWeight: 1.0,
  classLossWeight: 1.0,
  // The bundled profiles' values (bottom-up, bottom-up ID, top-down ID), so
  // applying these defaults to a profile leaves its sub-heads as shipped.
  pafsSigma: 75.0,
  pafsOutputStride: 8,
  classMapsSigma: 50.0,
  classMapsOutputStride: 4,
  classVectorsFcLayers: 3,
  classVectorsFcUnits: 64,
  classVectorsGlobalPool: true,
  rotationPreset: "180",
  rotationCustomAngle: 45,
  scaleEnabled: false,
  scaleMin: 0.9,
  scaleMax: 1.1,
  uniformNoiseEnabled: false,
  gaussianNoiseEnabled: false,
  contrastEnabled: false,
  brightnessEnabled: false,
  ...INTENSITY_DEFAULTS,
  flipEnabled: false,
  flipProbability: 0.5,
  cropSize: null,
  randomSeed: null,
  useNegativeFrames: false,
  negativeLossWeight: 1.0,
  optimizerName: "Adam",
  trainStepsPerEpoch: null,
  minTrainStepsPerEpoch: 200,
  stopOnPlateau: true,
  plateauMinDelta: 1e-08,
  onlineMining: false,
  minHardKeypoints: 2,
  maxHardKeypoints: null,
  hardToEasyRatio: 2.0,
  lossScale: 5.0,
  // Matches the reduce_lr_on_plateau values already baked into every checked-in
  // baseline YAML preset (see src/assets/training_profiles/*.yaml), so picking
  // a preset and never touching this control keeps today's behavior unchanged.
  lrSchedulerType: "reduce_lr_on_plateau",
  stepLRStepSize: 10,
  stepLRGamma: 0.1,
  reduceLRThreshold: 1e-6,
  reduceLRThresholdMode: "abs",
  reduceLRCooldown: 3,
  reduceLRPatience: 5,
  reduceLRFactor: 0.5,
  reduceLRMinLR: 1e-8,
  cosineWarmupEpochs: 5,
  cosineWarmupStartLR: 0.0,
  cosineEtaMin: 0.0,
  linearWarmupEpochs: 5,
  linearWarmupStartLR: 0.0,
  linearEndLR: 0.0,
  trainingMode: "reuse_config",
  accelerator: "auto",
  trainerStrategy: "auto",
  dataPipeline: "memory",
  dataloaderWorkers: 2,
  numDevices: "auto",
  deviceIndices: null,
  saveBestModel: true,
  saveLastModel: false,
  saveTopKCount: 1,
  checkpointMonitor: "val/loss",
  checkpointMode: "min",
  // Deliberately true (sleap-nn's own defaults are both false): this is what
  // actually makes the app's own epoch-viz-scrubber feature work out of the
  // box — see the `keep_viz`/`visualize_preds_during_training` comment in
  // applyHyperparamsToYaml below for why they must go together.
  visualizePredictions: true,
  keepVizImages: true,
  colorMode: "auto",
  evalEnabled: false,
  evalFrequency: 1,
  evalOksStddev: 0.025,
  evalOksScale: null,
  evalMatchThreshold: 50.0,
  wandbUploadViz: false,
  wandbPrevRunId: "",
  wandbGroup: "",
  wandbMode: "online",
  wandbApiKey: "",
  bboxSource: "auto",
  bboxPadding: 0,
  cropMode: "fixed",
  cropBboxAspect: "square",
  cropBboxPadding: 0.1,
  cropBboxMinSize: null,
  maxHeight: null,
  maxWidth: null,
  resizeMode: "letterbox",
  detrNumQueries: null,
  detrDecLayers: null,
  initFromPath: null,
  initFromNodeMap: null,
  zoomOutEnabled: false,
  zoomOutP: 0.5,
  zoomOutMin: 0.4,
  zoomOutMax: 1.0,
  zoomOutCanvas: "zero",
  detrCropP: 0.5,
  detrFlipP: 0.5,
  detrMultiScale: true,
  valNegativeFrames: false,
  bboxSelectMetric: null,
  ignoreBoxCategory: null,
  ignoreBoxMinCover: 0.5,
};

export interface ConfigFile {
  filename: string;
  content: string; // raw YAML text
  modelType: string; // parsed from head_configs (e.g., "centroid")
  slot: string; // which slot this fills (e.g., "centroid", "centered_instance", "config")
  hyperparams: ConfigHyperparams; // per-config hyperparameters
  /**
   * Snapshot of `hyperparams` as the config was loaded/imported. Powers the
   * "modified" indicators (diff against this) and Reset, which restores to these
   * as-loaded values — not the global `defaultHyperparams`.
   */
  originalHyperparams: ConfigHyperparams;
  hasTrainedModel: boolean; // true if config has a non-empty run_name (trained model exists)
  /** Absolute path to this config's source run's checkpoint file, for Resume/Fine-tune. `null` for a baseline profile or a manually-browsed file (no known run directory). */
  checkpointPath: string | null;
  /**
   * "Use a trained model (don't retrain)" for this stage — PyQt's per-tab
   * "Reuse model" option. Present = checked; the stage is skipped in
   * training and `reuse.model` goes into post-training inference instead.
   * See lib/reuseTrainedModel.ts.
   */
  reuse?: ReuseSelection | null;
}

export interface RemoteTrainingOptions {
  remote: true;
  workerId: string;
  /**
   * "worker-file" points at a path already on the worker's filesystem (the
   * original, pre-PR3 behavior — still TrainingPanel's only option until
   * PR3b adds the "this window" picker). "window" sends this window's own
   * labels — unsaved edits included — built by `buildRemoteLabelsPayload`,
   * selectively embedding a hidden video's labeled frames so training still
   * has pixels to learn from (see remoteVisibility.ts/remoteLabelsPayload.ts).
   */
  labelsSource: "window" | "worker-file";
  /** labelsSource: "worker-file" — the path on the worker. */
  workerLabelsPath?: string;
  /** labelsSource: "worker-file" — true when the worker file is known to be SLP 3.0. */
  isSlp3Labels?: boolean;
  /**
   * labelsSource: "window" — precomputed visibility (e.g. already known from
   * PR3b's data-summary UI). Computed on demand via `checkVideoVisibility`
   * when omitted.
   */
  visibility?: VideoVisibility[];
  /** labelsSource: "window" — also embed "frames to predict" pixels (suggestions) so post-training inference can cover a hidden video too. */
  embedFramesToPredict?: boolean;
  /** "window" runs: the worker folder for models + predictions (`spec.output_dir`). */
  outputDir?: string;
  valLabelsPath?: string;
  /** Post-training inference target ("nothing"/absent = skip). Run as a separate track job once all models train. */
  inferenceTarget?: string;
  sampleCount?: number;
  skipUserLabeled?: boolean;
  existingPredictions?: "clear_all" | "replace" | "keep";
  /** Max instances and overlap filtering for the post-training inference. */
  postInference?: PostTrainingInferenceSettings;
  /** Explicit user override to allow a 5–50 MB inline upload over a relayed iroh path. */
  allowRelayedOverride?: boolean;
  /** One target's run of a queue ("window" labels only); see skeletonTrainingQueue.ts. */
  targetRun?: TargetRun;
}

export interface RelayBlockedUpload {
  workerId: string;
  workerLabel: string;
  decision: Exclude<RelayTransferDecision, { kind: "allow" }>;
  retryOpts: RemoteTrainingOptions;
}

/**
 * Inference-only settings of the Training window that apply to the inference
 * run after training (PyQt's training dialog has the same two): a cap on
 * instances per frame, and filtering of overlapping instances.
 */
export interface PostTrainingInferenceSettings {
  maxInstances: number | null;
  filterOverlapping: boolean;
  filterMethod: "iou" | "oks";
  filterThreshold: number;
}

export const DEFAULT_POST_TRAINING_INFERENCE: PostTrainingInferenceSettings = {
  maxInstances: null,
  filterOverlapping: false,
  filterMethod: "iou",
  filterThreshold: 0.8,
};

/**
 * Remote post-training inference: the track job the app submits after every
 * model of a remote run trains. Its predictions are NOT merged automatically
 * — `pendingMerge` holds the finished job's result(s) until the user clicks
 * "Fetch & Load" (same rationale as inferenceStore's `pendingRemoteMerge`).
 */
export interface PostTrainingInference {
  status: "running" | "completed" | "error" | "skipped";
  /** Error / skip reason, or the last fetch failure while `pendingMerge` is kept for retry. */
  message: string | null;
  pendingMerge: PendingRemoteMerge | null;
  /** True once the predictions were fetched and merged into the project. */
  merged: boolean;
}

export interface LocalTrainingOptions {
  inferenceTarget?: string;
  sampleCount?: number;
  skipUserLabeled?: boolean;
  existingPredictions?: "clear_all" | "replace" | "keep";
  /** Max instances and overlap filtering for the post-training inference. */
  postInference?: PostTrainingInferenceSettings;
  /** Post-training model export ("none" = don't export). Desktop-only. */
  exportFormat?: "none" | "onnx" | "tensorrt";
  /** Run post-training inference on the exported model (falls back to the checkpoint on failure). */
  useExportedForInference?: boolean;
  /** Max epochs for every model of THIS run only (an AI app's request); the saved configs keep theirs. */
  maxEpochs?: number;
  /** One target's run of a queue (open project only); see skeletonTrainingQueue.ts. */
  targetRun?: TargetRun;
}

/** `config` with every model's max epochs set to `n`, for one run. */
export function withRunMaxEpochs(config: TrainingConfig, n: number | undefined): TrainingConfig {
  if (n === undefined) return config;
  return { ...config, configs: config.configs.map((c) => ({ ...c, hyperparams: { ...c.hyperparams, maxEpochs: n } })) };
}

// Session guard: whether we've already confirmed sleap-nn's [export] extra
// this app session, so a format-selected training run doesn't re-probe before
// every run. Backed by a real presence check now (detectExtras ->
// detect_sleap_nn_extras), so a run only pays for a tool reinstall when the
// extras are genuinely absent. Resets on reload.
let exportSupportEnsured = { onnx: false, tensorrt: false };

export type TrainingStatus = "idle" | "running" | "completed" | "error" | "stopped";

/**
 * True (and toasts why) when the open project uses several different
 * skeletons. Imports lazily, like the other appStore reads in this file.
 */
async function blockedByMultiSkeleton(feature: string): Promise<boolean> {
  const { useAppStore } = await import("@/stores/appStore");
  const { multiSkeletonBlock } = await import("@/lib/multiSkeleton");
  const { labels, skeleton } = useAppStore.getState();
  return multiSkeletonBlock(labels, feature, { active: skeleton }) !== null;
}

export interface EpochSample {
  epoch: number;
  trainLoss: number | null;
  valLoss: number | null;
  /** A box detector's loss terms and `eval/val/bbox_*` metrics this epoch (lib/boxMonitor.ts). */
  box?: Record<string, number>;
}

export interface BatchSample {
  globalBatch: number;
  loss: number;
}

export interface BatchInput {
  epoch: number;
  batch: number;
  loss: number;
}

export interface RuntimeMetrics {
  meanEpochTimeSec: number | null;
  etaNext10Min: number | null;
  epochsInPlateau: number;
  inPlateau: boolean;
  bestValEpoch: number | null;
}

export function emptyMetrics(): RuntimeMetrics {
  return { meanEpochTimeSec: null, etaNext10Min: null, epochsInPlateau: 0, inPlateau: false, bestValEpoch: null };
}

/** The run `error` that marks a user Cancel. Local and remote runs both end
 *  "unsuccessfully" when cancelled; this is how they tell it apart from a
 *  real failure. */
export const TRAINING_CANCELLED = "Training cancelled";

export interface ModelProgress {
  label: string;
  epoch: number;
  maxEpochs: number;
  loss: number | null;
  valLoss: number | null;
  bestValLoss: number | null;
  /** "cancelled": the user's Cancel stopped this model mid-run (not a failure). */
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  epochSamples: EpochSample[];
  batchSamples: BatchSample[];
  epochSize: number;        // batches-per-epoch (learned: max seen last_batch+1); PyQt parity
  lastBatchNumber: number;  // most recent batch index seen this epoch
  metrics: RuntimeMetrics;
  epochStartedAt: number | null;
  plateauPatience: number | null;
  plateauMinDelta: number | null;
  /** Local-training-only filesystem run dir (`${modelDir}/${runName}`); null for remote / not-yet-started. */
  runDir: string | null;
}

/**
 * A freshly-started model's progress state, before any epoch/batch has been
 * recorded. Shared by `startTraining` (one per config slot, below) and
 * `jobStream.ts`'s `initialJobStream` (one per watched remote job, for the
 * Connect window's per-job viewer — PR4a §4a.5) so both start from exactly
 * the same shape.
 */
export function emptyModelProgress(label: string, maxEpochs = 100): ModelProgress {
  return {
    label,
    epoch: 0,
    maxEpochs,
    loss: null,
    valLoss: null,
    bestValLoss: null,
    status: "pending",
    epochSamples: [],
    batchSamples: [],
    epochSize: 1,
    lastBatchNumber: 0,
    metrics: emptyMetrics(),
    epochStartedAt: null,
    plateauPatience: null,
    plateauMinDelta: null,
    runDir: null,
  };
}

interface TrainingState {
  // Config
  config: TrainingConfig;

  // Status
  status: TrainingStatus;
  error: string | null;
  /** Recent stderr lines from a failed sleap-nn run, forwarded so the training
   *  window can show the actual error output (mirrors inferenceStore.stderrTail).
   *  Empty while healthy / running. */
  stderrTail: string[];
  startedAt: number | null;
  _stopRequested: boolean;
  _isRemote: boolean;
  /** The remote run's id (every job of it, training and post-training
   *  inference, shares it), so Stop Early / Cancel end exactly this run. */
  _remoteRunId: string | null;

  // Progress
  models: ModelProgress[];
  currentModelIndex: number;
  wandbUrl: string | null;
  modelOutputDirs: string[];
  /** The whole pipeline a local run ended with — newly trained models plus any reused ones, in pipeline order (what Export Model… exports). */
  pipelineModelDirs: string[];
  /** Where Export Model… writes that pipeline: this project's `models/exported` (a reused model may live in another project's folder). */
  pipelineExportDir: string | null;
  log: string[]; // single shared log for all models
  /** Remote `labels_url` download progress on the worker before epochs begin. */
  remoteDownload: RemoteDownloadProgress | null;
  /** Set when a > 5 MB inline upload was blocked on a settled relayed iroh path. */
  relayBlockedUpload: RelayBlockedUpload | null;
  /** Remote runs only; `null` when not requested / not reached. */
  postTrainingInference: PostTrainingInference | null;

  /**
   * Bumped on every `reset()`. `TrainingPanel`'s baseline-autoload effect keys
   * off `config.modelType` alone, so a `reset()` that lands back on the SAME
   * model type (e.g. "Train Again" after a Top-Down run) wouldn't otherwise
   * re-fire and refill `config.configs` — this gives that effect a signal
   * that's independent of whether `modelType` actually changed.
   */
  resetSeq: number;

  /** The last dry run (local only), or null when none has run since a reset. */
  dryRun: DryRunState | null;

  /** A multi-skeleton project's queue (one run per skeleton), or null for a single run. */
  skeletonQueue: SkeletonQueueState | null;

  /**
   * Several skeletons: each skeleton's own settings, by skeleton tag. The
   * skeleton in `settingsSkeleton` is the one the panel shows: its live
   * settings are `config` (its entry here is refreshed on switching away).
   * Session state, not saved with the project.
   */
  skeletonSettings: Record<string, SkeletonTrainingSettings>;
  /** Tag of the skeleton whose settings `config` holds, or null (one skeleton). */
  settingsSkeleton: string | null;
  /** Training order (skeleton tags), top to bottom; set at training time, not saved. */
  skeletonOrder: string[];

  // Actions
  setConfig: <K extends keyof TrainingConfig>(key: K, value: TrainingConfig[K]) => void;
  updateConfigHyperparams: (slot: string, updates: Partial<ConfigHyperparams>) => void;
  /** Restore ALL of a config's hyperparameters to its as-loaded baseline. */
  resetConfigHyperparams: (slot: string) => void;
  updateConfigCheckpointPath: (slot: string, path: string | null) => void;
  /** Check/uncheck "Use a trained model" for a slot (`null` = train it), or pick its model. */
  setConfigReuse: (slot: string, reuse: ReuseSelection | null) => void;
  addConfigFile: (file: ConfigFile) => void;
  removeConfigFile: (slot: string) => void;
  parseYamlConfig: (yamlText: string, filename: string, slot: string, checkpointPath?: string | null) => ConfigFile | null;
  reset: () => void;
  clearRelayBlockedUpload: () => void;
  startTraining: (opts?: RemoteTrainingOptions | LocalTrainingOptions) => Promise<void>;
  /**
   * Train each skeleton of a multi-skeleton project in turn: one
   * `startTraining` run per entry of `runs`, with `opts` (post-training
   * inference off). Stops at the first run that fails or is cancelled, or
   * after a run whose Stop Early chose "Stop the queue".
   */
  /**
   * Several skeletons: give every listed skeleton settings of its own (a new
   * 1-node skeleton starts as Centroid Only, any other from the shown
   * skeleton's settings), pick the shown one, and keep the training order.
   */
  syncSkeletonSettings: (entries: readonly SkeletonSettingsEntry[]) => void;
  /** Show (and edit) another skeleton's settings: `config` becomes its. */
  showSkeletonSettings: (tag: string) => void;
  /** Replace one skeleton's settings (the shown one's go to `config`). */
  patchSkeletonConfig: (tag: string, config: TrainingConfig) => void;
  setSkeletonOrder: (order: string[]) => void;
  /** The box row's classes (null: every drawn category). */
  setTargetCategories: (tag: string, categories: string[] | null) => void;
  /** A skeleton row's Re-ID run on or off (on: its settings start as the Re-ID preset). */
  setTargetReid: (tag: string, on: boolean) => void;
  startSkeletonQueue: (
    runs: TargetRun[],
    opts?: Omit<RemoteTrainingOptions, "targetRun"> | Omit<LocalTrainingOptions, "targetRun">,
  ) => Promise<void>;
  /**
   * Stop Early: gracefully stop the model training now (keep its best
   * checkpoint and evaluate it). With `stopQueue` during a skeleton queue,
   * no further skeleton starts after this run.
   */
  stopTraining: (opts?: { stopQueue?: boolean }) => Promise<void>;
  cancelTraining: () => Promise<void>;
  /**
   * Check the current configs locally with `sleap-nn train --dry-run` before
   * committing to a long run: setup plus one training and one validation batch
   * per config, nothing written. Desktop only; never touches `status`.
   */
  startDryRun: () => Promise<void>;
  cancelDryRun: () => Promise<void>;
  clearDryRun: () => void;
  recordEpoch: (modelIndex: number, sample: EpochSample) => void;
  /** Replace the train loss already recorded for `epoch` of model `modelIndex`. */
  setEpochTrainLoss: (modelIndex: number, epoch: number, trainLoss: number) => void;
  recordBatch: (modelIndex: number, sample: BatchInput) => void;
  recordBatches: (modelIndex: number, samples: BatchInput[]) => void;
  markEpochBegin: (modelIndex: number, epoch: number) => void;
  /** Route one remote job's structured telemetry into model `modelIndex`'s monitor state. */
  applyRemoteTelemetry: (modelIndex: number, telemetry: JobTelemetry) => void;
  /** Fetch & merge the remote post-training inference predictions (explicit user action). */
  fetchAndLoadPostTrainingPredictions: () => Promise<void>;
}

// ── Config slot helpers ───────────────────────────────────────────

/** Get required config slots for a model type */
export function getConfigSlots(modelType: ModelType): string[] {
  return configSlotsFor(modelType);
}

/** Get display label for a config slot */
export function getSlotLabel(slot: string, modelType?: ModelType): string {
  switch (slot) {
    case "centroid": return "Centroid Config";
    case "centered_instance":
      return modelType === "top_down_id" || modelType === "top_down_bbox_id"
        ? "Multi-Class Top-Down Config"
        : "Centered Instance Config";
    case "bbox": return "Box Detector Config";
    default: return "Config";
  }
}

/**
 * Count of frames with a user instance or marked negative — the JS
 * equivalent of sleap-io's `Labels.user_labeled_frames` (which includes
 * negative/background frames as trainable data, not just positively-labeled
 * ones). With `includeBoxes`, a frame with a user-drawn bounding box counts
 * too: that's what a box detector trains on (sleap-nn counts a detector's
 * frames the same way). Used for the `n=` suffix in a default run name and
 * the Training panel's "has labels" checks; `null` with no project loaded.
 *
 * `version` (the app store's `editSeq`) lets a caller that runs on every
 * render reuse the last result until the labels change. Labels are edited in
 * place, so the `labels` reference alone can't tell when to re-count; without
 * a `version` the count is always fresh.
 */
let _userLabeledFramesCache: {
  labels: Labels;
  version: number;
  includeBoxes: boolean;
  result: number;
} | null = null;

export function countUserLabeledFrames(
  labels: Labels | null,
  opts?: { includeBoxes?: boolean; version?: number },
): number | null {
  if (!labels) return null;
  const includeBoxes = !!opts?.includeBoxes;
  const version = opts?.version;
  const c = _userLabeledFramesCache;
  if (
    version !== undefined &&
    c &&
    c.labels === labels &&
    c.version === version &&
    c.includeBoxes === includeBoxes
  ) {
    return c.result;
  }
  const result = labels.labeledFrames.filter(
    (lf) =>
      lf.userInstances.length > 0 ||
      lf.isNegative ||
      (includeBoxes && (lf.bboxes ?? []).some((b) => !b.isPredicted)),
  ).length;
  if (version !== undefined) {
    _userLabeledFramesCache = { labels, version, includeBoxes, result };
  }
  return result;
}

/**
 * Resolves a train job's `run_name` before it's serialized into YAML.
 * `hyperparams.runName` is always blank on a freshly-imported config (see
 * `parseYamlConfig`), and `applyHyperparamsToYaml` only writes `run_name`
 * when it's non-empty — so a remote submission, which has no Hydra
 * CLI-override safety net (the worker runs whatever's baked into
 * `config_contents` verbatim), needs a fresh value resolved BEFORE
 * serializing, or an imported config's stale `run_name` would otherwise
 * ride straight through into the job. Matches legacy SLEAP's
 * `get_timestamp()` + base run name scheme
 * (`sleap/gui/learning/runners.py`). Extracted from `startTraining`'s
 * remote branch (PR5a) so the launcher wizard's worker-file jobs
 * (`launcherSpec.ts`) can resolve the same way against a worker-side
 * `Labels` instead of the open project's.
 */
export function resolveRemoteRunName(
  hp: ConfigHyperparams,
  modelType: string,
  labels: Labels | null,
  opts?: { runTimestamp?: string },
): string {
  if (hp.runName) return hp.runName;
  // A caller building several configs for one submission (a split
  // multi-model pipeline) passes a shared `runTimestamp` so every model's
  // run name carries the exact same timestamp, computed only once for the
  // whole batch — not a fresh one per model (which real time passing
  // between calls could otherwise let drift by a second). The frame count is
  // computed fresh; labels don't change during one submission.
  const runTimestamp = opts?.runTimestamp ?? formatRunTimestamp();
  const userLabeledFrameCount = countUserLabeledFrames(labels, {
    includeBoxes: isBboxHeadKey(modelType),
  });
  return userLabeledFrameCount !== null
    ? `${runTimestamp}.${modelType}.n=${userLabeledFrameCount}`
    : `${runTimestamp}.${modelType}`;
}

/**
 * Resolves `max_stride` when a config leaves it at Auto (`null`) —
 * sleap-nn has no server-side Auto resolution for it (unlike `crop_size`),
 * so it must be resolved client-side from the data's actual instance sizes
 * before the config ever leaves this app. `undefined` when already
 * explicit, or when there's nothing to recommend from (no size stats and
 * not a pretrained backbone, which always uses stride 32 regardless of
 * data). Extracted from `startTraining`'s remote branch (PR5a) — see
 * {@link resolveRemoteRunName}'s doc for why.
 */
export function resolveRemoteMaxStride(
  hp: ConfigHyperparams,
  labels: Labels | null,
): number | undefined {
  if (hp.maxStride != null) return undefined;
  const isPretrainedBackbone = !!hp.backbone && hp.backbone !== "unet";
  const sizeStats = computeInstanceSizeStats(labels);
  if (!sizeStats && !isPretrainedBackbone) return undefined;
  return recommendMaxStride(
    sizeStats?.avgAnimalSize ?? 0,
    sizeStats?.maxBboxDim ?? 0,
    hp.scale,
    hp.backbone,
  );
}

/**
 * The `InferenceConfig` for post-training inference — shared by local runs
 * (run directly) and remote runs (turned into a track job spec). Only the
 * target/model/merge choices come from the training panel; every other
 * inference option is the fixed default post-training inference has always
 * used.
 */
/**
 * The device post-training inference runs on: the accelerator training used,
 * when every config agrees on one, else "auto".
 */
export function postTrainingDevice(configs: readonly ConfigFile[]): InferenceConfig["device"] {
  const accels = new Set(configs.map((c) => c.hyperparams.accelerator));
  return accels.size === 1 ? [...accels][0] : "auto";
}

/**
 * Batch size for post-training inference: the smallest training batch size of
 * the trained models (inference needs less memory than training, so it fits),
 * or 4 without configs.
 */
export function postTrainingBatchSize(configs: readonly ConfigFile[]): number {
  const sizes = configs.map((c) => c.hyperparams.batchSize).filter((n) => Number.isFinite(n) && n > 0);
  return sizes.length > 0 ? Math.min(...sizes) : 4;
}

export function buildPostTrainingInferenceConfig(opts: {
  modelType: ModelType;
  modelPaths: string[];
  /** A target name (see postTrainingTarget.ts), or an explicit frame range (a resolved "Selected clip"). */
  inferenceTarget: string | { start: number; end: number };
  videoIndex: number | "all";
  sampleCount?: number;
  skipUserLabeled?: boolean;
  existingPredictions?: "clear_all" | "replace" | "keep";
  device?: InferenceConfig["device"];
  runtime?: InferenceConfig["runtime"];
  /** Defaults to 4. Local runs pass the trained models' smallest training batch size. */
  batchSize?: number;
  postInference?: PostTrainingInferenceSettings;
}): InferenceConfig {
  const post = opts.postInference ?? DEFAULT_POST_TRAINING_INFERENCE;
  return {
    pipeline: pipelineTypeFor(opts.modelType),
    trackOnly: false,
    modelPaths: opts.modelPaths,
    videoIndex: opts.videoIndex,
    frameRange: opts.inferenceTarget as InferenceConfig["frameRange"],
    sampleCount: opts.sampleCount ?? 20,
    excludeUserLabeled: opts.skipUserLabeled ?? false,
    existingPredictions: opts.existingPredictions ?? "replace",
    batchSize: opts.batchSize ?? 4,
    device: opts.device ?? "auto",
    runtime: opts.runtime ?? "auto",
    maxInstances: post.maxInstances,
    peakThreshold: 0.2,
    // The model's own box NMS default (0.45 for SSD, off for CenterNet).
    bboxNmsIou: null,
    integralRefinement: "auto",
    integralPatchSize: 5,
    nPoints: 10,
    maxEdgeLengthRatio: 0.25,
    distPenaltyWeight: 1.0,
    minLineScores: 0.25,
    tracking: false,
    trackerMethod: "simple",
    similarityMethod: "oks",
    matchingMethod: "hungarian",
    trackingWindowSize: 5,
    maxTracks: null,
    connectSingleBreaks: false,
    robust: 0.95,
    minMatchPoints: 0,
    minNewTrackPoints: 0,
    scoringReduction: "mean",
    trackingTargetInstanceCount: null,
    trackingPreCullToTarget: false,
    trackingPreCullIouThreshold: 0,
    trackingCleanInstanceCount: null,
    trackingCleanIouThreshold: 0,
    ...TRACKER_OPTION_DEFAULTS,
    flowImgScale: 1.0,
    flowWindowSize: 21,
    flowMaxLevels: 3,
    kfTrackFeatures: "centroid",
    kfInitFrameCount: 10,
    kfNodeIndices: [],
    kfResetGapSize: 5,
    ensureChannels: "auto",
    filterOverlapping: post.filterOverlapping,
    filterMethod: post.filterMethod,
    filterThreshold: post.filterThreshold,
    filterMinVisibleNodes: null,
    filterMinVisibleNodeFraction: null,
    filterMinMeanNodeScore: null,
    filterMinInstanceScore: null,
    filterMinCentroidDistance: null,
  };
}

/**
 * Plan the `sleap-nn export` invocation(s) for a post-training export, by
 * `planModelExports` (lib/exportPlan.ts): a box detector + centered-instance
 * pair (`top_down_bbox`) exports as two models, the pose one `--network-only`;
 * a detector + multi-class top-down pair (`top_down_bbox_id`) can't be exported
 * yet (a `problem`); every other pipeline exports in one call.
 */
export function planPostTrainingExports(
  modelType: ModelType,
  pipelinePaths: readonly string[],
  baseOutputDir: string,
  format: import("@/platform/exportArgs").ExportFormat,
  precision: import("@/platform/exportArgs").ExportPrecision = "fp16",
): ExportPlan {
  // Only the head kinds matter to the plan; a box pair's slot order is
  // detector first (getConfigSlots). Any detector head key stands in for "bbox".
  const heads: (string | null)[] = isBoxPairModelType(modelType)
    ? ["bbox_centernet", modelType === "top_down_bbox_id" ? "multi_class_topdown" : "centered_instance"]
    : modelType === "bbox"
      ? ["bbox_centernet"]
      : [];
  return planModelExports(
    pipelinePaths.map((path, i) => ({ path, headKey: heads[i] ?? null })),
    baseOutputDir,
    { format, precision },
  );
}

// ── YAML override helper ─────────────────────────────────────────

/**
 * Keep a top-down pair's `anchorPart` identical. At inference the
 * centered-instance model gets crops centered on the anchor the CENTROID model
 * predicts, while it was trained on crops centered on its OWN `anchor_part` —
 * so the two configs must name the same part, or every crop is off-center
 * relative to training (legacy SLEAP set both from one field; the UI here has
 * one Anchor Part picker, shown from the centered-instance config).
 *
 * `preferSlot`'s value wins when given (an explicit edit, even back to null);
 * otherwise centered_instance's, falling back to centroid's. Returns `configs`
 * itself when there's no pair or it's already in sync. Pure.
 */
/**
 * A top-down-box pair's detector takes the crop model's prompt settings (the
 * detector predicts the prompt nodes). Prompts are only edited on the crop
 * model, so it always wins; `configs` itself when nothing changes.
 */
export function syncBboxPairPrompts(configs: ConfigFile[]): ConfigFile[] {
  const ci = configs.find((c) => c.slot === "centered_instance");
  const det = configs.find((c) => c.slot === "bbox");
  if (!ci || !det || !ci.hyperparams.prompts || det.hyperparams.prompts === ci.hyperparams.prompts) return configs;
  return configs.map((c) => (c === det ? { ...c, hyperparams: { ...c.hyperparams, prompts: ci.hyperparams.prompts } } : c));
}

export function syncTopDownAnchor(configs: ConfigFile[], preferSlot?: string): ConfigFile[] {
  configs = syncBboxPairPrompts(configs);
  const ci = configs.find((c) => c.slot === "centered_instance");
  const ce = configs.find((c) => c.slot === "centroid");
  if (!ci || !ce) return configs;
  const preferred = preferSlot === "centroid" ? ce : preferSlot === "centered_instance" ? ci : null;
  const anchor = preferred
    ? preferred.hyperparams.anchorPart
    : (ci.hyperparams.anchorPart ?? ce.hyperparams.anchorPart);
  if (ci.hyperparams.anchorPart === anchor && ce.hyperparams.anchorPart === anchor) return configs;
  return configs.map((c) =>
    c === ci || c === ce ? { ...c, hyperparams: { ...c.hyperparams, anchorPart: anchor } } : c,
  );
}

/**
 * Keep a box pair's crop model centered the way inference crops: on each
 * detected box's center. sleap-nn's box-topdown guide: a crop model behind a
 * detector is trained with `centroid_method: bbox_center` and no
 * `anchor_part` (with fixed crops, any other centroid trains on crops
 * centered somewhere else than the ones inference feeds it; `predict` warns).
 * Returns `configs` itself when there's nothing to change. Pure.
 */
export function syncBoxPairCrops(modelType: ModelType, configs: ConfigFile[]): ConfigFile[] {
  if (!isBoxPairModelType(modelType)) return configs;
  const ci = configs.find((c) => c.slot === "centered_instance");
  if (!ci || (ci.hyperparams.centroidMethod === "bbox_center" && ci.hyperparams.anchorPart === null)) {
    return configs;
  }
  return configs.map((c) =>
    c === ci ? { ...c, hyperparams: { ...c.hyperparams, centroidMethod: "bbox_center", anchorPart: null } } : c,
  );
}

/** The pair invariants every edit of a pipeline's configs goes through. */
function syncPair(modelType: ModelType, configs: ConfigFile[], preferSlot?: string): ConfigFile[] {
  return syncBoxPairCrops(modelType, applyReusePins(modelType, syncTopDownAnchor(configs, preferSlot)));
}

/** The DETR hyperparams a config holds (defaults when it isn't a DETR detector). */
function parseDetrHyperparams(
  modelConfig: Record<string, unknown>,
  preprocessing: Record<string, unknown>,
  headConfigs: Record<string, unknown>,
): Pick<ConfigHyperparams, "maxHeight" | "maxWidth" | "resizeMode" | "detrNumQueries" | "detrDecLayers" | "initFromPath" | "initFromNodeMap"> {
  const detr = ((headConfigs.bbox_detr as Record<string, unknown> | null | undefined)?.detr ?? null) as Record<string, unknown> | null;
  const initFrom = (modelConfig.init_from ?? null) as Record<string, unknown> | null;
  const nodeMap = initFrom?.node_map;
  const intOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    maxHeight: detr ? intOrNull(preprocessing.max_height) : null,
    maxWidth: detr ? intOrNull(preprocessing.max_width) : null,
    resizeMode: preprocessing.resize_mode === "squash" ? "squash" : "letterbox",
    detrNumQueries: detr ? intOrNull(detr.num_queries) : null,
    detrDecLayers: detr ? intOrNull(detr.dec_layers) : null,
    initFromPath: detr && typeof initFrom?.path === "string" && initFrom.path ? initFrom.path : null,
    initFromNodeMap:
      detr && nodeMap && typeof nodeMap === "object" && !Array.isArray(nodeMap)
        ? Object.fromEntries(Object.entries(nodeMap as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
        : null,
  };
}

const BBOX_SELECT_METRICS: readonly BboxSelectMetric[] = ["bbox_mAP", "bbox_AP50", "bbox_AP75", "bbox_AR", "bbox_f1", "val_loss"];

/** A detector config's training options (defaults for any other config). */
function parseDetectorOptions(
  dataConfig: Record<string, unknown>,
  evalConfig: Record<string, unknown>,
): Pick<ConfigHyperparams, "zoomOutEnabled" | "zoomOutP" | "zoomOutMin" | "zoomOutMax" | "zoomOutCanvas" | "detrCropP" | "detrFlipP" | "detrMultiScale" | "valNegativeFrames" | "bboxSelectMetric"> {
  const aug = (dataConfig.augmentation_config ?? {}) as Record<string, unknown>;
  const detr = (aug.detr ?? {}) as Record<string, unknown>;
  const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
  const zoomP = num(detr.zoom_out_p, 0);
  const select = evalConfig.select_metric;
  return {
    zoomOutEnabled: zoomP > 0,
    zoomOutP: zoomP > 0 ? zoomP : 0.5,
    zoomOutMin: num(detr.zoom_out_min, 0.4),
    zoomOutMax: num(detr.zoom_out_max, 1.0),
    zoomOutCanvas: detr.zoom_out_canvas === "frame" ? "frame" : "zero",
    detrCropP: num(detr.crop_p, 0.5),
    detrFlipP: num(detr.flip_p, 0.5),
    detrMultiScale: detr.multi_scale !== false,
    valNegativeFrames: dataConfig.val_negative_frames === true,
    bboxSelectMetric: BBOX_SELECT_METRICS.includes(select as BboxSelectMetric) ? (select as BboxSelectMetric) : null,
  };
}

/**
 * Write a DETR detector's input size, resize mode, queries, decoder layers and
 * starting model. The DETR augmentation's crop branch follows the input size
 * (sleap-nn's config generator rule).
 */
function writeDetrHyperparams(
  hp: ConfigHyperparams,
  model: Record<string, unknown>,
  preprocessing: Record<string, unknown>,
  data: Record<string, unknown>,
  head: Record<string, unknown>,
): void {
  if (hp.maxHeight != null) preprocessing.max_height = hp.maxHeight;
  if (hp.maxWidth != null) preprocessing.max_width = hp.maxWidth;
  preprocessing.resize_mode = hp.resizeMode;
  const detr = (head.detr ?? (head.detr = {})) as Record<string, unknown>;
  if (hp.detrNumQueries != null) {
    detr.num_queries = hp.detrNumQueries;
    detr.num_select = hp.detrNumQueries;
  }
  if (hp.detrDecLayers != null) detr.dec_layers = hp.detrDecLayers;
  const aug = (data.augmentation_config ?? null) as Record<string, unknown> | null;
  const detrAug = (aug?.detr ?? null) as Record<string, unknown> | null;
  if (detrAug && hp.maxHeight != null && hp.maxWidth != null) {
    Object.assign(detrAug, detrCropAugmentation(hp.maxHeight, hp.maxWidth));
  }
  if (hp.initFromPath) {
    const prev = (model.init_from && typeof model.init_from === "object" ? model.init_from : {}) as Record<string, unknown>;
    model.init_from = { ...prev, path: hp.initFromPath, node_map: hp.initFromNodeMap ?? null };
  } else if (model.init_from && typeof model.init_from === "object") {
    model.init_from = null;
  }
}

/**
 * Write a detector's training options. The `detr` augmentation section is
 * written for DETR (it uses every key) and, for CenterNet / SSD, only to hold
 * zoom-out (the only keys they read), so a config that never zooms out keeps
 * no section it doesn't need.
 */
function writeDetectorOptions(
  hp: ConfigHyperparams,
  data: Record<string, unknown>,
  trainer: Record<string, unknown>,
  isDetr: boolean,
): void {
  const aug = (data.augmentation_config ?? (data.augmentation_config = {})) as Record<string, unknown>;
  if (isDetr || hp.zoomOutEnabled || (aug.detr && typeof aug.detr === "object")) {
    const detr = (aug.detr && typeof aug.detr === "object" ? aug.detr : (aug.detr = {})) as Record<string, unknown>;
    detr.zoom_out_p = hp.zoomOutEnabled ? hp.zoomOutP : 0;
    detr.zoom_out_min = hp.zoomOutMin;
    detr.zoom_out_max = hp.zoomOutMax;
    detr.zoom_out_canvas = hp.zoomOutCanvas;
    if (isDetr) {
      detr.crop_p = hp.detrCropP;
      detr.flip_p = hp.detrFlipP;
      detr.multi_scale = hp.detrMultiScale;
    }
  }
  if (hp.valNegativeFrames || "val_negative_frames" in data) data.val_negative_frames = hp.valNegativeFrames;
  const evalConfig = (trainer.eval ?? (trainer.eval = {})) as Record<string, unknown>;
  if (hp.bboxSelectMetric) evalConfig.select_metric = hp.bboxSelectMetric;
  else if ("select_metric" in evalConfig) delete evalConfig.select_metric;
}

/** Why a detector's best-model metric can't be used, or null (sleap-nn refuses a box metric with evaluation off). */
export function bboxSelectMetricProblem(hp: Pick<ConfigHyperparams, "bboxSelectMetric" | "evalEnabled">): string | null {
  if (hp.bboxSelectMetric && hp.bboxSelectMetric !== "val_loss" && !hp.evalEnabled) {
    return "Picking the best model by a box metric needs epoch-end evaluation: turn on Evaluation, or pick Validation loss.";
  }
  return null;
}

/** Smallest `output_stride` across every sub-head (confmaps, pafs, class
 *  maps/vectors, …) of a `model_config.head_configs` object. */
function minHeadOutputStride(headConfigs: Record<string, unknown>): number | null {
  let min: number | null = null;
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "output_stride" && typeof v === "number") min = min === null ? v : Math.min(min, v);
      else if (v && typeof v === "object") visit(v);
    }
  };
  visit(headConfigs);
  return min;
}

/**
 * The probability to write for an augmentation the user turned on: the one the
 * config already has when it's a valid, non-zero probability, else 1.
 */
export function keptProbability(current: unknown): number {
  return typeof current === "number" && current > 0 && current <= 1 ? current : 1.0;
}

/** Apply ConfigHyperparams overrides to raw YAML config content.
 *
 * `resolvedMaxStride` is used only when `hp.maxStride` is `null` (Auto):
 * unlike `crop_size`, sleap-nn's max_stride has no server-side auto-compute
 * (it's a plain non-Optional int in the model config schema), so Auto mode
 * must be resolved to a concrete integer by the caller — see call sites in
 * `startTraining` — before this function ever runs. Falls back to the
 * historical default of 16 if the caller can't resolve one (e.g. no
 * project loaded), which also keeps pre-existing callers that don't pass
 * this argument (most unit tests) working unchanged.
 *
 * `resolvedInChannels` mirrors that same pattern for the UNet backbone's
 * `in_channels`: sleap-nn has no server-side Auto for it either, so the
 * caller must resolve `hp.colorMode` ("auto"/"rgb"/"grayscale") against the
 * project's actual video channel count — see `resolveInputChannels` in
 * `modelStats.ts` — before this function runs. Falls back to 1 (grayscale,
 * matching every baseline profile's default) if the caller can't resolve
 * one.
 *
 * Augmentation probabilities: an enabled augmentation keeps the probability
 * its config already had when that's in (0, 1] (`keptProbability`), so a config
 * loaded from disk with e.g. `contrast_p: 0.5` isn't rounded up to 1.
 *
 * `opts.project`: the skeleton and tracks of the labels being trained, when
 * the caller knows them. PAF edges and ID class lists that no longer match are
 * cleared so sleap-nn derives them again (see `reconcileHeadNameLists`).
 * Leave it out when training on a file other than the open project.
 *
 * `opts.valLabelsPath`: when given (including `null`), it decides
 * `data_config.val_labels_path` outright: the picked file, or none. Without
 * this, a path carried in by a reused or imported config would be used instead
 * of what the Training panel shows. Left `undefined`, the field is untouched. */
export function applyHyperparamsToYaml(
  yamlText: string,
  hp: ConfigHyperparams,
  checkpointPath: string | null = null,
  resolvedMaxStride?: number,
  resolvedInChannels?: number,
  opts: { project?: ProjectHeadContext | null; valLabelsPath?: string | null } = {},
): string {
  const doc = yaml.load(yamlText) as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") return yamlText;

  // Ensure nested structures exist
  if (!doc.trainer_config) doc.trainer_config = {};
  if (!doc.data_config) doc.data_config = {};
  if (!doc.model_config) doc.model_config = {};
  const trainer = doc.trainer_config as Record<string, unknown>;
  const data = doc.data_config as Record<string, unknown>;
  const model = doc.model_config as Record<string, unknown>;

  // Basic training params
  trainer.max_epochs = hp.maxEpochs;
  writeQatSettings(trainer, hp.qat ?? DEFAULT_QAT_SETTINGS);

  // Checkpoint saving. save_top_k is a count (0 = off, -1 = keep all, N =
  // keep best N); saveTopKCount only takes effect while saveBestModel is on.
  if (!trainer.model_ckpt) trainer.model_ckpt = {};
  const modelCkpt = trainer.model_ckpt as Record<string, unknown>;
  modelCkpt.save_top_k = hp.saveBestModel ? hp.saveTopKCount : 0;
  modelCkpt.save_last = hp.saveLastModel;
  modelCkpt.monitor = hp.checkpointMonitor;
  modelCkpt.mode = hp.checkpointMode;

  // Visualization — keep_viz only has any effect when
  // visualize_preds_during_training is also true (per sleap-nn's docstring:
  // "Only applies when visualize_preds_during_training is True"), so it's
  // gated on it here rather than being independently forced true. This is
  // what makes the app's own epoch-viz-scrubber feature (which needs the viz
  // folder to survive training) actually work.
  trainer.visualize_preds_during_training = hp.visualizePredictions;
  trainer.keep_viz = hp.visualizePredictions && hp.keepVizImages;

  if (!trainer.train_data_loader) trainer.train_data_loader = {};
  (trainer.train_data_loader as Record<string, unknown>).batch_size = hp.batchSize;
  // Validation batches follow the training batch size. Otherwise they stay at
  // the profile's value (4) whatever the user picks. Validation takes less
  // memory than training (no gradients), so a size that fits for training fits.
  if (!trainer.val_data_loader) trainer.val_data_loader = {};
  (trainer.val_data_loader as Record<string, unknown>).batch_size = hp.batchSize;

  // sleap-nn saves no checkpoint at all unless `save_ckpt` is true (its default
  // is false). The built-in profiles set it, but a config loaded from disk
  // without the key would train and leave nothing to run inference with.
  trainer.save_ckpt = true;

  if (opts.valLabelsPath !== undefined) {
    data.val_labels_path = opts.valLabelsPath ? [opts.valLabelsPath] : null;
  }

  // Erase any skeleton baked into an imported/baseline config — it may
  // belong to an entirely different project. sleap-nn always re-derives the
  // real skeleton from the actual training data (`labels[0].skeletons`) and
  // overwrites this field before saving its own `training_config.yaml`
  // (sleap_nn/training/model_trainer.py), so this never carries a stale
  // definition through to training; it just keeps the intermediate config we
  // generate from showing a foreign skeleton before that overwrite happens.
  // (parseYamlConfig already clears both of these at load time too — kept
  // here as well since this is the actual final gate before sleap-nn runs.)
  data.skeletons = [];
  data.cache_img_path = null;

  // Performance — data pipeline + dataloader workers
  const dataPipelineFw = DATA_PIPELINE_FW[hp.dataPipeline] ?? DATA_PIPELINE_FW.stream;
  data.data_pipeline_fw = dataPipelineFw;
  // sleap-nn only supports multiprocessing dataloader workers with a caching
  // pipeline; the streaming `torch_dataset` path requires num_workers == 0.
  const numWorkers = dataPipelineFw === "torch_dataset" ? 0 : hp.dataloaderWorkers;
  (trainer.train_data_loader as Record<string, unknown>).num_workers = numWorkers;
  if (!trainer.val_data_loader) trainer.val_data_loader = {};
  (trainer.val_data_loader as Record<string, unknown>).num_workers = numWorkers;

  if (!trainer.optimizer) trainer.optimizer = {};
  (trainer.optimizer as Record<string, unknown>).lr = hp.learningRate;
  trainer.optimizer_name = hp.optimizerName;
  if (hp.runName) trainer.run_name = hp.runName;

  trainer.train_steps_per_epoch = hp.trainStepsPerEpoch;
  trainer.min_train_steps_per_epoch = hp.minTrainStepsPerEpoch;

  // Resume / fine-tune — mutually exclusive; always write both branches so a
  // stale value baked into an uploaded/auto-loaded trained config (itself the
  // product of a prior resume/fine-tune run) doesn't silently ride through
  // when the mode is switched back to scratch or to the other mode.
  // - "resume": true Lightning resume (Trainer.fit(ckpt_path=...)) — restores
  //   optimizer/scheduler/epoch state and continues the same trajectory.
  // - "finetune": weight-seeded init only (new run, fresh optimizer/epoch
  //   state) — mirrors legacy SLEAP's "Resume training (fine-tune)".
  trainer.resume_ckpt_path =
    hp.trainingMode === "resume" && checkpointPath ? checkpointPath : null;
  model.pretrained_backbone_weights =
    hp.trainingMode === "finetune" && checkpointPath ? checkpointPath : null;
  model.pretrained_head_weights =
    hp.trainingMode === "finetune" && checkpointPath ? checkpointPath : null;

  // W&B
  trainer.use_wandb = hp.useWandb;
  if (hp.useWandb) {
    if (!trainer.wandb) trainer.wandb = {};
    const wandb = trainer.wandb as Record<string, unknown>;
    if (hp.wandbEntity) wandb.entity = hp.wandbEntity;
    if (hp.wandbProject) wandb.project = hp.wandbProject;
    wandb.save_viz_imgs_wandb = hp.wandbUploadViz;
    if (hp.wandbPrevRunId) wandb.prv_runid = hp.wandbPrevRunId;
    if (hp.wandbGroup) wandb.group = hp.wandbGroup;
    // null (not "online") is sleap-nn's default/online sentinel for wandb_mode.
    wandb.wandb_mode = hp.wandbMode === "offline" ? "offline" : null;
    if (hp.wandbApiKey) wandb.api_key = hp.wandbApiKey;
  }
  // wandb.name has no corresponding UI field, so a value baked into an
  // uploaded/hand-edited config would otherwise ride through untouched and
  // silently point W&B at a stale prior run. Always clear it — mirrors
  // legacy SLEAP's belt-and-suspenders clear of trainer_config.wandb.name.
  if (trainer.wandb && typeof trainer.wandb === "object") {
    delete (trainer.wandb as Record<string, unknown>).name;
  }

  // Data config
  data.validation_fraction = hp.validationFraction;
  data.use_same_data_for_val = hp.overfitMode;

  // Negative (background) frames. These keys only exist in sleap-nn >= 0.1.3,
  // and an older sleap-nn rejects unknown keys in its structured config, so
  // they're only ADDED when the user turns the option on. A config that
  // already carries them (a newer profile, or one saved by a previous run)
  // always gets them updated, so turning it off really turns it off.
  if (hp.useNegativeFrames || "use_negative_frames" in data) {
    data.use_negative_frames = hp.useNegativeFrames;
  }
  if (hp.useNegativeFrames || "negative_loss_weight" in data) {
    data.negative_loss_weight = hp.negativeLossWeight > 0 ? hp.negativeLossWeight : 1.0;
  }

  // Data — preprocessing
  if (!data.preprocessing) data.preprocessing = {};
  const preprocessing = data.preprocessing as Record<string, unknown>;
  preprocessing.scale = hp.scale;
  preprocessing.crop_size = hp.cropSize;
  preprocessing.ensure_rgb = hp.colorMode === "rgb";
  preprocessing.ensure_grayscale = hp.colorMode === "grayscale";

  // Epoch-end evaluation — a distinct mechanism from the regular per-epoch
  // validation loop (runs full pose metrics like mOKS/mAP/PCK on a cadence).
  if (!trainer.eval) trainer.eval = {};
  const evalConfig = trainer.eval as Record<string, unknown>;
  evalConfig.enabled = hp.evalEnabled;
  evalConfig.frequency = hp.evalFrequency;
  evalConfig.oks_stddev = hp.evalOksStddev;
  evalConfig.oks_scale = hp.evalOksScale;
  evalConfig.match_threshold = hp.evalMatchThreshold;

  // Seed
  trainer.seed = hp.randomSeed;

  // Override accelerator so configs from CUDA machines work on CPU/MPS
  trainer.trainer_accelerator = hp.accelerator;

  // Number of devices ("auto" or a positive integer)
  trainer.trainer_devices = hp.numDevices;
  // Specific device indices override trainer_devices in sleap-nn.
  trainer.trainer_device_indices = hp.deviceIndices && hp.deviceIndices.length > 0 ? hp.deviceIndices : null;

  // Multi-GPU distribution strategy ("auto"/"ddp"/"fsdp"); Lightning ignores it
  // for single-device runs, so it only matters when trainer_devices > 1.
  trainer.trainer_strategy = hp.trainerStrategy;

  // Early stopping
  if (!trainer.early_stopping) trainer.early_stopping = {};
  const es = trainer.early_stopping as Record<string, unknown>;
  es.stop_training_on_plateau = hp.stopOnPlateau;
  es.patience = hp.earlyStoppingPatience;
  es.min_delta = hp.plateauMinDelta;

  // LR scheduler — only the selected type's sub-config is populated; the
  // other three are explicitly nulled so sleap-nn's per-field `is not None`
  // priority chain (cosine > linear > step_lr > reduce_on_plateau, see
  // lightning_modules.py) picks exactly one scheduler, or none at all when
  // every sub-key is null.
  if (!trainer.lr_scheduler) trainer.lr_scheduler = {};
  const lrs = trainer.lr_scheduler as Record<string, unknown>;
  lrs.step_lr =
    hp.lrSchedulerType === "step_lr"
      ? { step_size: hp.stepLRStepSize, gamma: hp.stepLRGamma }
      : null;
  lrs.reduce_lr_on_plateau =
    hp.lrSchedulerType === "reduce_lr_on_plateau"
      ? {
          threshold: hp.reduceLRThreshold,
          threshold_mode: hp.reduceLRThresholdMode,
          cooldown: hp.reduceLRCooldown,
          patience: hp.reduceLRPatience,
          factor: hp.reduceLRFactor,
          min_lr: hp.reduceLRMinLR,
        }
      : null;
  lrs.cosine_annealing_warmup =
    hp.lrSchedulerType === "cosine_annealing_warmup"
      ? {
          warmup_epochs: hp.cosineWarmupEpochs,
          warmup_start_lr: hp.cosineWarmupStartLR,
          eta_min: hp.cosineEtaMin,
        }
      : null;
  lrs.linear_warmup_linear_decay =
    hp.lrSchedulerType === "linear_warmup_linear_decay"
      ? {
          warmup_epochs: hp.linearWarmupEpochs,
          warmup_start_lr: hp.linearWarmupStartLR,
          end_lr: hp.linearEndLR,
        }
      : null;

  // Online hard keypoint mining
  if (!trainer.online_hard_keypoint_mining) trainer.online_hard_keypoint_mining = {};
  const ohkm = trainer.online_hard_keypoint_mining as Record<string, unknown>;
  ohkm.online_mining = hp.onlineMining;
  ohkm.min_hard_keypoints = hp.minHardKeypoints;
  ohkm.max_hard_keypoints = hp.maxHardKeypoints;
  ohkm.hard_to_easy_ratio = hp.hardToEasyRatio;
  ohkm.loss_scale = hp.lossScale;

  // Sigma — apply to all head configs
  const headConfigs = (model.head_configs ?? {}) as Record<string, unknown>;
  for (const [, headVal] of Object.entries(headConfigs)) {
    if (headVal && typeof headVal === "object") {
      const head = headVal as Record<string, unknown>;
      if ("sigma" in head) head.sigma = hp.sigma;
      // Bottom-up nested confmaps
      if (head.confmaps && typeof head.confmaps === "object") {
        (head.confmaps as Record<string, unknown>).sigma = hp.sigma;
      }
    }
  }

  // part_names — same stale-node-name-list concern as data_config.skeletons
  // above; parseYamlConfig already clears this at load time, cleared here
  // too as the final gate. Only where the key is already present (see
  // parseYamlConfig's comment: centroid's confmaps schema doesn't define it).
  for (const headVal of Object.values(headConfigs)) {
    if (headVal && typeof headVal === "object") {
      const confmaps = (headVal as Record<string, unknown>).confmaps;
      if (confmaps && typeof confmaps === "object" && "part_names" in confmaps) {
        (confmaps as Record<string, unknown>).part_names = null;
      }
    }
  }

  // PAF edges and ID class lists that sleap-nn wrote into an earlier run's
  // config: clear the ones the project no longer matches (see
  // trainingConfigProject.ts for why matching ones are kept).
  if (opts.project) {
    const cleared = reconcileHeadNameLists(headConfigs, opts.project);
    if (cleared.length > 0) {
      console.log("[training] Cleared stale config lists so sleap-nn derives them again:", cleared.join(", "));
    }
  }

  // Head params — output_stride and anchor_part
  for (const [headName, headVal] of Object.entries(headConfigs)) {
    if (headVal && typeof headVal === "object") {
      const head = headVal as Record<string, unknown>;
      if (isBboxHeadKey(headName)) {
        // A detector's stride lives on its sub-heads (CenterNet's center/size/
        // offset, which sleap-nn requires to share one stride; SSD's finest
        // pyramid level). bbox_detr's token stride is coupled to its backbone
        // patch_size and preserved from the YAML preset. None have anchor_part.
        if (headName !== "bbox_detr") {
          for (const leaf of Object.values(head)) {
            if (leaf && typeof leaf === "object") {
              (leaf as Record<string, unknown>).output_stride = hp.outputStride;
            }
          }
        }
        continue;
      }
      // The embedding head's stride and crop center are its own settings
      // (writeEmbeddingSettings below); its wrapper takes no other key.
      if (headName === EMBEDDING_HEAD_KEY) continue;
      // anchor_part: a null anchor still clears a key the file already has
      // (e.g. an imported config's stale part), but never adds the key to a
      // head whose schema lacks it.
      if (head.confmaps && typeof head.confmaps === "object") {
        const confmaps = head.confmaps as Record<string, unknown>;
        confmaps.output_stride = hp.outputStride;
        if (hp.anchorPart !== null || "anchor_part" in confmaps) {
          confmaps.anchor_part = hp.anchorPart;
        }
        // Like anchor_part: a null method clears a key the file has, never adds one.
        if (hp.centroidMethod !== null || "centroid_method" in confmaps) {
          confmaps.centroid_method = hp.centroidMethod;
        }
      } else {
        head.output_stride = hp.outputStride;
        if (hp.anchorPart !== null || "anchor_part" in head) {
          head.anchor_part = hp.anchorPart;
        }
      }
    }
  }

  // Backbone. sleap-nn's BackboneConfig is `@oneof` (only one key may be
  // non-null): preserve `pretrained` / `dinov2_windowed` blocks verbatim when
  // active, and null out every inactive backbone key (including `pretrained` /
  // `dinov2_windowed` when present) so switching backbones never leaves two
  // active backbones in the YAML.
  const backboneConfig = (model.backbone_config ?? {}) as Record<string, unknown>;
  const activeBackbone: Backbone = hp.backbone || "unet";
  const existingBlock = backboneConfig[activeBackbone];
  const block: Record<string, unknown> =
    existingBlock && typeof existingBlock === "object" ? (existingBlock as Record<string, unknown>) : {};
  if (activeBackbone === "pretrained") {
    // External HuggingFace / timm backbone: write the fields the dialog edits
    // and keep the rest of the YAML block (layers, neck_channels, image_mean,
    // experimental vit_* knobs) as it is. Switched to from another backbone,
    // it starts from sleap-nn 0.4's ViT sample block.
    if (block !== existingBlock) Object.assign(block, defaultPretrainedBlock());
    const vit = hp.vit ?? DEFAULT_VIT_SETTINGS;
    writePretrainedBlock(block, vit, minHeadOutputStride(headConfigs) ?? hp.outputStride);
    if (!trainer.optimizer) trainer.optimizer = {};
    writeVitOptimizer(trainer.optimizer as Record<string, unknown>, vit);
  } else if (activeBackbone === "dinov2_windowed") {
    // RF-DETR's windowed DINOv2 (bbox_detr only).
    if (block !== existingBlock) Object.assign(block, defaultWindowedBlock());
    const vit = hp.vit ?? DEFAULT_VIT_SETTINGS;
    writeWindowedBlock(block, vit);
    if (!trainer.optimizer) trainer.optimizer = {};
    writeVitOptimizer(trainer.optimizer as Record<string, unknown>, vit);
  } else if (activeBackbone === "unet") {
    if (block !== existingBlock) {
      // Switching back to UNet on a config that shipped as another backbone.
      Object.assign(block, UNET_BLOCK_DEFAULTS, {
        output_stride: minHeadOutputStride(headConfigs) ?? hp.outputStride,
      });
    }
    block.max_stride = hp.maxStride ?? resolvedMaxStride ?? 16;
    block.filters = hp.filters;
    block.filters_rate = hp.filtersRate;
    block.middle_block = hp.middleBlock;
    block.up_interpolate = hp.upInterpolate;
    block.stem_stride = hp.stemStride;
    block.in_channels = resolvedInChannels ?? 1;
  } else {
    const size = resolveBackboneSize(activeBackbone, hp.backboneSize);
    // `arch` overrides model_type in sleap-nn — drop any stale one so the
    // size picked here is the size that trains.
    delete block.arch;
    block.model_type = size;
    block.pre_trained_weights = hp.pretrainedWeights
      ? PRETRAINED_WEIGHT_NAMES[activeBackbone][size] ?? null
      : null;
    // ImageNet weights expect a 3-channel stem; sleap-nn would force this
    // itself (and flip ensure_rgb), but writing it keeps the config honest.
    block.in_channels = hp.pretrainedWeights ? 3 : (resolvedInChannels ?? 1);
    block.max_stride = 32;
    block.filters_rate = hp.filtersRate;
    block.up_interpolate = hp.upInterpolate;
    // The decoder upsamples down to min(head strides, backbone output_stride);
    // sleap-nn's default of 1 would decode at full resolution for nothing.
    block.output_stride = minHeadOutputStride(headConfigs) ?? hp.outputStride;
  }
  for (const key of ["unet", "convnext", "swint"] as const) {
    backboneConfig[key] = key === activeBackbone ? block : null;
  }
  for (const key of ["pretrained", "dinov2_windowed"] as const) {
    if (key === activeBackbone) {
      backboneConfig[key] = block;
    } else if (key in backboneConfig) {
      backboneConfig[key] = null;
    }
  }
  model.backbone_config = backboneConfig;

  // Re-ID embedding model (only when that's the head): the pooled head taps
  // the backbone's bottleneck, so its stride follows the backbone max stride.
  writeEmbeddingSettings(
    { model, data, trainer },
    hp.embedding ?? DEFAULT_EMBEDDING_SETTINGS,
    typeof block.max_stride === "number" ? block.max_stride : null,
  );
  // Experimental centered-instance heads, and a SimCC decoder's crop size
  // (it reads crops of exactly the configured size).
  writeCropHeadExtras(headConfigs, hp.cropExtras ?? DEFAULT_CROP_HEAD_EXTRAS);
  if (activeBackbone === "pretrained") syncSimccCropSize(block, hp.cropSize);

  // Loss weights — per sub-head (skip centroid and single_instance whose
  // confmaps schemas in sleap-nn don't include loss_weight)
  const noLossWeightHeads = new Set(["centroid", "single_instance"]);
  for (const [headName, headVal] of Object.entries(headConfigs)) {
    if (headVal && typeof headVal === "object") {
      const head = headVal as Record<string, unknown>;
      if (head.confmaps && typeof head.confmaps === "object" && !noLossWeightHeads.has(headName)) {
        (head.confmaps as Record<string, unknown>).loss_weight = hp.confmapsLossWeight;
      }
      if (head.pafs && typeof head.pafs === "object") {
        (head.pafs as Record<string, unknown>).loss_weight = hp.pafsLossWeight;
      }
      if (head.class_vectors && typeof head.class_vectors === "object") {
        (head.class_vectors as Record<string, unknown>).loss_weight = hp.classLossWeight;
      }
      if (head.class_maps && typeof head.class_maps === "object") {
        (head.class_maps as Record<string, unknown>).loss_weight = hp.classLossWeight;
      }
    }
  }

  // Sub-head sigma / stride / FC layers. The Sigma and Output Stride controls
  // above only reach `confmaps`; these sub-heads keep their own values (e.g. a
  // bottom-up profile's PAFs at stride 8 next to confmaps at stride 4).
  // sleap-nn sets the backbone's output_stride to the smallest head stride, and
  // forces `class_vectors.output_stride` to the backbone's max stride, so the
  // latter has no control here.
  for (const headVal of Object.values(headConfigs)) {
    if (!headVal || typeof headVal !== "object") continue;
    const head = headVal as Record<string, unknown>;
    if (head.pafs && typeof head.pafs === "object") {
      const pafs = head.pafs as Record<string, unknown>;
      pafs.sigma = hp.pafsSigma;
      pafs.output_stride = hp.pafsOutputStride;
    }
    if (head.class_maps && typeof head.class_maps === "object") {
      const classMaps = head.class_maps as Record<string, unknown>;
      classMaps.sigma = hp.classMapsSigma;
      classMaps.output_stride = hp.classMapsOutputStride;
    }
    if (head.class_vectors && typeof head.class_vectors === "object") {
      const classVectors = head.class_vectors as Record<string, unknown>;
      classVectors.num_fc_layers = hp.classVectorsFcLayers;
      classVectors.num_fc_units = hp.classVectorsFcUnits;
      classVectors.global_pool = hp.classVectorsGlobalPool;
    }
  }

  // Bounding boxes. Only written where they're used (a detector head, or a
  // centered-instance head with box crops) or where the config already has the
  // keys, so a pose config stays loadable by a sleap-nn older than 0.3.5.
  const activeHeads = Object.entries(headConfigs)
    .filter(([, v]) => v != null)
    .map(([k]) => k);
  const isDetector = activeHeads.some(isBboxHeadKey);
  const isCropHead = activeHeads.some((k) => k === "centered_instance" || k === "multi_class_topdown");
  if (isCropHead && (hp.cropMode === "bbox" || "crop_mode" in preprocessing)) {
    preprocessing.crop_mode = hp.cropMode;
    preprocessing.crop_bbox_aspect = hp.cropBboxAspect;
    preprocessing.crop_bbox_padding = hp.cropBboxPadding;
    preprocessing.crop_bbox_min_size = hp.cropBboxMinSize;
  }
  if (isDetector || (isCropHead && hp.cropMode === "bbox") || "bbox_source" in data) {
    data.bbox_source = hp.bboxSource;
    data.bbox_padding = hp.bboxPadding;
  }
  if (activeHeads.includes("bbox_detr")) {
    writeDetrHyperparams(hp, model, preprocessing, data, headConfigs.bbox_detr as Record<string, unknown>);
  }
  if (isDetector) writeDetectorOptions(hp, data, trainer, activeHeads.includes("bbox_detr"));
  // Ignore regions are DETR-only in sleap-nn (anything else refuses the key).
  if (activeHeads.includes("bbox_detr") && (hp.ignoreBoxCategory || "ignore_box_category" in data)) {
    data.ignore_box_category = hp.ignoreBoxCategory;
    data.ignore_box_min_cover = hp.ignoreBoxMinCover;
  }

  // Spatial prompts (sleap-nn >= 0.4.0a3): drawn into a centered-instance
  // model's box crops, fed at inference by the DETR detector's keypoints.
  const prompts = hp.prompts ?? DEFAULT_PROMPT_SETTINGS;
  if (activeHeads.includes("centered_instance")) {
    const bb = backboneConfig[activeBackbone];
    const promptBlock =
      (activeBackbone === "unet" || activeBackbone === "pretrained") && bb && typeof bb === "object"
        ? (bb as Record<string, unknown>)
        : null;
    writeInstancePrompts(preprocessing, promptBlock, prompts);
  }
  const detrHead = headConfigs.bbox_detr as Record<string, unknown> | null | undefined;
  if (detrHead && typeof detrHead.detr === "object" && detrHead.detr && prompts.enabled) {
    writeDetectorPromptKeypoints(detrHead.detr as Record<string, unknown>, prompts);
  }

  // Augmentation — individual controls
  if (!data.augmentation_config) data.augmentation_config = {};
  const augConfig = data.augmentation_config as Record<string, unknown>;
  if (!augConfig.geometric) augConfig.geometric = {};
  if (!augConfig.intensity) augConfig.intensity = {};
  const geo = augConfig.geometric as Record<string, unknown>;
  const int = augConfig.intensity as Record<string, unknown>;

  // Rotation
  if (hp.rotationPreset === "off") {
    geo.rotation_min = 0;
    geo.rotation_max = 0;
    geo.affine_p = 0;
  } else if (hp.rotationPreset === "15") {
    geo.rotation_min = -15;
    geo.rotation_max = 15;
    geo.affine_p = keptProbability(geo.affine_p);
  } else if (hp.rotationPreset === "180") {
    geo.rotation_min = -180;
    geo.rotation_max = 180;
    geo.affine_p = keptProbability(geo.affine_p);
  } else if (hp.rotationPreset === "custom") {
    geo.rotation_min = -hp.rotationCustomAngle;
    geo.rotation_max = hp.rotationCustomAngle;
    geo.affine_p = keptProbability(geo.affine_p);
  }

  // Scale
  if (hp.scaleEnabled) {
    geo.scale_min = hp.scaleMin;
    geo.scale_max = hp.scaleMax;
  } else {
    geo.scale_min = 1.0;
    geo.scale_max = 1.0;
  }

  // Uniform noise
  int.uniform_noise_min = hp.uniformNoiseMin;
  int.uniform_noise_max = hp.uniformNoiseMax;
  int.uniform_noise_p = hp.uniformNoiseEnabled ? keptProbability(int.uniform_noise_p) : 0;

  // Gaussian noise
  int.gaussian_noise_mean = hp.gaussianNoiseMean;
  int.gaussian_noise_std = hp.gaussianNoiseStd;
  int.gaussian_noise_p = hp.gaussianNoiseEnabled ? keptProbability(int.gaussian_noise_p) : 0;

  // Contrast
  int.contrast_min = hp.contrastMin;
  int.contrast_max = hp.contrastMax;
  int.contrast_p = hp.contrastEnabled ? keptProbability(int.contrast_p) : 0;

  // Brightness
  int.brightness_min = hp.brightnessMin;
  int.brightness_max = hp.brightnessMax;
  int.brightness_p = hp.brightnessEnabled ? keptProbability(int.brightness_p) : 0;

  // Flip. `flip_p` only exists in sleap-nn >= 0.3.0, so (as with negative
  // frames) it's only added when turned on, and kept up to date once present.
  if (hp.flipEnabled || "flip_p" in geo) {
    geo.flip_p = hp.flipEnabled && hp.flipProbability > 0 && hp.flipProbability <= 1 ? hp.flipProbability : 0;
  }

  // ZMQ — always on for GUI-launched training, unconditionally.
  //
  // sleap-nn has no boolean for this: `ZMQConfig` is just two Optional ports
  // (+ a polling timeout), each defaulting to None, and a None port means that
  // channel is never attached. So writing the ports IS enabling ZMQ — without
  // them the run has no Stop Early channel and no live loss telemetry, which
  // from the GUI is always a bug, never a choice.
  //
  // Forced here rather than trusted from the profile because this function is
  // the last gate before sleep-nn runs and it also handles USER-IMPORTED
  // configs (TrainingPanel's "load config" → parseYamlConfig), which may carry
  // null ports, or no `zmq:` key at all. The latter is worse than losing
  // telemetry: `buildTrainingArgs` always appends
  // `trainer_config.zmq.controller_port=...` overrides, and Hydra rejects an
  // override for a key missing from a struct config, so an imported config
  // without a `zmq:` block would abort training at parse time. Materializing
  // the block here means the override always has something to land on.
  //
  // Ports come from platform/trainingArgs so the YAML and the CLI overrides
  // (and the Tauri relays that bind them) cannot drift apart.
  const zmq = (trainer.zmq ?? {}) as Record<string, unknown>;
  zmq.controller_port = ZMQ_CONTROLLER_PORT;
  zmq.publish_port = ZMQ_PUBLISH_PORT;
  // Preserve a profile's own polling timeout; supply sleap-nn's default when
  // the key is absent or was left null.
  if (zmq.controller_polling_timeout == null) zmq.controller_polling_timeout = 10;
  trainer.zmq = zmq;

  return yaml.dump(doc, { lineWidth: -1 });
}

/**
 * The config YAML and run name a local run of `cf` trains with, resolved
 * against the project. Shared by `startTraining` and `startDryRun`, so a dry
 * run checks exactly the config a real run would use.
 *
 * `paths` are the Training panel's file pickers. The picked validation file
 * (or none) always replaces any `val_labels_path` the config carries. The
 * project's skeleton and tracks are used to clear stale PAF edges and ID
 * classes only when training reads the open project, not a separately picked
 * labels file whose contents may differ.
 */
export function prepareLocalRun(
  cf: ConfigFile,
  labels: Labels | null,
  sizeStats: ReturnType<typeof computeInstanceSizeStats>,
  paths: { trainingLabelsPath?: string; validationLabelsPath?: string } = {},
): { configYaml: string; runName: string } {
  // max_stride has no server-side Auto resolution (unlike crop_size)
  // — resolve it client-side from the project's actual instance
  // sizes before this config is written out for training.
  const isPretrainedBackbone = !!cf.hyperparams.backbone && cf.hyperparams.backbone !== "unet";
  const resolvedMaxStride =
    cf.hyperparams.maxStride == null && (sizeStats || isPretrainedBackbone)
      ? recommendMaxStride(
          sizeStats?.avgAnimalSize ?? 0,
          sizeStats?.maxBboxDim ?? 0,
          cf.hyperparams.scale,
          cf.hyperparams.backbone,
        )
      : undefined;
  // in_channels has no server-side Auto resolution either — resolve
  // colorMode against the project's actual video channel count
  // before this config is written out for training.
  const resolvedInChannels = resolveInputChannels(
    cf.hyperparams.colorMode,
    detectVideoChannels(labels),
  );
  const configYaml = applyHyperparamsToYaml(
    cf.content,
    cf.hyperparams,
    cf.checkpointPath,
    resolvedMaxStride,
    resolvedInChannels,
    {
      project: paths.trainingLabelsPath ? null : projectHeadContext(labels),
      valLabelsPath: paths.validationLabelsPath || null,
    },
  );
  // Default run name matches legacy SLEAP's format exactly:
  // `{timestamp}.{head_name}.n={num_user_labeled_frames}`
  // (sleap/gui/learning/runners.py get_timestamp() + base_run_name) —
  // the `n=` count is the project's training-data size at the moment
  // training starts, which is what made the old scheme's "which run
  // used how much data" comparisons useful across a project's history.
  let runName = cf.hyperparams.runName;
  if (!runName) {
    const n = countUserLabeledFrames(labels, { includeBoxes: isBboxHeadKey(cf.modelType) });
    const ts = formatRunTimestamp();
    runName = n !== null ? `${ts}.${cf.modelType}.n=${n}` : `${ts}.${cf.modelType}`;
  }
  return { configYaml, runName };
}

/** The local labels file training reads: the picked file, else the project. */
/** Whether `path` exists on disk (desktop). False if it can't be checked. */
async function pathExists(path: string): Promise<boolean> {
  try {
    const { exists } = await import("@tauri-apps/plugin-fs");
    return await exists(path);
  } catch {
    return false;
  }
}

/**
 * The run folder name sleap-nn will really train into. When
 * `<ckptDir>/<runName>/best.ckpt` already exists, sleap-nn silently switches
 * to the first free `<runName>-<i>` (`_setup_ckpt_path` in model_trainer.py)
 * and never reports it, so the app kept pointing post-training inference,
 * metrics and Cancel cleanup at the earlier run. Applying the same rule here
 * and passing the result as the run name makes the app's name the one used.
 */
export async function resolveLocalRunName(
  ckptDir: string,
  runName: string,
  exists: (path: string) => Promise<boolean> = pathExists,
): Promise<string> {
  if (!(await exists(`${ckptDir}/${runName}/best.ckpt`))) return runName;
  for (let i = 1; i < 10000; i++) {
    const candidate = `${runName}-${i}`;
    if (!(await exists(`${ckptDir}/${candidate}`))) return candidate;
  }
  return runName;
}

/**
 * Delete a cancelled run's folder, recursively. Returns true when deleted,
 * false when it couldn't be, null when there was nothing to delete (sleap-nn
 * was killed before it created the folder).
 */
async function removeRunFolder(path: string): Promise<boolean | null> {
  if (!(await pathExists(path))) return null;
  try {
    const { remove } = await import("@tauri-apps/plugin-fs");
    await remove(path, { recursive: true });
    return true;
  } catch (e) {
    console.warn("[training] Couldn't delete the cancelled run's folder:", path, e);
    return false;
  }
}

/** Re-read a reused model's folder from disk (desktop), for the Start-time check. */
async function readLocalModelFolder(path: string) {
  const fs = await import("@tauri-apps/plugin-fs");
  return readModelFolder(path, {
    readTextFile: (p) => fs.readTextFile(p),
    readDir: async (p) => (await fs.readDir(p)).map((e) => ({ name: e.name, isDirectory: e.isDirectory })),
  });
}

async function localTrainingLabelsPath(config: TrainingConfig): Promise<string> {
  return (
    config.trainingLabelsPath ||
    (await import("@/stores/appStore")).useAppStore.getState().projectPath ||
    ""
  );
}

/** Whether a worker's sleap-nn reads the app's SLP 3.0 files (false while its version is unknown). */
async function workerReadsSlp3(workerId: string): Promise<boolean> {
  const [{ useConnectStore }, { sleapNnSupportsSlp3 }] = await Promise.all([
    import("@/stores/connectStore"),
    import("@/lib/sleapNnVersion"),
  ]);
  return sleapNnSupportsSlp3(useConnectStore.getState().workerInfo?.[workerId]?.sleapNnVersion);
}

let dryRunSeq = 0;

/** One skeleton's own training settings (several skeletons). */
export interface SkeletonTrainingSettings {
  config: TrainingConfig;
  /** The box row's picked classes (null/absent: every drawn category). */
  categories?: string[] | null;
  /** A skeleton row: it also trains a Re-ID model (its settings: `reidTagFor(tag)`). */
  reid?: boolean;
  /** The skeleton whose settings this one started from ("Started from mouse's settings"), or null. */
  startedFrom: string | null;
}

/** What `syncSkeletonSettings` needs of each skeleton. */
export interface SkeletonSettingsEntry {
  tag: string;
  name: string;
  nodeCount: number;
  /** The box row (drawn boxes; absent: a skeleton). */
  kind?: "skeleton" | "boxes";
  /** A Re-ID run's settings: the tag of the row it is for. */
  reidFor?: string;
}

/** A copy of `config` that edits to one skeleton's settings can't reach another's. */
export function copyTrainingConfig(config: TrainingConfig): TrainingConfig {
  return {
    ...config,
    configs: config.configs.map((c) => ({
      ...c,
      hyperparams: { ...c.hyperparams },
      originalHyperparams: { ...c.originalHyperparams },
    })),
  };
}

/**
 * A new 1-node skeleton's settings: Centroid Only, with no config yet (the
 * panel loads the centroid preset for it), sharing `from`'s labels files.
 */
export function centroidOnlyConfig(from: TrainingConfig): TrainingConfig {
  return { ...from, modelType: "centroid", configs: [] };
}

/**
 * The box row's settings: a Box Detector with no config yet (the panel loads
 * its preset), sharing `from`'s labels files.
 */
export function boxDetectorConfig(from: TrainingConfig): TrainingConfig {
  return { ...from, modelType: "bbox", configs: [] };
}

/**
 * A row's Re-ID run settings: a Re-ID Embedding model with no config yet (the
 * panel loads its preset), sharing `from`'s labels files.
 */
export function reidRunConfig(from: TrainingConfig): TrainingConfig {
  return { ...from, modelType: "embedding", configs: [] };
}

/**
 * A box row's run settings: its detector reads the drawn boxes
 * (`bbox_source: bboxes`) and learns `categories` (sleap-nn's fixed classes,
 * so boxes of other categories are skipped), or every drawn category (`null`).
 */
export function boxTargetRunConfig(config: TrainingConfig, categories: readonly string[] | null): TrainingConfig {
  return {
    ...config,
    configs: config.configs.map((c) => {
      if (!isBboxHeadKey(c.modelType)) return c;
      let content = c.content;
      try {
        const doc = yaml.load(c.content);
        if (setDetectorCategories(doc, categories)) content = yaml.dump(doc, { lineWidth: -1 });
      } catch {
        // An unreadable config is reported when the run builds its YAML.
      }
      return { ...c, content, hyperparams: { ...c.hyperparams, bboxSource: "bboxes" } };
    }),
  };
}

/**
 * `next` with the settings every skeleton shares taken from `current`: the
 * labels files, and a run name the user typed (the run-name prefix; each
 * skeleton's run adds its own tag).
 */
export function withSharedSettings(next: TrainingConfig, current: TrainingConfig): TrainingConfig {
  const typed = current.configs.find((c) => c.hyperparams.runName)?.hyperparams.runName ?? "";
  return {
    ...next,
    trainingLabelsPath: current.trainingLabelsPath,
    validationLabelsPath: current.validationLabelsPath,
    configs: next.configs.map((c) => {
      const runName = current.configs.find((o) => o.slot === c.slot)?.hyperparams.runName ?? typed;
      return runName === c.hyperparams.runName ? c : { ...c, hyperparams: { ...c.hyperparams, runName } };
    }),
  };
}

/**
 * The queue's trained Re-ID model for the row `tag` (its folder), or null
 * (none, or it didn't train). Kept here, not imported from
 * skeletonTrainingQueue.ts, which imports this store.
 */
export function queueReidModelDir(queue: SkeletonQueueState | null, tag: string): string | null {
  const reid = queue?.runs.find((r) => r.reidFor === tag);
  return reid?.status === "completed" ? (reid.modelDirs[0] ?? null) : null;
}

/** "Stop the queue" (Stop Early's prompt): finish this run, start no more skeletons. */
let skeletonQueueStopRequested = false;

/** One model's result in a dry run (`sleap-nn train --dry-run`). */
export interface DryRunModel {
  label: string;
  status: "pending" | "running" | "passed" | "failed";
  /** sleap-nn's summary of the run this config would do; set once passed. */
  summary: DryRunSummaryField[] | null;
  /** The likely cause (last stderr line); set once failed. */
  error: string | null;
  /** The last stderr lines of a failed run (its traceback), for the card's error box. */
  stderrTail: string[];
}

/**
 * A dry run of every config the current model type trains, one after another
 * (both heads for top-down). `unsupported`: the installed sleap-nn predates
 * `--dry-run`. `config` is the config it checked, so the panel can tell when
 * the result no longer matches what's set up.
 */
export interface DryRunState {
  /** Tells this dry run's late writes apart from a newer one's. */
  id: number;
  status: "running" | "passed" | "failed" | "unsupported" | "cancelled";
  models: DryRunModel[];
  log: string[];
  config: TrainingConfig;
}

// ── Initial state ─────────────────────────────────────────────────

const initialConfig: TrainingConfig = {
  modelType: "top_down",
  configs: [],
  trainingLabelsPath: "",
  validationLabelsPath: "",
};

const initialState = {
  config: { ...initialConfig },
  status: "idle" as TrainingStatus,
  error: null as string | null,
  stderrTail: [] as string[],
  startedAt: null as number | null,
  _stopRequested: false,
  _isRemote: false,
  _remoteRunId: null,
  models: [] as ModelProgress[],
  currentModelIndex: 0,
  wandbUrl: null as string | null,
  modelOutputDirs: [] as string[],
  pipelineModelDirs: [] as string[],
  pipelineExportDir: null as string | null,
  log: [] as string[],
  remoteDownload: null as RemoteDownloadProgress | null,
  relayBlockedUpload: null as RelayBlockedUpload | null,
  postTrainingInference: null as PostTrainingInference | null,
  resetSeq: 0,
  dryRun: null as DryRunState | null,
  skeletonQueue: null as SkeletonQueueState | null,
  skeletonSettings: {} as Record<string, SkeletonTrainingSettings>,
  settingsSkeleton: null as string | null,
  skeletonOrder: [] as string[],
};

// ── Store ─────────────────────────────────────────────────────────

export const useTrainingStore = create<TrainingState>()((set, get) => ({
  ...initialState,

  setConfig: (key, value) =>
    set((state) => ({
      config: {
        ...state.config,
        [key]: key === "configs"
          ? syncPair(state.config.modelType, value as ConfigFile[])
          : value,
        // A new pipeline type may add pair rules to the configs it keeps.
        ...(key === "modelType"
          ? { configs: syncBoxPairCrops(value as ModelType, state.config.configs) }
          : {}),
      },
    })),

  updateConfigHyperparams: (slot, updates) =>
    set((state) => {
      // A top-down-box pair shares its box settings: carry them to the other config.
      const shared: Partial<ConfigHyperparams> = {};
      if (isBoxPairModelType(state.config.modelType)) {
        for (const key of SHARED_BBOX_HYPERPARAMS) {
          if (key in updates) Object.assign(shared, { [key]: updates[key] });
        }
      }
      const hasShared = Object.keys(shared).length > 0;
      return {
        config: {
          ...state.config,
          // A reused model's anchor / box settings win over an edit (see applyReusePins).
          configs: syncPair(
            state.config.modelType,
            state.config.configs.map((c) =>
              c.slot === slot
                ? { ...c, hyperparams: { ...c.hyperparams, ...updates } }
                : hasShared
                  ? { ...c, hyperparams: { ...c.hyperparams, ...shared } }
                  : c,
            ),
            "anchorPart" in updates ? slot : undefined,
          ),
        },
      };
    }),

  resetConfigHyperparams: (slot) =>
    set((state) => ({
      config: {
        ...state.config,
        configs: syncPair(
          state.config.modelType,
          state.config.configs.map((c) =>
            c.slot === slot
              ? { ...c, hyperparams: { ...c.originalHyperparams } }
              : c,
          ),
        ),
      },
    })),

  updateConfigCheckpointPath: (slot, path) =>
    set((state) => ({
      config: {
        ...state.config,
        configs: state.config.configs.map((c) =>
          c.slot === slot ? { ...c, checkpointPath: path } : c,
        ),
      },
    })),

  setConfigReuse: (slot, reuse) =>
    set((state) => ({
      config: {
        ...state.config,
        // Picking a reused model pins its anchor / box settings on the pair.
        configs: syncPair(
          state.config.modelType,
          state.config.configs.map((c) => (c.slot === slot ? { ...c, reuse } : c)),
        ),
      },
    })),

  addConfigFile: (file) =>
    set((state) => {
      // Swapping a stage's config (profile, trained run, browsed or dropped
      // file) keeps its "Use a trained model" choice unless the new file
      // says otherwise — the box must never untick silently.
      const prevReuse = state.config.configs.find((c) => c.slot === file.slot)?.reuse;
      const incoming = file.reuse === undefined && prevReuse ? { ...file, reuse: prevReuse } : file;
      return {
        config: {
          ...state.config,
          configs: syncPair(
            state.config.modelType,
            [...state.config.configs.filter((c) => c.slot !== file.slot), incoming],
            // A newly loaded config that names an anchor sets it for the pair;
            // one without (a stock profile) adopts the partner's.
            file.hyperparams.anchorPart !== null ? file.slot : undefined,
          ),
        },
      };
    }),

  removeConfigFile: (slot) =>
    set((state) => ({
      config: {
        ...state.config,
        configs: state.config.configs.filter((c) => c.slot !== slot),
      },
    })),

  parseYamlConfig: (yamlText: string, filename: string, slot: string, checkpointPath: string | null = null): ConfigFile | null => {
    try {
      let doc = yaml.load(yamlText) as Record<string, unknown>;
      if (!doc || typeof doc !== "object") return null;

      // Legacy SLEAP training_config.json (JSON parses as YAML): convert it to
      // a sleap-nn config, the way sleap-nn's own `load_sleap_config` does.
      if (isLegacySleapConfig(doc)) {
        const converted = convertLegacyConfig(doc);
        if (!converted) {
          toast.error("Couldn't convert this SLEAP config", { description: `${filename} has no model head the app can train.` });
          return null;
        }
        doc = converted.doc;
        toast.info(`Converted legacy SLEAP config ${filename}`, {
          description: converted.warnings.length > 0 ? converted.warnings.join(" ") : undefined,
        });
      }

      // Strip fields specific to whichever run/machine produced this config,
      // right at load time — unlike accelerator/numDevices/dataPipeline/
      // runName below (which get reset via the *hyperparams* defaults, so
      // applyHyperparamsToYaml naturally overwrites them from hp), skeleton
      // definitions and the disk-image-cache path have no corresponding UI
      // control, so the stored `content` itself must not carry them forward.
      // A stale skeleton belongs to whatever project the config came from
      // (sleap-nn re-derives it from the real training data regardless —
      // see applyHyperparamsToYaml's own belt-and-suspenders clear); a stale
      // cache_img_path could point at another run's (or a nonexistent)
      // directory on this machine. `sanitizedContent` is computed at the end,
      // once head_configs.*.confmaps.part_names (below) has also been cleared.
      if (!doc.data_config || typeof doc.data_config !== "object") {
        doc.data_config = {};
      }
      const rawDataConfig = doc.data_config as Record<string, unknown>;
      rawDataConfig.skeletons = [];
      rawDataConfig.cache_img_path = null;

      // Extract model type from head_configs (same logic as dashboard)
      const trainerConfig = (doc.trainer_config ?? doc.trainer ?? doc) as Record<string, unknown>;
      const modelConfig = (doc.model_config ?? {}) as Record<string, unknown>;
      const headConfigs = (modelConfig.head_configs ?? trainerConfig?.head_configs ?? {}) as Record<string, unknown>;
      const detectedModelType = Object.entries(headConfigs).find(([, v]) => v != null)?.[0] ?? "unknown";

      // part_names (single_instance/centered_instance/bottomup confmaps only —
      // sleap-nn's docstring: "None if nodes from sio.Labels file can be used
      // directly") is an explicit node-name list belonging to whatever
      // project the config came from; only clear it where the key is already
      // present, so heads whose confmaps schema doesn't define it (centroid)
      // don't get an unrecognized field injected.
      for (const headVal of Object.values(headConfigs)) {
        if (headVal && typeof headVal === "object") {
          const confmaps = (headVal as Record<string, unknown>).confmaps;
          if (confmaps && typeof confmaps === "object" && "part_names" in confmaps) {
            (confmaps as Record<string, unknown>).part_names = null;
          }
        }
      }
      const sanitizedContent = yaml.dump(doc, { lineWidth: -1 });

      // Extract per-config hyperparameters
      const trainer = trainerConfig;
      const trainLoader = (trainer.train_data_loader ?? {}) as Record<string, unknown>;
      const optimizer = (trainer.optimizer ?? {}) as Record<string, unknown>;
      const wandb = (trainer.wandb ?? (doc as Record<string, unknown>).wandb ?? {}) as Record<string, unknown>;
      const dataConfig = (doc.data_config ?? {}) as Record<string, unknown>;

      // Detect backbone from backbone_config keys
      const backboneConfig = (modelConfig.backbone_config ?? {}) as Record<string, unknown>;
      const activeBackbone = Object.entries(backboneConfig).find(([, v]) => v != null)?.[0] ?? "";
      const backboneMap: Record<string, Backbone> = {
        "unet": "unet",
        "convnext": "convnext",
        "swint": "swint",
        "pretrained": "pretrained",
        "dinov2_windowed": "dinov2_windowed",
      };

      // Extract early stopping config
      const earlyStopping = (trainer.early_stopping ?? {}) as Record<string, unknown>;

      // Extract preprocessing config
      const preprocessing = (dataConfig.preprocessing ?? {}) as Record<string, unknown>;

      // Extract checkpoint + epoch-end-evaluation config
      const modelCkpt = (trainer.model_ckpt ?? {}) as Record<string, unknown>;
      const evalConfig = (trainer.eval ?? {}) as Record<string, unknown>;

      // Extract LR scheduler config — priority order mirrors sleap-nn's own
      // (lightning_modules.py: cosine > linear > step_lr > reduce_on_plateau).
      const lrSchedulerCfg = (trainer.lr_scheduler ?? {}) as Record<string, unknown>;
      const stepLRCfg = (lrSchedulerCfg.step_lr ?? {}) as Record<string, unknown>;
      const reduceLRCfg = (lrSchedulerCfg.reduce_lr_on_plateau ?? {}) as Record<string, unknown>;
      const cosineLRCfg = (lrSchedulerCfg.cosine_annealing_warmup ?? {}) as Record<string, unknown>;
      const linearLRCfg = (lrSchedulerCfg.linear_warmup_linear_decay ?? {}) as Record<string, unknown>;
      const lrSchedulerType: ConfigHyperparams["lrSchedulerType"] =
        lrSchedulerCfg.cosine_annealing_warmup != null
          ? "cosine_annealing_warmup"
          : lrSchedulerCfg.linear_warmup_linear_decay != null
            ? "linear_warmup_linear_decay"
            : lrSchedulerCfg.step_lr != null
              ? "step_lr"
              : lrSchedulerCfg.reduce_lr_on_plateau != null
                ? "reduce_lr_on_plateau"
                : "none";

      // Extract online hard keypoint mining config
      const ohkmCfg = (trainer.online_hard_keypoint_mining ?? {}) as Record<string, unknown>;

      // Extract sigma from head configs (first head's sigma value)
      let sigma = 5.0;
      for (const headVal of Object.values(headConfigs)) {
        if (headVal && typeof headVal === "object") {
          const head = headVal as Record<string, unknown>;
          if (typeof head.sigma === "number") { sigma = head.sigma; break; }
          // Bottom-up has nested confmaps.sigma
          const confmaps = head.confmaps as Record<string, unknown> | undefined;
          if (confmaps && typeof confmaps.sigma === "number") { sigma = confmaps.sigma; break; }
        }
      }

      const hasTrainedModel = typeof trainer.run_name === "string" && trainer.run_name.length > 0;

      // Detect which mode actually produced this config, so re-auto-loading
      // the just-completed run's own written training_config.yaml (e.g. on
      // "Train Again") reflects what was really used instead of always
      // reverting to "reuse_config" — sleap-nn's own config log for the run
      // still has resume_ckpt_path/pretrained_*_weights populated even though
      // parseYamlConfig doesn't strip those two (unlike skeletons/
      // cache_img_path/part_names above): they're the exact fields
      // applyHyperparamsToYaml re-derives from trainingMode + checkpointPath
      // on every apply, so leaving them in `content` is harmless either way.
      const detectedTrainingMode: ConfigHyperparams["trainingMode"] =
        typeof trainer.resume_ckpt_path === "string" && trainer.resume_ckpt_path.length > 0
          ? "resume"
          : typeof modelConfig.pretrained_backbone_weights === "string" &&
              (modelConfig.pretrained_backbone_weights as string).length > 0
            ? "finetune"
            : "reuse_config";

      // Extract backbone model params
      const unetConfig = (backboneConfig[activeBackbone.toLowerCase()] ?? {}) as Record<string, unknown>;

      // Extract output_stride and anchor_part from head configs
      let outputStride = 2;
      let anchorPart: string | null = null;
      let centroidMethod: CentroidMethod | null = null;
      for (const [headName, headVal] of Object.entries(headConfigs)) {
        if (headVal && typeof headVal === "object") {
          const head = headVal as Record<string, unknown>;
          if (isBboxHeadKey(headName)) {
            // Stride on the sub-heads (center/size/offset, or ssd).
            const leaf = Object.values(head).find(
              (v) => v && typeof v === "object" && typeof (v as Record<string, unknown>).output_stride === "number",
            ) as Record<string, unknown> | undefined;
            if (leaf) outputStride = leaf.output_stride as number;
            continue;
          }
          if (typeof head.output_stride === "number") outputStride = head.output_stride;
          if (typeof head.anchor_part === "string") anchorPart = head.anchor_part;
          const confmaps = head.confmaps as Record<string, unknown> | undefined;
          if (confmaps) {
            if (typeof confmaps.output_stride === "number") outputStride = confmaps.output_stride;
            if (typeof confmaps.anchor_part === "string") anchorPart = confmaps.anchor_part;
            const method = confmaps.centroid_method;
            if (method === "center_of_mass" || method === "bbox_center" || method === "geometric_median" || method === "anchor") {
              centroidMethod = method;
            }
          }
        }
      }

      // Extract loss weights from head configs
      let confmapsLossWeight = 1.0;
      let pafsLossWeight = 1.0;
      let classLossWeight = 1.0;
      for (const headVal of Object.values(headConfigs)) {
        if (headVal && typeof headVal === "object") {
          const head = headVal as Record<string, unknown>;
          const confmaps = head.confmaps as Record<string, unknown> | undefined;
          const pafs = head.pafs as Record<string, unknown> | undefined;
          const classVectors = head.class_vectors as Record<string, unknown> | undefined;
          const classMaps = head.class_maps as Record<string, unknown> | undefined;
          if (confmaps && typeof confmaps.loss_weight === "number") confmapsLossWeight = confmaps.loss_weight;
          if (pafs && typeof pafs.loss_weight === "number") pafsLossWeight = pafs.loss_weight;
          if (classVectors && typeof classVectors.loss_weight === "number") classLossWeight = classVectors.loss_weight;
          if (classMaps && typeof classMaps.loss_weight === "number") classLossWeight = classMaps.loss_weight;
          // Single-head types: top-level loss_weight
          if (!confmaps && !pafs && !classVectors && !classMaps && typeof head.loss_weight === "number") {
            confmapsLossWeight = head.loss_weight;
          }
        }
      }

      // Sub-head params. An absent key falls back to sleap-nn's schema default
      // (not the app's), so loading and re-applying a config doesn't change
      // what sleap-nn would have trained with.
      const subHead = (key: "pafs" | "class_maps" | "class_vectors"): Record<string, unknown> => {
        for (const headVal of Object.values(headConfigs)) {
          const sub = headVal && typeof headVal === "object" ? (headVal as Record<string, unknown>)[key] : undefined;
          if (sub && typeof sub === "object") return sub as Record<string, unknown>;
        }
        return {};
      };
      const pafsCfg = subHead("pafs");
      const classMapsCfg = subHead("class_maps");
      const classVectorsCfg = subHead("class_vectors");
      const num = (v: unknown, fallback: number) => (typeof v === "number" ? v : fallback);

      // Augmentation reverse-map
      const augCfg = (dataConfig.augmentation_config ?? {}) as Record<string, unknown>;
      const geoCfg = (augCfg.geometric ?? {}) as Record<string, unknown>;
      const intCfg = (augCfg.intensity ?? {}) as Record<string, unknown>;

      const rotMin = typeof geoCfg.rotation_min === "number" ? geoCfg.rotation_min : -180;
      const rotMax = typeof geoCfg.rotation_max === "number" ? geoCfg.rotation_max : 180;
      const affineP = typeof geoCfg.affine_p === "number" ? geoCfg.affine_p : 1.0;

      // An explicit `geometric: null` means no geometric augmentation (what
      // sleap-nn's box-detector presets write, since rotation inflates boxes);
      // only an absent section falls back to the schema's default.
      const geometricOff = "geometric" in augCfg && augCfg.geometric === null;
      let rotationPreset: "off" | "15" | "180" | "custom" = "180";
      if (geometricOff || affineP === 0 || (rotMin === 0 && rotMax === 0)) {
        rotationPreset = "off";
      } else if (Math.abs(rotMin) === 15 && Math.abs(rotMax) === 15) {
        rotationPreset = "15";
      } else if (Math.abs(rotMin) === 180 && Math.abs(rotMax) === 180) {
        rotationPreset = "180";
      } else {
        rotationPreset = "custom";
      }

      const scaleMinVal = typeof geoCfg.scale_min === "number" ? geoCfg.scale_min : 1.0;
      const scaleMaxVal = typeof geoCfg.scale_max === "number" ? geoCfg.scale_max : 1.0;
      const scaleEnabled = scaleMinVal !== 1.0 || scaleMaxVal !== 1.0;

      const gaussP = typeof intCfg.gaussian_noise_p === "number" ? intCfg.gaussian_noise_p : 0;
      const uniformP = typeof intCfg.uniform_noise_p === "number" ? intCfg.uniform_noise_p : 0;
      const contrastP = typeof intCfg.contrast_p === "number" ? intCfg.contrast_p : 0;
      const brightnessP = typeof intCfg.brightness_p === "number" ? intCfg.brightness_p : 0;

      const parsedHyperparams: ConfigHyperparams = {
        backbone: backboneMap[activeBackbone.toLowerCase()] ?? "",
        maxEpochs: typeof trainer.max_epochs === "number" ? trainer.max_epochs : 100,
        batchSize: typeof trainLoader.batch_size === "number" ? trainLoader.batch_size
          : typeof trainer.batch_size === "number" ? trainer.batch_size : 4,
        learningRate: typeof optimizer.lr === "number" ? optimizer.lr
          : typeof trainer.learning_rate === "number" ? trainer.learning_rate : 0.0001,
        // Always blank on import — a run name should be freshly auto-generated
        // for a new run, never leak in from whatever profile was uploaded
        // (mirrors legacy SLEAP's TrainingEditorWidget._load_config, which
        // force-clears trainer_config.run_name for the same reason). Note
        // `hasTrainedModel` below is still derived from the raw parsed value,
        // since detecting "this file is from a completed run" is a distinct
        // concern from "what should the run name FIELD show."
        runName: "",
        useWandb: trainer.use_wandb === true,
        wandbEntity: typeof wandb.entity === "string" ? wandb.entity : "",
        wandbProject: typeof wandb.project === "string" ? wandb.project : "",
        validationFraction: typeof dataConfig.validation_fraction === "number"
          ? dataConfig.validation_fraction : 0.1,
        overfitMode: dataConfig.use_same_data_for_val === true,
        useNegativeFrames: dataConfig.use_negative_frames === true,
        negativeLossWeight: typeof dataConfig.negative_loss_weight === "number" && dataConfig.negative_loss_weight > 0
          ? dataConfig.negative_loss_weight : 1.0,
        earlyStoppingPatience: typeof earlyStopping.patience === "number"
          ? earlyStopping.patience : 10,
        sigma,
        scale: typeof preprocessing.scale === "number" ? preprocessing.scale : 1.0,
        stemStride: typeof unetConfig.stem_stride === "number" ? unetConfig.stem_stride : null,
        maxStride: typeof unetConfig.max_stride === "number" ? unetConfig.max_stride : 16,
        filters: typeof unetConfig.filters === "number" ? unetConfig.filters : 16,
        filtersRate: typeof unetConfig.filters_rate === "number" ? unetConfig.filters_rate : 2.0,
        middleBlock: typeof unetConfig.middle_block === "boolean" ? unetConfig.middle_block : true,
        upInterpolate: typeof unetConfig.up_interpolate === "boolean" ? unetConfig.up_interpolate : true,
        backboneSize: (["tiny", "small", "base", "large"] as const).find((s) => s === unetConfig.model_type) ?? "tiny",
        // A ConvNeXt/SwinT block without pre_trained_weights is a from-scratch
        // run; for UNet (or no backbone) keep the default so switching to a
        // pretrained backbone in the dialog starts with weights on.
        pretrainedWeights: ["convnext", "swint"].includes(activeBackbone.toLowerCase())
          ? typeof unetConfig.pre_trained_weights === "string" && unetConfig.pre_trained_weights.length > 0
          : true,
        vit: readVitSettings(backboneConfig, optimizer),
        prompts: readPromptSettings(preprocessing, headConfigs),
        qat: readQatSettings(trainer),
        embedding: readEmbeddingSettings({ model: modelConfig, data: dataConfig, trainer }),
        cropExtras: readCropHeadExtras(headConfigs),
        outputStride,
        anchorPart,
        centroidMethod,
        confmapsLossWeight,
        pafsLossWeight,
        classLossWeight,
        pafsSigma: num(pafsCfg.sigma, 15.0),
        pafsOutputStride: num(pafsCfg.output_stride, 1),
        classMapsSigma: num(classMapsCfg.sigma, 5.0),
        classMapsOutputStride: num(classMapsCfg.output_stride, 1),
        classVectorsFcLayers: num(classVectorsCfg.num_fc_layers, 1),
        classVectorsFcUnits: num(classVectorsCfg.num_fc_units, 64),
        classVectorsGlobalPool: classVectorsCfg.global_pool !== false,
        rotationPreset,
        rotationCustomAngle: rotationPreset === "custom" ? Math.abs(rotMax) : 45,
        scaleEnabled,
        scaleMin: typeof geoCfg.scale_min === "number" ? geoCfg.scale_min : 0.9,
        scaleMax: typeof geoCfg.scale_max === "number" ? geoCfg.scale_max : 1.1,
        uniformNoiseEnabled: uniformP > 0,
        uniformNoiseMin: typeof intCfg.uniform_noise_min === "number" ? intCfg.uniform_noise_min : INTENSITY_DEFAULTS.uniformNoiseMin,
        uniformNoiseMax: typeof intCfg.uniform_noise_max === "number" ? intCfg.uniform_noise_max : INTENSITY_DEFAULTS.uniformNoiseMax,
        gaussianNoiseEnabled: gaussP > 0,
        gaussianNoiseMean: typeof intCfg.gaussian_noise_mean === "number" ? intCfg.gaussian_noise_mean : INTENSITY_DEFAULTS.gaussianNoiseMean,
        gaussianNoiseStd: typeof intCfg.gaussian_noise_std === "number" ? intCfg.gaussian_noise_std : INTENSITY_DEFAULTS.gaussianNoiseStd,
        contrastEnabled: contrastP > 0,
        contrastMin: typeof intCfg.contrast_min === "number" ? intCfg.contrast_min : INTENSITY_DEFAULTS.contrastMin,
        contrastMax: typeof intCfg.contrast_max === "number" ? intCfg.contrast_max : INTENSITY_DEFAULTS.contrastMax,
        brightnessEnabled: brightnessP > 0,
        brightnessMin: typeof intCfg.brightness_min === "number" ? intCfg.brightness_min : INTENSITY_DEFAULTS.brightnessMin,
        brightnessMax: typeof intCfg.brightness_max === "number" ? intCfg.brightness_max : INTENSITY_DEFAULTS.brightnessMax,
        flipEnabled: typeof geoCfg.flip_p === "number" && geoCfg.flip_p > 0,
        flipProbability:
          typeof geoCfg.flip_p === "number" && geoCfg.flip_p > 0 && geoCfg.flip_p <= 1
            ? geoCfg.flip_p
            : defaultHyperparams.flipProbability,
        cropSize: typeof preprocessing.crop_size === "number" ? preprocessing.crop_size : null,
        randomSeed: typeof trainer.seed === "number" ? trainer.seed : null,
        optimizerName: typeof trainer.optimizer_name === "string" && trainer.optimizer_name.toLowerCase() === "adamw" ? "AdamW" : "Adam",
        trainStepsPerEpoch:
          typeof trainer.train_steps_per_epoch === "number" && trainer.train_steps_per_epoch > 0
            ? trainer.train_steps_per_epoch
            : null,
        minTrainStepsPerEpoch: num(trainer.min_train_steps_per_epoch, defaultHyperparams.minTrainStepsPerEpoch),
        stopOnPlateau: earlyStopping.stop_training_on_plateau !== false,
        plateauMinDelta: typeof earlyStopping.min_delta === "number" ? earlyStopping.min_delta : 1e-08,
        onlineMining: ohkmCfg.online_mining === true,
        minHardKeypoints: typeof ohkmCfg.min_hard_keypoints === "number" ? ohkmCfg.min_hard_keypoints : 2,
        maxHardKeypoints: typeof ohkmCfg.max_hard_keypoints === "number" ? ohkmCfg.max_hard_keypoints : null,
        hardToEasyRatio: typeof ohkmCfg.hard_to_easy_ratio === "number" ? ohkmCfg.hard_to_easy_ratio : 2.0,
        lossScale: typeof ohkmCfg.loss_scale === "number" ? ohkmCfg.loss_scale : 5.0,
        lrSchedulerType,
        stepLRStepSize: typeof stepLRCfg.step_size === "number" ? stepLRCfg.step_size : 10,
        stepLRGamma: typeof stepLRCfg.gamma === "number" ? stepLRCfg.gamma : 0.1,
        reduceLRThreshold: typeof reduceLRCfg.threshold === "number" ? reduceLRCfg.threshold : 1e-6,
        reduceLRThresholdMode: reduceLRCfg.threshold_mode === "rel" ? "rel" : "abs",
        reduceLRCooldown: typeof reduceLRCfg.cooldown === "number" ? reduceLRCfg.cooldown : 3,
        reduceLRPatience: typeof reduceLRCfg.patience === "number" ? reduceLRCfg.patience : 5,
        reduceLRFactor: typeof reduceLRCfg.factor === "number" ? reduceLRCfg.factor : 0.5,
        reduceLRMinLR: typeof reduceLRCfg.min_lr === "number" ? reduceLRCfg.min_lr : 1e-8,
        cosineWarmupEpochs: typeof cosineLRCfg.warmup_epochs === "number" ? cosineLRCfg.warmup_epochs : 5,
        cosineWarmupStartLR: typeof cosineLRCfg.warmup_start_lr === "number" ? cosineLRCfg.warmup_start_lr : 0.0,
        cosineEtaMin: typeof cosineLRCfg.eta_min === "number" ? cosineLRCfg.eta_min : 0.0,
        linearWarmupEpochs: typeof linearLRCfg.warmup_epochs === "number" ? linearLRCfg.warmup_epochs : 5,
        linearWarmupStartLR: typeof linearLRCfg.warmup_start_lr === "number" ? linearLRCfg.warmup_start_lr : 0.0,
        linearEndLR: typeof linearLRCfg.end_lr === "number" ? linearLRCfg.end_lr : 0.0,
        trainingMode: detectedTrainingMode,
        // Performance/machine-specific settings — never taken from the
        // uploaded file, always this computer's training defaults
        // (Preferences ▸ Compute; applied below by withTrainingDefaults,
        // these are placeholders). A profile trained on
        // someone else's machine (e.g. `trainer_accelerator: mps` from a Mac,
        // or a data_pipeline_fw/num_workers tuned for a different machine's
        // RAM/disk/CPU) shouldn't silently populate these here (same
        // rationale as legacy's `_load_config` stripping accelerator/devices/
        // workers as "system_specific_keys" — dataPipeline gets the same
        // treatment for the same reason, even though legacy doesn't call it
        // out by that name).
        accelerator: defaultHyperparams.accelerator,
        trainerStrategy: defaultHyperparams.trainerStrategy,
        dataPipeline: defaultHyperparams.dataPipeline,
        dataloaderWorkers: defaultHyperparams.dataloaderWorkers,
        numDevices: defaultHyperparams.numDevices,
        deviceIndices: defaultHyperparams.deviceIndices,
        // Checkpoint saving — sleap-nn's own default is save_top_k=1 (best
        // model on), save_last=None (off), so an absent key means "on"/"off"
        // respectively, matching those real defaults.
        saveBestModel: typeof modelCkpt.save_top_k === "number" ? modelCkpt.save_top_k !== 0 : true,
        saveLastModel: modelCkpt.save_last === true,
        saveTopKCount:
          typeof modelCkpt.save_top_k === "number" && modelCkpt.save_top_k !== 0
            ? modelCkpt.save_top_k
            : 1,
        checkpointMonitor: typeof modelCkpt.monitor === "string" ? modelCkpt.monitor : "val/loss",
        checkpointMode: modelCkpt.mode === "max" ? "max" : "min",
        // Visualization — absent means "on" here (this app's own default,
        // not sleap-nn's raw False default — see defaultHyperparams above).
        visualizePredictions: trainer.visualize_preds_during_training !== false,
        keepVizImages: trainer.keep_viz !== false,
        colorMode: preprocessing.ensure_rgb === true
          ? "rgb"
          : preprocessing.ensure_grayscale === true
            ? "grayscale"
            : "auto",
        evalEnabled: evalConfig.enabled === true,
        evalFrequency: typeof evalConfig.frequency === "number" ? evalConfig.frequency : 1,
        evalOksStddev: typeof evalConfig.oks_stddev === "number" ? evalConfig.oks_stddev : 0.025,
        evalOksScale: typeof evalConfig.oks_scale === "number" ? evalConfig.oks_scale : null,
        evalMatchThreshold: typeof evalConfig.match_threshold === "number" ? evalConfig.match_threshold : 50.0,
        wandbUploadViz: wandb.save_viz_imgs_wandb === true,
        wandbPrevRunId: typeof wandb.prv_runid === "string" ? wandb.prv_runid : "",
        wandbGroup: typeof wandb.group === "string" ? wandb.group : "",
        wandbMode: wandb.wandb_mode === "offline" ? "offline" : "online",
        wandbApiKey: typeof wandb.api_key === "string" ? wandb.api_key : "",
        bboxSource:
          dataConfig.bbox_source === "bboxes" ||
          dataConfig.bbox_source === "instances" ||
          dataConfig.bbox_source === "masks"
            ? dataConfig.bbox_source
            : "auto",
        bboxPadding: typeof dataConfig.bbox_padding === "number" ? dataConfig.bbox_padding : 0,
        cropMode: preprocessing.crop_mode === "bbox" ? "bbox" : "fixed",
        cropBboxAspect:
          preprocessing.crop_bbox_aspect === "letterbox" || preprocessing.crop_bbox_aspect === "stretch"
            ? preprocessing.crop_bbox_aspect
            : "square",
        cropBboxPadding:
          typeof preprocessing.crop_bbox_padding === "number" ? preprocessing.crop_bbox_padding : 0.1,
        cropBboxMinSize:
          typeof preprocessing.crop_bbox_min_size === "number" ? preprocessing.crop_bbox_min_size : null,
        ...parseDetrHyperparams(modelConfig, preprocessing, headConfigs),
        ...parseDetectorOptions(dataConfig, evalConfig),
        ignoreBoxCategory:
          typeof dataConfig.ignore_box_category === "string" && dataConfig.ignore_box_category ? dataConfig.ignore_box_category : null,
        ignoreBoxMinCover: typeof dataConfig.ignore_box_min_cover === "number" ? dataConfig.ignore_box_min_cover : 0.5,
      };
      // This computer's machine settings, and the default W&B entity/project
      // where the config names none (Preferences ▸ Compute).
      const hyperparams = withTrainingDefaults(
        parsedHyperparams,
        sanitizeTrainingDefaults(useAppStore.getState().trainingDefaults),
      );

      // Deliberately NOT auto-filling trainingLabelsPath/validationLabelsPath
      // from the uploaded config's data_config.*_labels_path here — those are
      // specific to whatever machine/project the config came from (same
      // "machine/session-specific, never taken from the file" rationale as
      // runName/accelerator/numDevices above). Training data should always
      // come from the currently loaded project, not a stale path baked into
      // an imported profile.

      return {
        filename,
        content: sanitizedContent,
        modelType: detectedModelType,
        slot,
        hyperparams,
        originalHyperparams: { ...hyperparams },
        hasTrainedModel,
        checkpointPath,
      };
    } catch (err) {
      console.warn("[training] Failed to parse YAML:", err);
      return null;
    }
  },

  reset: () =>
    set((state) => ({
      ...initialState,
      config: { ...initialConfig },
      resetSeq: state.resetSeq + 1,
    })),

  startTraining: async (opts?: RemoteTrainingOptions | LocalTrainingOptions) => {
    // One sleap-nn subprocess at a time: Cancel kills whichever is running.
    if (get().dryRun?.status === "running") return;
    const remoteOpts = opts && "remote" in opts ? opts : undefined;
    // One target's run of a queue (a skeleton, or the drawn boxes): trains on
    // a copy of the project with only that target's labels (see
    // skeletonTrainingQueue.ts and targetTrainingCopy.ts).
    const targetRun = opts?.targetRun ?? null;
    // A single run reads the whole project: refuse one that really uses
    // several different skeletons (a worker-side file is its own).
    if (!targetRun && remoteOpts?.labelsSource !== "worker-file" && (await blockedByMultiSkeleton("Training"))) return;
    const localOpts = opts && !("remote" in opts) ? opts as LocalTrainingOptions : undefined;
    // A skeleton's run trains with that skeleton's own settings.
    let config = withRunMaxEpochs(targetRun?.config ?? get().config, localOpts?.maxEpochs);
    // The box row learns its picked classes from the drawn boxes.
    if (targetRun?.kind === "boxes") config = boxTargetRunConfig(config, targetRun.categories);
    const skq = targetRun ? await import("@/lib/skeletonTrainingQueue") : null;
    if (targetRun && skq) {
      const problem =
        remoteOpts?.labelsSource === "worker-file" || (!remoteOpts && config.trainingLabelsPath)
          ? "Training one target at a time needs this window's labels, not a separate labels file."
          : config.configs.some((c) => c.reuse?.model)
            ? "Reusing a trained model isn't supported when training several targets: uncheck \"Use a trained model\"."
            : null;
      if (problem) {
        set({ status: "error", error: problem });
        return;
      }
      // An anchor node this skeleton doesn't have (a mouse "thorax" on a
      // 1-node pellet) falls back to the instance's midpoint.
      config = {
        ...config,
        configs: config.configs.map((c) => {
          const anchorPart = skq.anchorPartForSkeleton(c.hyperparams.anchorPart, targetRun.skeleton);
          return anchorPart === c.hyperparams.anchorPart ? c : { ...c, hyperparams: { ...c.hyperparams, anchorPart } };
        }),
      };
    }
    // A job that uses the open project (its labels, or predictions merged back
    // into it): a View only project asks to allow editing first (Cancel stops
    // the job), and when the job reads a 2.x downgrade copy (sleap-nn < 0.4.0a5 /
    // unknown, here or on the worker), nodes not labeled are announced as
    // hidden. sleap-nn >= 0.4.0a5 reads the app's SLP 3.0 files (node_loss_mask).
    if (remoteOpts?.labelsSource !== "worker-file") {
      const [{ confirmJobFromProject }, { useAppStore }, { localSleapNnSupportsSlp3 }] =
        await Promise.all([
          import("@/lib/slpAccess"),
          import("@/stores/appStore"),
          import("@/lib/jobLabelsFile"),
        ]);
      const readsOpenProject =
        remoteOpts || targetRun
          ? true
          : (await localTrainingLabelsPath(config)) === useAppStore.getState().projectPath;
      const readsSlp3 = remoteOpts
        ? await workerReadsSlp3(remoteOpts.workerId)
        : await localSleapNnSupportsSlp3();
      const buildsFromProject = readsOpenProject && !readsSlp3;
      if (!(await confirmJobFromProject("training", { buildsFromProject }))) return;
    }

    // Local sleap-nn reads the labels file from disk; don't let it silently
    // train on a stale project file while the window holds unsaved labels.
    // (A skeleton's run reads a copy written from this window's labels.)
    if (!remoteOpts && !targetRun) {
      const { confirmSaveBeforeRun } = await import("@/lib/unsavedGuard");
      if (!(await confirmSaveBeforeRun(await localTrainingLabelsPath(config), "training"))) return;
    }

    // Build model progress entries from per-config hyperparams. A stage set
    // to "Use a trained model" isn't trained (PyQt's `dont_retrain`): it gets
    // no progress entry, and its model joins post-training inference below.
    const slots = getConfigSlots(config.modelType);
    const trainSlots = slotsToTrain(slots, config.configs);
    const reusedLines = slots.flatMap((slot) => {
      const model = config.configs.find((c) => c.slot === slot)?.reuse?.model;
      return model
        ? [`— Using trained model for ${getSlotLabel(slot, config.modelType).replace(" Config", "")} (not retraining): ${model.path}`]
        : [];
    });
    const models: ModelProgress[] = trainSlots.map((slot) => {
      const cf = config.configs.find((c) => c.slot === slot);
      const stage = getSlotLabel(slot, config.modelType).replace(" Config", "");
      return {
        ...emptyModelProgress(skq?.skeletonModelLabel(targetRun, stage) ?? stage, cf?.hyperparams.maxEpochs ?? 100),
        plateauPatience: cf?.hyperparams.earlyStoppingPatience ?? null,
        plateauMinDelta: cf?.hyperparams.plateauMinDelta ?? null,
      };
    });

    set({
      status: "running",
      error: null,
      stderrTail: [],
      startedAt: Date.now(),
      _stopRequested: false,
      _isRemote: !!remoteOpts?.remote,
      _remoteRunId: remoteOpts?.remote ? crypto.randomUUID() : null,
      models,
      currentModelIndex: 0,
      wandbUrl: null,
      modelOutputDirs: [],
      pipelineModelDirs: [],
      pipelineExportDir: null,
      // A queue keeps one log across its skeletons' runs.
      log: targetRun
        ? appendLog(
            targetRun.index > 0 ? get().log : reusedLines,
            `── ${targetRun.name}: ${targetRun.reidFor ? "run" : targetRun.kind === "boxes" ? "target" : "skeleton"} ${targetRun.index + 1} of ${targetRun.total} ──`,
          )
        : reusedLines,
      remoteDownload: null,
      relayBlockedUpload: null,
      postTrainingInference: null,
      dryRun: null,
      // A single run drops a finished queue's summary.
      ...(targetRun ? {} : { skeletonQueue: null }),
    });

    if (remoteOpts?.remote) {
      const { useConnectStore } = await import("@/stores/connectStore");
      const { remoteTrainingVersionProblem } = await import("@/lib/remoteVersionGuard");
      let wInfo: WorkerInfo | undefined = useConnectStore.getState().workerInfo?.[remoteOpts.workerId];
      if (isBboxModelType(config.modelType)) {
        // Box models need a fresh `worker.info` (not the Connect window's
        // cached one) so version, features, and backbones checks run against
        // live worker state before anything is uploaded.
        try {
          const freshInfo = await (await useConnectStore.getState().clientFor(remoteOpts.workerId)).workerInfo();
          useConnectStore.setState((st) => ({ workerInfo: { ...st.workerInfo, [remoteOpts.workerId]: freshInfo } }));
          wInfo = freshInfo;
        } catch (err) {
          set({
            status: "error",
            error: `Couldn't ask the worker which sleap-nn it has: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
      } else if (!wInfo && useConnectStore.getState().connectionStatus === "connected") {
        await useConnectStore.getState().refreshWorkerInfo?.(remoteOpts.workerId).catch(() => {});
        wInfo = useConnectStore.getState().workerInfo?.[remoteOpts.workerId];
      }
      const wantsInference = !!remoteOpts.inferenceTarget && remoteOpts.inferenceTarget !== "nothing";
      const versionProblem = remoteTrainingVersionProblem({
        modelType: config.modelType,
        configs: config.configs,
        workerInfo: wInfo,
        postInference: wantsInference,
        labelsSource: remoteOpts.labelsSource,
        isSlp3Labels: remoteOpts.isSlp3Labels,
      });
      if (versionProblem) {
        set({ status: "error", error: versionProblem });
        return;
      }
    }

    const stageLabel = (slot: string) => getSlotLabel(slot, config.modelType).replace(" Config", "");
    const reuseProblem = reuseStartProblem(slots, config.configs, stageLabel, {
      remote: !!remoteOpts?.remote,
      inferenceTarget: remoteOpts ? remoteOpts.inferenceTarget : localOpts?.inferenceTarget,
    });
    if (reuseProblem) {
      set({ status: "error", error: reuseProblem });
      return;
    }
    if (slots.length !== slotsToTrain(slots, config.configs).length) {
      // The stages that train must match the reused model's anchor part /
      // box settings, whatever was edited since it was picked.
      const pinned = applyReusePins(config.modelType, config.configs);
      if (pinned !== config.configs) {
        set((s) => ({ config: { ...s.config, configs: pinned } }));
        config = withRunMaxEpochs(get().config, localOpts?.maxEpochs);
      }
      // Re-check the picks now: a folder may have moved since, or the pick
      // may come from another project. Locally the folder is re-read; the
      // skeleton is checked unless the labels are a worker-side file.
      const { useAppStore } = await import("@/stores/appStore");
      const projectNodes =
        remoteOpts?.labelsSource === "worker-file"
          ? null
          : (useAppStore.getState().skeleton?.nodes.map((n) => n.name) ?? null);
      const startProblem = await reusedModelsStartProblem(slots, config.configs, config.modelType, stageLabel, {
        projectNodes,
        readFolder: remoteOpts ? undefined : readLocalModelFolder,
      });
      if (startProblem) {
        set({ status: "error", error: startProblem });
        return;
      }
    }

    if (remoteOpts?.remote) {
      // ── Remote training via sleap-connect worker ──────────
      const { useConnectStore, pathRulesFor } = await import("@/stores/connectStore");
      const { submitJob, workerMounts: mounts, statWorkerPath } = useConnectStore.getState();
      const { toast } = await import("@/lib/notify");
      const workerLabel = () =>
        (useConnectStore.getState().pairedWorkers ?? []).find((w) => w.nodeId === remoteOpts.workerId)?.label ??
        remoteOpts.workerId;

      // A reused stage's model must be readable on the worker for the
      // post-training track job: translate its local folder with the same
      // shared-folder / path-rule logic videos use, and refuse up front
      // (before anything is uploaded or trained) if the worker can't see it.
      const reusedWorkerPaths = new Map<string, string>();
      const remoteInferenceTarget = remoteOpts.inferenceTarget;
      const reusedLocalPaths = config.configs
        .filter((c) => slots.includes(c.slot) && c.reuse?.model)
        .map((c) => c.reuse!.model!.path);
      if (remoteInferenceTarget && remoteInferenceTarget !== "nothing" && reusedLocalPaths.length > 0) {
        const { checkVideoVisibility } = await import("@/lib/remoteVisibility");
        const seen = await checkVideoVisibility(reusedLocalPaths, {
          rules: pathRulesFor(remoteOpts.workerId),
          mounts: mounts.map((m) => m.path),
          stat: (p) => statWorkerPath(p),
        });
        const hidden = seen.filter((v) => !v.visible || !v.worker);
        if (hidden.length > 0) {
          set({
            status: "error",
            error:
              `The worker can't see the trained model you chose to reuse (${hidden.map((v) => v.local).join(", ")}). ` +
              `Put it in a folder the worker shares, add a path rule for it, or uncheck "Use a trained model" to train that stage on the worker.`,
          });
          return;
        }
        for (const v of seen) reusedWorkerPaths.set(v.local, v.worker as string);
      }

      const { useAppStore } = await import("@/stores/appStore");
      const { labels: projectLabels, projectPath, filename } = useAppStore.getState();
      // A skeleton's run sends (and names, sizes and counts from) a copy
      // with only that skeleton's instances.
      const labels =
        targetRun && projectLabels
          ? (await import("@/lib/targetTrainingCopy")).trainingCopyForTarget(projectLabels, targetRun)
          : projectLabels;

      const { projectTag } = await import("@/lib/projectTag");
      // A browser-opened project has no path: keep its id (what "my runs"
      // matches on) but name it after the file, not "untitled.slp".
      const tag = projectTag(projectPath);
      const project = projectPath || !filename ? tag : { ...tag, name: filename };

      // Which videos get post-training inference. `undefined` = unrestricted
      // (every video) — the "worker-file" default and most "window" runs;
      // only narrowed below when sending labels content and the worker can't
      // see every video.
      let allowedVideoIndices: number[] | undefined;
      let labelsPathField: string | undefined;
      let labelsContentField: string | null | undefined;
      let labelsUrlField: string | undefined;

      if (remoteOpts.labelsSource === "worker-file") {
        // Pre-PR3 behavior, unchanged: a path the worker can already read
        // directly — no visibility check, no embedding, nothing to restrict.
        labelsPathField = remoteOpts.workerLabelsPath;
      } else {
        // "window": send THIS window's own labels (unsaved edits included).
        // If this is an unmodified remote `.pkg.slp` (e.g. SLEAP Share) and
        // the worker supports `labels_url`, let the worker stream & cache it
        // directly instead of buffering gigabytes through the browser.
        if (!labels) {
          set({ status: "error", error: "No project loaded to train from" });
          return;
        }

        const {
          projectEmbeddedIndices,
          projectVideoPaths,
          checkVideoVisibility,
        } = await import("@/lib/remoteVisibility");
        const { buildRemoteLabelsPayload } = await import("@/lib/remoteLabelsPayload");
        const { canUseRemoteLabelsUrl } = await import("@/lib/remoteLabelsUrl");
        const { projectFileIsFormat3 } = await import("@/lib/jobLabelsFile");
        const { sleapNnSupportsSlp3 } = await import("@/lib/sleapNnVersion");
        const { useSleapShareStore } = await import("@/stores/sleapShareStore");

        let visibility = remoteOpts.visibility;
        if (!visibility) {
          visibility = await checkVideoVisibility(projectVideoPaths(labels), {
            rules: pathRulesFor(remoteOpts.workerId),
            mounts: mounts.map((m) => m.path),
            embeddedIndices: projectEmbeddedIndices(labels),
            stat: (p) => statWorkerPath(p),
          });
        }

        let wInfo = useConnectStore.getState().workerInfo?.[remoteOpts.workerId];
        if (!wInfo) {
          await useConnectStore
            .getState()
            .refreshWorkerInfo?.(remoteOpts.workerId)
            .catch(() => {});
          wInfo = useConnectStore.getState().workerInfo?.[remoteOpts.workerId];
        }

        const { activeRemoteUrl, activeRemoteHeaders } = useSleapShareStore.getState();
        const { hasChanges } = useAppStore.getState();
        const urlDecision = canUseRemoteLabelsUrl({
          activeRemoteUrl,
          activeRemoteHeaders,
          // The worker can't filter a downloaded file to one skeleton: a
          // skeleton's run always sends its own copy, like unsaved edits.
          hasChanges: hasChanges || !!targetRun,
          workerFeatures: wInfo?.features,
          visibility,
          workerCantReadSlp3: projectFileIsFormat3(labels) && !sleapNnSupportsSlp3(wInfo?.sleapNnVersion),
        });

        if (urlDecision.eligible) {
          labelsUrlField = urlDecision.url;
          set((s) => ({
            remoteDownload: {
              phase: "downloading",
              source: urlDecision.displayLabel,
              downloadedLabel: null,
              totalLabel: null,
              percent: null,
            },
            log: appendLog(
              s.log,
              `— Worker will download labels directly from ${urlDecision.displayLabel} (no browser upload)...`,
            ),
          }));
        } else {
        const targetSlpVersion = sleapNnSupportsSlp3(wInfo?.sleapNnVersion) ? "v3" : "v2";
        const embedFramesToPredict = !!remoteOpts.embedFramesToPredict;
        let payload: Awaited<ReturnType<typeof buildRemoteLabelsPayload>>;
        try {
          payload = await buildRemoteLabelsPayload(labels, visibility, {
            embedFramesToPredict,
            slpVersion: targetSlpVersion,
          });
        } catch (err) {
          // A real decode+encode path (one getFrame+PNG-encode per labeled
          // frame of a hidden video — see collectEncodedFrames) with real
          // failure modes (an unreadable video backend, a corrupt frame).
          // Left uncaught, `status` would stay stuck at "running" forever
          // (set above, before this block) with nothing downstream to reset
          // it — the UI would show an endless in-progress spinner for a
          // failure that never even reached the worker.
          set({
            status: "error",
            error: `Failed to prepare labels for the worker: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }

        const isPurePackage = visibility.length > 0 && visibility.every((v) => v.embedded);
        // Relayed bulk-transfer guard: block > 5 MB inline uploads on settled relayed
        // iroh links by default (with slow override up to 50 MB, hard-blocked > 50 MB).
        const connectSnap = useConnectStore.getState();
        const workerRoute =
          connectSnap.connections?.[remoteOpts.workerId]?.route ?? connectSnap.activeTransport;
        const workerPathInfo = connectSnap.connectionPaths?.[remoteOpts.workerId];
        const relayDecision = evaluateRelayTransferGuard({
          route: workerRoute,
          pathInfo: workerPathInfo,
          bytes: payload.bytes,
        });
        if (
          relayDecision.kind === "block-hard" ||
          (relayDecision.kind === "warn-overridable" && !remoteOpts.allowRelayedOverride)
        ) {
          set({
            status: "idle",
            relayBlockedUpload: {
              workerId: remoteOpts.workerId,
              workerLabel: workerLabel(),
              decision: relayDecision,
              retryOpts: remoteOpts,
            },
          });
          return;
        }

        if (payload.bytes > LABELS_EMBED_HARD_CAP_BYTES) {
          set({
            status: "error",
            error: isPurePackage
              ? `This package file is too large to upload inline ` +
                `(${formatBytes(payload.bytes)}, over the ${formatBytes(LABELS_EMBED_HARD_CAP_BYTES)} cap). ` +
                `Copy the .pkg.slp to ${workerLabel()} and choose "Use copies on ${workerLabel()}" instead.`
              : `This project's labeled frames are too large to send inline ` +
                `(${formatBytes(payload.bytes)}, over the ${formatBytes(LABELS_EMBED_HARD_CAP_BYTES)} cap) ` +
                `since the worker can't see one or more of the videos directly. Place them on storage the ` +
                `worker can access, or locate them on the worker, then try again.`,
          });
          return;
        }

        if (payload.bytes > LABELS_EMBED_WARN_BYTES) {
          const frameCount = countUserLabeledFrames(labels);
          const proceed = await confirmDialog({
            title: "Large upload",
            message: isPurePackage
              ? `Uploading this package inline (~${formatBytes(payload.bytes)}). This may take a while.\n\n` +
                `If this package is already on ${workerLabel()}, cancel and choose "Use copies on ${workerLabel()}" ` +
                `to train directly without uploading.`
              : `Sending ${frameCount ?? "all"} labeled frames inline (~${formatBytes(payload.bytes)}), ` +
                `since the worker can't see one or more of the videos directly. This may take a while.\n\n` +
                `If the worker can reach these videos on shared storage instead, cancel and locate them ` +
                `there for a faster, lighter submission.`,
            confirmLabel: "Send anyway",
            cancelLabel: "Cancel",
          });
          if (!proceed) {
            set({ status: "idle" });
            return;
          }
        }

        if (payload.unavailableVideos.length > 0) {
          const n = payload.unavailableVideos.length;
          const proceed = await confirmDialog({
            title: "Some videos can't be read",
            message: `${n} video${n === 1 ? "" : "s"} can't be read here or on the worker; their frames will be skipped. Train anyway?`,
            confirmLabel: "Train anyway",
            cancelLabel: "Cancel",
          });
          if (!proceed) {
            set({ status: "idle" });
            return;
          }
        }

        labelsContentField = payload.labelsContent;

        // Post-training inference coverage: every video visible or already
        // embedded in a package, or embedding "frames to predict" for a
        // suggestions-only run (or user-labeled frames, which are always
        // embedded), means the worker has pixels for every video — nothing to
        // restrict. Otherwise restrict to videos visible on disk or embedded.
        const allCovered = visibility.every((v) => v.visible || v.embedded);
        const embedsEverythingForSuggestions =
          embedFramesToPredict && remoteOpts.inferenceTarget === "suggestions";
        const embedsEverythingForUserLabeled =
          remoteOpts.inferenceTarget === "user_labeled" &&
          payload.unavailableVideos.length === 0;
        if (!allCovered && !embedsEverythingForSuggestions && !embedsEverythingForUserLabeled) {
          allowedVideoIndices = visibility
            .filter((v) => v.visible || v.embedded)
            .map((v) => v.index);
        }
        }
      }

      // Build TrainJobSpec — apply hyperparam overrides to YAML. See
      // resolveRemoteRunName/resolveRemoteMaxStride's own docs for why these
      // must be resolved client-side before serializing. `runTimestamp` is
      // shared across every model below so a split multi-model pipeline's
      // run names all carry the exact same timestamp.
      const runTimestamp = formatRunTimestamp();
      const remoteDetectedChannels = detectVideoChannels(labels);

      // Jobs are submitted (and, for a multi-model pipeline, split) in
      // `config_contents` order, so build it in slot order: job i then
      // trains model i (`models[i]`), and its worker-side model dir lands at
      // position i of the post-training track job's `model_paths` — the
      // pipeline order sleap-nn expects (centroid before centered_instance).
      const orderedConfigs = trainSlots
        .map((slot) => config.configs.find((c) => c.slot === slot))
        .filter((c): c is ConfigFile => !!c);

      const spec: TrainJobSpec = {
        type: "train",
        config_contents: orderedConfigs.map((c) =>
          applyHyperparamsToYaml(
            c.content,
            {
              ...c.hyperparams,
              runName: skq && targetRun
                ? skq.skeletonRunName(
                    resolveRemoteRunName(c.hyperparams, c.modelType, labels, { runTimestamp }),
                    targetRun.tag,
                    !!c.hyperparams.runName,
                  )
                : resolveRemoteRunName(c.hyperparams, c.modelType, labels, { runTimestamp }),
            },
            c.checkpointPath,
            resolveRemoteMaxStride(c.hyperparams, labels),
            resolveInputChannels(c.hyperparams.colorMode, remoteDetectedChannels),
            // Only a "window" run trains on the open project; a worker file's
            // skeleton and tracks aren't known here.
            { project: remoteOpts.labelsSource === "worker-file" ? null : projectHeadContext(labels) },
          ),
        ),
        model_types: orderedConfigs.map((c) => c.modelType),
        labels_path: labelsPathField,
        labels_content: labelsContentField,
        ...(labelsUrlField ? { labels_url: labelsUrlField } : {}),
        val_labels_path: remoteOpts.valLabelsPath || undefined,
        project,
        ...(remoteOpts.labelsSource === "window" && remoteOpts.outputDir
          ? { output_dir: remoteOpts.outputDir }
          : {}),
      };

      set((state) => ({
        models: state.models.map((m, i) =>
          i === 0 ? { ...m, status: "running" as const } : m,
        ),
      }));

      // Worker job.log lines take the same buffered, coalesced path as local
      // stdout (one store update per flush, never per line).
      const logFlusher = createLogFlusher(set, get);
      const onLogLine = (line: string, isProgress?: boolean) => {
        if (line.includes("wandb.ai/")) {
          const urlMatch = line.match(/(https:\/\/[^\s"}\]>)]+)/);
          const safeUrl = sanitizeWandbUrl(urlMatch?.[1]);
          if (safeUrl && get().wandbUrl !== safeUrl) set({ wandbUrl: safeUrl });
        }
        const prevDl = get().remoteDownload;
        const nextDl = parseDownloadLogLine(line, prevDl);
        if (nextDl !== prevDl) {
          set({ remoteDownload: nextDl });
        }
        logFlusher.push(line, isProgress);
      };

      try {
        const trainResults: JobResult[] = [];
        const result = await submitJob(spec, onLogLine, {
          ...(get()._remoteRunId ? { run: { id: get()._remoteRunId as string } } : {}),
          onTelemetry: (telemetry, jobIndex) => get().applyRemoteTelemetry(jobIndex, telemetry),
          onModelComplete: (modelResult) => {
            trainResults.push(modelResult);
            // Attribute lines still buffered from the finished model to it,
            // before the current model advances.
            logFlusher.flush(get().currentModelIndex);
            set((s) => {
              const idx = s.currentModelIndex;
              const nextIdx = idx + 1;
              return {
                currentModelIndex: nextIdx,
                models: s.models.map((m, i) =>
                  i === idx && m.status === "running"
                    ? { ...m, status: "completed" as const }
                    : i === nextIdx && m.status === "pending"
                      ? { ...m, status: "running" as const }
                      : m,
                ),
                log: appendLog(s.log, `— ${s.models[idx]?.label} completed, starting ${s.models[nextIdx]?.label ?? "next model"}...`),
              };
            });
          },
        });
        logFlusher.flush();

        if (!result.success) {
          // The user's own Cancel already set TRAINING_CANCELLED; the run
          // ending is that cancel landing, not a failure to report.
          if (get().error === TRAINING_CANCELLED) return;
          const message = result.error || "Training failed";
          set((s) => ({
            status: "error",
            error: message,
            models: s.models.map((m) =>
              m.status === "running"
                ? { ...m, status: "failed" as const }
                : m,
            ),
          }));
          toast.error(`Training on ${workerLabel()} failed`, { description: message });
          return;
        }
        trainResults.push(result);

        // Only mark models that actually ran as completed; leave pending
        // models as-is (e.g. after stop early).
        set((s) => ({
          models: s.models.map((m) =>
            m.status === "running"
              ? { ...m, status: "completed" as const }
              : m,
          ),
        }));

        // ── Post-training inference (separate track job) ──────
        // The worker never runs inference inside a train job. Once every
        // model has trained, submit one track job against the labels file
        // the worker trained on, with every trained model in pipeline order.
        const inferenceTarget = remoteOpts.inferenceTarget;
        if (inferenceTarget && inferenceTarget !== "nothing") {
          if (allowedVideoIndices?.length === 0) {
            // "window" mode restricted coverage to visible videos, and none
            // are — no point submitting a track job for nothing.
            const message = "Videos aren't visible on the worker — inference skipped";
            set((s) => ({
              postTrainingInference: { status: "skipped", message, pendingMerge: null, merged: false },
              log: appendLog(s.log, `— ${message}`),
            }));
          } else {
          const trainedDirs = trainResults.map((r) => r.modelDir);
          // Reused stages slot in at their pipeline position, by worker path.
          const modelDirs = pipelineModelPaths(
            slots,
            config.configs,
            trainedDirs,
            (m) => reusedWorkerPaths.get(m.path) ?? m.path,
          );
          const dataPath = trainResults.find((r) => r.labelsPath)?.labelsPath;
          if (trainedDirs.some((d) => !d) || !dataPath) {
            const message =
              "Post-training inference skipped: the worker didn't report the trained model " +
              "location (it may need updating). Run inference from the Inference panel instead.";
            set((s) => ({
              postTrainingInference: { status: "skipped", message, pendingMerge: null, merged: false },
              log: appendLog(s.log, `— ${message}`),
            }));
          } else {
            const { video, frameIdx, frameRange: clipRange } = useAppStore.getState();
            const resolvedTarget = resolvePostTrainingTarget(inferenceTarget, {
              labels,
              video,
              frameRange: clipRange,
            });
            if ("skip" in resolvedTarget) {
              set((s) => ({
                postTrainingInference: { status: "skipped", message: resolvedTarget.skip, pendingMerge: null, merged: false },
                log: appendLog(s.log, `— ${resolvedTarget.skip}`),
              }));
            } else {
            const inferenceConfig = buildPostTrainingInferenceConfig({
              modelType: config.modelType,
              modelPaths: modelDirs,
              inferenceTarget: resolvedTarget.frameRange,
              videoIndex: resolvedTarget.videoIndex,
              sampleCount: remoteOpts.sampleCount,
              skipUserLabeled: remoteOpts.skipUserLabeled,
              existingPredictions: remoteOpts.existingPredictions,
              postInference: remoteOpts.postInference,
            });
            // Worker-file training's actual video list/frame counts live
            // only on the worker — this window may have no project open at
            // all, or a completely unrelated one — so `videoFrameCounts`
            // below must come from the worker-side file itself, not
            // whatever `labels` the open project happens to be. "window"
            // mode is unaffected: there, `labels` IS the data the worker
            // trained on.
            let frameCountLabels = labels;
            if (remoteOpts.labelsSource === "worker-file" && labelsPathField) {
              try {
                const client = await useConnectStore.getState().clientFor(remoteOpts.workerId);
                const { loadWorkerLabels } = await import("@/lib/workerLabels");
                frameCountLabels = await loadWorkerLabels(client, labelsPathField);
              } catch {
                // Keep whatever `labels` already was (if anything) as a
                // fallback — an imperfect frame count beats blocking
                // post-training inference entirely.
              }
            }
            // No path_mappings: the train labels payload already carries
            // fully-resolved video references (worker paths, or embedded
            // pixels) — there's nothing left for the worker to translate.
            const trackSpecs = buildRemoteTrackSpecs(inferenceConfig, {
              dataPath,
              pathMappings: {},
              videoFrameCounts: (frameCountLabels?.videos ?? []).map((v) => v.shape?.[0] ?? 0),
              currentFrameIdx: frameIdx ?? 0,
              activeVideoFrameCount: video?.shape?.[0] ?? 0,
              allowedVideoIndices,
            }).map((trackSpec) => ({
              ...trackSpec,
              project,
              // A "window" run's predictions go with its models (stage 4).
              ...(remoteOpts.labelsSource === "window" && remoteOpts.outputDir
                ? { output_dir: remoteOpts.outputDir }
                : {}),
            }));
            set((s) => ({
              postTrainingInference: { status: "running", message: null, pendingMerge: null, merged: false },
              log: appendLog(s.log, `— Running inference (${inferenceTarget}) on the worker with models: ${modelDirs.join(", ")}...`),
            }));
            try {
              // Tag this track job with the training run's own id (`result.runId`,
              // set by `connectStore.submitJob` above) so the Connect window's
              // Jobs tab groups it under that training run instead of showing
              // it as an unrelated card — the same grouping the worker's own
              // `post_inference` chaining (sleap-connect PR5w) gets for free.
              const inferRunOpts = result.runId
                ? { run: { id: result.runId, stage: "inference" as const } }
                : undefined;
              const inferResults: JobResult[] = [];
              for (const trackSpec of trackSpecs) {
                const r = await submitJob(trackSpec, onLogLine, inferRunOpts);
                if (!r.success) throw new Error(r.error || "inference job failed");
                inferResults.push(r);
              }
              logFlusher.flush();
              set((s) => ({
                postTrainingInference: {
                  status: "completed",
                  message: null,
                  // Not merged automatically — see PostTrainingInference.
                  pendingMerge: {
                    results: inferResults,
                    mode: inferenceConfig.existingPredictions,
                    trackOnly: false,
                    videoTargets: trackSpecs.map((t) => videoTargetOf(t.video_index)),
                  },
                  merged: false,
                },
                log: appendLog(s.log, "— Inference complete. Use Fetch & Load to merge the predictions into the project."),
              }));
            } catch (e) {
              logFlusher.flush();
              // The user's own Cancel ended the inference job: not a failure.
              const canceled = get().error === TRAINING_CANCELLED;
              const message = canceled
                ? "Post-training inference canceled"
                : `Post-training inference failed: ${e instanceof Error ? e.message : String(e)}`;
              set((s) => ({
                postTrainingInference: {
                  status: canceled ? "skipped" : "error",
                  message,
                  pendingMerge: null,
                  merged: false,
                },
                log: appendLog(s.log, `— ${message}`),
              }));
            }
            }
          }
          }
        }

        // A cancel during the inference job already set the terminal status.
        if (get().status === "running") {
          set({ status: "completed" });
          const pti = get().postTrainingInference;
          const pending = pti?.pendingMerge ?? null;
          toast.success(`Training on ${workerLabel()} finished`, {
            description:
              pti?.message ??
              `${trainResults.length} model${trainResults.length === 1 ? "" : "s"} trained.`,
            action: pending
              ? { label: "Fetch & Load", onClick: () => { void get().fetchAndLoadPostTrainingPredictions(); } }
              : undefined,
          });
        }
      } catch (e) {
        const message = `Remote training error: ${e instanceof Error ? e.message : String(e)}`;
        set({ status: "error", error: message });
        toast.error(`Training on ${workerLabel()} failed`, { description: message });
      } finally {
        logFlusher.stop();
      }
    } else {
      // ── Local training via subprocess ─────────────────────
      if (!isTauri) {
        set({ status: "error", error: "Training requires the desktop app" });
        return;
      }
      // "Share This Computer" running a remote job holds the GPU: refuse local
      // training up front (Rust's run_python_command enforces it too).
      {
        const { localGpuBlockReason } = await import("@/stores/managedWorkerStore");
        const blocked = await localGpuBlockReason("training");
        if (blocked) {
          set({ status: "error", error: blocked });
          return;
        }
      }

      const { runTraining, startZmqRelay, stopZmqRelay, startProgressRelay, stopProgressRelay, listenTrainingProgress } = await import("@/platform/backend");
      const labelsPath = await localTrainingLabelsPath(config);
      if (!labelsPath) {
        set({ status: "error", error: "No training labels file selected" });
        return;
      }

      // Save models next to the labels file
      const modelDir = labelsPath.replace(/[/\\][^/\\]+$/, "") + "/models";
      // What sleap-nn reads: the labels file, or the job's 2.x copy of the
      // project when its file on disk is still in SLP format 3.0 (see
      // jobLabelsFile.ts). One copy for the whole job (both heads and the
      // inference afterwards), deleted when the job ends.
      const { createJobLabelsCopy, jobLabelsPath } = await import("@/lib/jobLabelsFile");
      // A skeleton's run always reads its own copy: only that skeleton's
      // instances, written from this window's labels.
      const { useAppStore: appStoreForCopy } = await import("@/stores/appStore");
      const projectLabelsNow = appStoreForCopy.getState().labels;
      const skeletonLabels =
        targetRun && projectLabelsNow
          ? (await import("@/lib/targetTrainingCopy")).trainingCopyForTarget(projectLabelsNow, targetRun)
          : null;
      const labelsCopy = createJobLabelsCopy(
        "training",
        (line) => set((s) => ({ log: appendLog(s.log, line) })),
        targetRun && skeletonLabels ? { labels: skeletonLabels, name: targetRun.name } : undefined,
      );
      let dataLabelsPath: string;
      try {
        dataLabelsPath = skeletonLabels ? await labelsCopy.path() : await jobLabelsPath(labelsPath, labelsCopy);
      } catch (err) {
        await labelsCopy.release();
        set({
          status: "error",
          error: skeletonLabels
            ? `Couldn't write the “${targetRun?.name}” copy of the project for training: ${err instanceof Error ? err.message : String(err)}`
            : `Couldn't write a 2.x copy of the project for training: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      const trainedModelPaths: string[] = [];
      // One entry per trained stage (null when it reported no path), so the
      // reused stages can be slotted back in at their pipeline positions.
      const trainedBySlot: (string | null)[] = [];

      // Ensure sleap-nn's [export] support is installed BEFORE training when the
      // user picked an export format, so a long run isn't wasted on a missing
      // exporter. Confirmed once per session; failure is non-fatal (training still
      // runs; the post-training export just logs a failure).
      if (localOpts?.exportFormat && localOpts.exportFormat !== "none") {
        const needTrt = localOpts.exportFormat === "tensorrt";
        const already = exportSupportEnsured.onnx && (!needTrt || exportSupportEnsured.tensorrt);
        if (!already) {
          const { useEnvironmentStore } = await import("@/stores/environmentStore");
          // Ask what's actually installed first. The probe costs a bare
          // interpreter start (no torch import), which is nothing next to the
          // multi-minute tool reinstall it usually lets us skip — previously
          // every session's first format-selected run paid that reinstall even
          // with the extras already present.
          await useEnvironmentStore.getState().detectExtras();
          const have = useEnvironmentStore.getState().extras;
          const satisfied =
            !!have && !have.error && have.onnx && (!needTrt || have.tensorrt);
          if (satisfied) {
            exportSupportEnsured = { onnx: true, tensorrt: exportSupportEnsured.tensorrt || have!.tensorrt };
            set((s) => ({ log: appendLog(s.log, `— sleap-nn ${needTrt ? "ONNX + TensorRT" : "ONNX"} export support already installed.`) }));
          } else {
            set((s) => ({ log: appendLog(s.log, `— Ensuring sleap-nn ${needTrt ? "ONNX + TensorRT" : "ONNX"} export support is installed...`) }));
            await useEnvironmentStore.getState().installExportExtra(needTrt);
            if (useEnvironmentStore.getState().installStatus === "done") {
              exportSupportEnsured = { onnx: true, tensorrt: exportSupportEnsured.tensorrt || needTrt };
              set((s) => ({ log: appendLog(s.log, "— Export support ready.") }));
            } else {
              set((s) => ({ log: appendLog(s.log, "— Export support install failed — training will proceed; export may fail.") }));
            }
          }
        }
      }

      // Holder for the ZMQ progress-relay subscription; cleaned up in finally.
      let unlistenProgress: (() => void) | null = null;
      const batchBuffer: { epoch: number; batch: number; loss: number }[] = [];
      // Running mean of the current epoch's batch losses: sleap-nn sends
      // epoch_end before its LightningModule logs that epoch's `train/loss`,
      // so the `train/loss` in epoch_end N is epoch N-1's (none in epoch 0).
      const epochBatchLoss = { sum: 0, count: 0 };
      let batchFlushTimer: ReturnType<typeof setInterval> | null = null;

      // sleap-nn's tqdm progress bar repaints via carriage return many times/sec, and
      // Tauri splits stdout on \r, so each repaint arrives as its own line event —
      // buffered and coalesced by the shared log flusher, never set() per line.
      const logFlusher = createLogFlusher(set, get);
      // Recent stderr lines only, to surface the real cause in the error banner.
      const stderrTail: string[] = [];

      // Start ZMQ relay so sleap-nn can receive stop commands
      try {
        await startZmqRelay();
        console.log("[training] ZMQ relay started on port 9000");

        // Live loss telemetry: subscribe to sleap-nn's ZMQ progress (epoch loss)
        // relayed by the Rust SUB relay, and feed it into the per-model time-series.
        await startProgressRelay();
        unlistenProgress = await listenTrainingProgress((msg) => {
          let data: { event?: string; epoch?: number; batch?: number; wandb_url?: string; logs?: Record<string, number> };
          try {
            data = JSON.parse(msg);
          } catch {
            return;
          }
          const i = get().currentModelIndex;
          const ev = data.event;
          if (ev === "epoch_begin") {
            epochBatchLoss.sum = 0;
            epochBatchLoss.count = 0;
            if (typeof data.epoch === "number") get().markEpochBegin(i, data.epoch);
          } else if (ev === "epoch_end") {
            // Flush buffered batches first so epochSize (from lastBatchNumber) is fresh.
            if (batchBuffer.length > 0) {
              get().recordBatches(get().currentModelIndex, batchBuffer.splice(0, batchBuffer.length));
            }
            const logs = data.logs ?? {};
            // sleap-nn's own `train/loss` is the mean of the same batch
            // losses, so this matches it; it replaces it below an epoch later.
            const trainLoss = epochBatchLoss.count > 0 ? epochBatchLoss.sum / epochBatchLoss.count : null;
            epochBatchLoss.sum = 0;
            epochBatchLoss.count = 0;
            const valLoss = logs["val/loss"] ?? null;
            if (typeof data.epoch === "number") {
              const box = pickBoxEpochLogs(logs);
              get().recordEpoch(i, { epoch: data.epoch, trainLoss, valLoss, ...(box ? { box } : {}) });
              const previousTrainLoss = logs["train/loss"];
              if (data.epoch > 0 && typeof previousTrainLoss === "number") {
                get().setEpochTrainLoss(i, data.epoch - 1, previousTrainLoss);
              }
            }
          } else if (ev === "train_begin") {
            const safeUrl = sanitizeWandbUrl(data.wandb_url);
            if (safeUrl) set({ wandbUrl: safeUrl });
          } else if (ev === "batch_end") {
            const logs = data.logs ?? {};
            // PyQt reads logs["loss"] for batch loss (falls back to train/loss).
            const loss = logs["loss"] ?? logs["train/loss"] ?? logs["train_loss"];
            if (
              typeof data.epoch === "number" &&
              typeof data.batch === "number" &&
              typeof loss === "number"
            ) {
              batchBuffer.push({ epoch: data.epoch, batch: data.batch, loss });
            }
            // Only the step loss: `train/loss` here is still the previous epoch's.
            if (typeof logs["loss"] === "number") {
              epochBatchLoss.sum += logs["loss"];
              epochBatchLoss.count += 1;
            }
          }
        });

        // Flush buffered per-batch losses ~2x/sec so high-frequency batch_end
        // events don't thrash React (mirrors PyQt's 500ms redraw throttle).
        batchFlushTimer = setInterval(() => {
          if (batchBuffer.length === 0) return;
          const drained = batchBuffer.splice(0, batchBuffer.length);
          get().recordBatches(get().currentModelIndex, drained);
        }, 500);
      } catch (e) {
        console.error("[training] ZMQ relay failed to start:", e);
        set((s) => ({
          log: appendLog(s.log, `[warn] ZMQ relay failed: ${e instanceof Error ? e.message : String(e)} — Stop Early disabled`),
        }));
      }

      set((state) => ({
        models: state.models.map((m, i) =>
          i === 0 ? { ...m, status: "running" as const } : m,
        ),
      }));

      const { useAppStore } = await import("@/stores/appStore");
      const localLabels = skeletonLabels ?? useAppStore.getState().labels;
      const localSizeStats = computeInstanceSizeStats(localLabels);
      const cancelled = () => get().error === TRAINING_CANCELLED;

      // Hold "Share This Computer"'s GPU lock for the whole run (every model
      // plus the inference after), not just per sleap-nn call.
      let gpuHold: import("@/lib/localGpuHold").LocalGpuHold | null = null;
      try {
        gpuHold = await (await import("@/lib/localGpuHold")).beginLocalGpuHold("training");
        for (let i = 0; i < trainSlots.length; i++) {
          // A Cancel that lands between two models (top-down) has no process
          // to kill — don't start the next one.
          if (cancelled()) return;
          const cf = config.configs.find((c) => c.slot === trainSlots[i]);
          if (!cf) {
            trainedBySlot.push(null);
            continue;
          }

          set((s) => ({
            currentModelIndex: i,
            models: s.models.map((m, j) =>
              j === i ? { ...m, status: "running" as const } : m,
            ),
            log: i > 0 ? appendLog(s.log, `— Starting ${s.models[i]?.label}...`) : s.log,
          }));

          const prepared = prepareLocalRun(cf, localLabels, localSizeStats, config);
          const { configYaml } = prepared;
          const baseRunName =
            skq && targetRun
              ? skq.skeletonRunName(prepared.runName, targetRun.tag, !!cf.hyperparams.runName)
              : prepared.runName;
          const runName = await resolveLocalRunName(modelDir, baseRunName);
          if (runName !== baseRunName) {
            set((s) => ({
              log: appendLog(s.log, `— models/${baseRunName} already holds a trained model; this run is saved as models/${runName}.`),
            }));
          }
          const runDir = `${modelDir}/${runName}`;
          // Whether this run's folder is ours to delete on Cancel: only if it
          // didn't exist yet (sleap-nn reuses a folder that has no best.ckpt).
          const runDirExisted = await pathExists(runDir);

          set((s) => ({
            models: s.models.map((m, j) =>
              j === i ? { ...m, runDir } : m,
            ),
          }));

          const result = await runTraining(configYaml, dataLabelsPath, runName, (event) => {
            const state = get();
            const idx = state.currentModelIndex;

            if (event.event === "stdout" || event.event === "stderr") {
              const line = event.data.line;
              if (event.event === "stderr" && line.trim()) {
                stderrTail.push(line);
                if (stderrTail.length > 25) stderrTail.shift();
              }

              // Structured epoch progress (rare — ~once/epoch): record immediately.
              // epoch SAMPLES come from these JSON lines, not from tqdm.
              try {
                const data = JSON.parse(line);
                if ("epoch" in data) {
                  get().recordEpoch(idx, {
                    epoch: data.epoch ?? 0,
                    trainLoss: data.loss ?? null,
                    valLoss: data.val_loss ?? null,
                  });
                  return;
                }
              } catch {
                // Not JSON
              }

              // W&B URL detection (one-time side effect).
              if (line.includes("wandb.ai/")) {
                const urlMatch = line.match(/(https:\/\/[^\s"}\]>)]+)/);
                const safeUrl = sanitizeWandbUrl(urlMatch?.[1]);
                if (safeUrl) set({ wandbUrl: safeUrl });
              }

              // Model output directory detection (best_ckpt path from sleap-nn).
              const ckptMatch = line.match(/best_ckpt['":\s]+([^\s'",}]+\.ckpt)/);
              if (ckptMatch) {
                const dir = ckptMatch[1].replace(/\/[^/]+$/, "");
                set((s) => {
                  const dirs = [...s.modelOutputDirs];
                  if (!dirs.includes(dir)) dirs.push(dir);
                  return { modelOutputDirs: dirs };
                });
              }

              // tqdm progress + all other lines: buffer for the throttled, coalesced
              // flush (logFlusher). NEVER set() per line — that is the freeze.
              logFlusher.push(line);
            }
          }, modelDir);

          if (result.modelPath) trainedModelPaths.push(result.modelPath);
          trainedBySlot.push(result.modelPath || null);

          // Cancel kills sleap-nn, so the run exits non-zero; that's the
          // user's Cancel landing, not a failure (no error output to show).
          if (cancelled()) {
            set((s) => ({
              models: s.models.map((m, j) =>
                j === i ? { ...m, status: "cancelled" as const } : m,
              ),
            }));
            // Like PyQt SLEAP ("Deleting canceled run data", runners.py
            // run_gui_training): remove the cancelled model's partial run
            // folder. Models that finished keep theirs.
            if (!runDirExisted) {
              const removed = await removeRunFolder(runDir);
              if (removed !== null) {
                set((s) => ({
                  log: appendLog(
                    s.log,
                    removed
                      ? `— Deleted the cancelled run's folder: ${runDir}`
                      : `— Couldn't delete the cancelled run's folder: ${runDir}`,
                  ),
                }));
              }
            }
            return;
          }

          const wasStopped = get()._stopRequested;
          console.log("[training] Model %d finished: success=%s, wasStopped=%s, modelPath=%s", i, result.success, wasStopped, result.modelPath);
          if (result.success || wasStopped) {
            set((s) => ({
              _stopRequested: false,
              models: s.models.map((m, j) =>
                j === i ? { ...m, status: "completed" as const } : m,
              ),
              log: wasStopped
                ? appendLog(s.log, `— ${s.models[i]?.label} stopped early, moving to next model...`)
                : s.log,
            }));
            console.log("[training] Continuing to next model (i=%d, total=%d)", i, trainSlots.length);
          } else {
            console.log("[training] Model failed, aborting training loop");
            const cause = lastErrorLine(stderrTail);
            set((s) => ({
              status: "error",
              error: cause
                ? `Training failed for ${cf.modelType}: ${cause}`
                : `Training failed for ${cf.modelType}`,
              stderrTail: [...stderrTail],
              models: s.models.map((m, j) =>
                j === i ? { ...m, status: "failed" as const } : m,
              ),
            }));
            return;
          }
        }

        set({ modelOutputDirs: trainedModelPaths });
        if (cancelled()) return;

        // The whole pipeline for export + inference: newly trained models
        // plus any reused ones, in pipeline order (PyQt's run_gui_training
        // returns the reused config path for a `dont_retrain` head).
        const pipelinePaths = pipelineModelPaths(slots, config.configs, trainedBySlot);
        set({ pipelineModelDirs: pipelinePaths, pipelineExportDir: `${modelDir}/exported` });

        // ── Post-training model export (ONNX / TensorRT) ──────
        // Auto-export the trained model to a portable runtime when the user picked a
        // format in the Training config Output section. On failure we keep going with
        // the PyTorch checkpoint (exportedModelPaths stays null → inference falls back to it).
        const exportFormat = localOpts?.exportFormat;
        let exportedModelPaths: string[] | null = null;
        if (exportFormat && exportFormat !== "none" && pipelinePaths.length > 0) {
          const { runExport } = await import("@/platform/backend");
          // This project's models/exported — not next to the first model,
          // which may be a reused one from another project's folder.
          const outputDir = `${modelDir}/exported`;
          const exportPlan = planPostTrainingExports(
            config.modelType,
            pipelinePaths,
            outputDir,
            exportFormat,
            // TensorRT precision: Preferences ▸ Compute (ONNX ignores it).
            sanitizeModelExportDefaults(useAppStore.getState().modelExportDefaults).precision,
          );
          if ("problem" in exportPlan) {
            set((s) => ({ log: appendLog(s.log, `— Export skipped: ${exportPlan.problem}`) }));
          }
          const exportJobs = "problem" in exportPlan ? [] : exportPlan.jobs;
          const exportLogEvent = (event: import("@/platform/backend").ProcessEvent) => {
            if (event.event === "stdout" || event.event === "stderr") {
              const line = event.data.line;
              if (line.trim()) set((s) => ({ log: appendLog(s.log, line) }));
            }
          };
          let allExported = exportJobs.length > 0;
          for (const job of exportJobs) {
            const exportRunNames = job.modelPaths
              .map((d) => d.replace(/[/\\]+$/, "").split(/[/\\]/).pop())
              .join(" + ");
            set((s) => ({
              log: appendLog(
                s.log,
                `— Exporting trained model to ${exportFormat.toUpperCase()} (${exportRunNames}) → ${job.outputDir}...`,
              ),
            }));
            const exportResult = await runExport(job, exportLogEvent);
            if (!exportResult.success) {
              allExported = false;
              break;
            }
          }
          if (allExported) {
            exportedModelPaths = exportJobs.map((j) => j.outputDir);
            set((s) => ({ log: appendLog(s.log, `— Export complete: ${exportedModelPaths!.join(", ")}`) }));
          } else if (exportJobs.length > 0) {
            set((s) => ({ log: appendLog(s.log, "— Export failed — continuing with the PyTorch model.") }));
          }
        }
        // Whether post-training inference should target the exported model(s).
        const useExported = !!exportedModelPaths && !!localOpts?.useExportedForInference;
        const exportRuntime: "onnx" | "tensorrt" = exportFormat === "tensorrt" ? "tensorrt" : "onnx";
        // Exported ONNX must NOT run on the CoreML EP — onnxruntime resolves "auto"
        // → mps → CoreML on macOS, which fails on these dynamic-shape models
        // ("CoreML does not support shapes with dimension values of 0"). Use CPU on
        // non-CUDA hosts (proven to run the exported model), CUDA where available.
        let exportDevice: "cuda" | "cpu" = "cpu";
        if (useExported) {
          const { detectGpu } = await import("@/platform/backend");
          exportDevice = (await detectGpu()) === "cuda" ? "cuda" : "cpu";
        }

        if (cancelled()) return;

        // ── Post-training inference ───────────────────────────
        // A Re-ID model predicts nothing (its row's run tracks with it).
        const inferenceTarget = localOpts?.inferenceTarget
          ? effectivePostTrainingTarget(config.modelType, localOpts.inferenceTarget)
          : undefined;
        // Resolved now (current video / timeline selection), like PyQt reads
        // them when it builds the job. A target that can't run — "Selected
        // clip" with nothing selected — is logged and skipped, never an error.
        const resolvedTarget =
          inferenceTarget && inferenceTarget !== "nothing" && pipelinePaths.length > 0
            ? resolvePostTrainingTarget(inferenceTarget, useAppStore.getState())
            : null;
        if (resolvedTarget && "skip" in resolvedTarget) {
          set((s) => ({ log: appendLog(s.log, `— ${resolvedTarget.skip}`) }));
        }
        if (inferenceTarget && resolvedTarget && !("skip" in resolvedTarget)) {
          set((s) => ({
            log: appendLog(s.log, `— Running inference (${inferenceTarget}) with ${useExported ? `exported model: ${exportedModelPaths!.join(", ")}` : `models: ${pipelinePaths.join(", ")}`}...`),
          }));

          const { runInference } = await import("@/platform/backend");
          const { useAppStore } = await import("@/stores/appStore");
          const { loadSlp } = await import("@/lib/slpRead");
          const { commandContext } = await import("@/commands");
          const { MergePredictions } = await import("@/commands/editCommands");
          const getPlatform = (await import("@/platform")).getPlatform;

          const inferenceConfig = buildPostTrainingInferenceConfig({
            modelType: config.modelType,
            modelPaths: useExported ? exportedModelPaths! : pipelinePaths,
            inferenceTarget: resolvedTarget.frameRange,
            videoIndex: resolvedTarget.videoIndex,
            sampleCount: localOpts?.sampleCount,
            skipUserLabeled: localOpts?.skipUserLabeled,
            existingPredictions: localOpts?.existingPredictions,
            // The device training ran on (e.g. CPU forced because the GPU
            // failed), not "auto", which could pick the failing GPU again.
            device: useExported ? exportDevice : postTrainingDevice(config.configs),
            runtime: useExported ? exportRuntime : "auto",
            batchSize: postTrainingBatchSize(config.configs),
            postInference: localOpts?.postInference,
          });

          try {
            const { projectPath, labels: currentLabels } = useAppStore.getState();

            const logEvent = (event: import("@/platform/backend").ProcessEvent) => {
              if (event.event === "stdout" || event.event === "stderr") {
                const line = event.data.line;
                if (line.trim()) set((s) => ({ log: appendLog(s.log, line) }));
              }
            };

            // This target's Re-ID model (trained just before it in the queue):
            // its predictions are tracked by appearance before they merge.
            const { reidTrackingSkipReason, reidMaxTracks, reidTrackedOutputPath } = await import("@/lib/reidTracking");
            const reidDir = targetRun?.reidModelDir ?? null;
            const reidSkip = reidDir ? reidTrackingSkipReason(inferenceConfig.frameRange) : null;
            if (targetRun && targetRun.reidModelDir === null) {
              set((s) => ({ log: appendLog(s.log, `— ${targetRun.name}'s Re-ID model didn't train: its predictions are merged untracked.`) }));
            } else if (reidSkip) {
              set((s) => ({ log: appendLog(s.log, `— ${reidSkip}`) }));
            }
            const trackWithReid = async (outputPath: string): Promise<string> => {
              if (!reidDir || reidSkip || !targetRun?.skeleton) return outputPath;
              const projectNow = useAppStore.getState().labels;
              const tracked = reidTrackedOutputPath(outputPath);
              set((s) => ({ log: appendLog(s.log, `— Tracking ${targetRun.name}'s predictions with its Re-ID model (${reidDir})...`) }));
              const { runReidTracking } = await import("@/platform/backend");
              const result = await runReidTracking(
                {
                  predictionsPath: outputPath,
                  embeddingModelDir: reidDir,
                  outputPath: tracked,
                  device: postTrainingDevice(config.configs),
                  maxTracks: projectNow ? reidMaxTracks(projectNow, targetRun.skeleton) : null,
                },
                logEvent,
              );
              if (result.success && !cancelled()) return tracked;
              if (!cancelled()) {
                set((s) => ({ log: appendLog(s.log, "— Re-ID tracking failed: the predictions are merged untracked.") }));
              }
              return outputPath;
            };

            const mergeOutputSlp = async (
              rawOutputPath: string,
              mode: ExistingPredictionsMode = localOpts?.existingPredictions ?? "replace",
              videoTarget?: PredictionVideoTarget,
            ) => {
              const outputPath = await trackWithReid(rawOutputPath);
              const platform = await getPlatform();
              const bytes = await platform.readFile(outputPath);
              console.log("[training] Read predictions file: %d bytes", bytes.byteLength);
              const predictions = await loadSlp(bytes, {
                openVideos: false,
                h5: { filenameHint: outputPath },
                // The training job's own predictions, merged into the project
                // (the file itself is not written again): no question for a
                // format 3.0 file; the project's 2.x saves drop any metadata
                // they carry (see inferenceStore's loadAndMergePredictionBytes).
                format3: "edit",
              });
              console.log("[training] Loaded predictions: %d videos, %d frames, %d tracks",
                predictions.videos?.length ?? 0,
                predictions.labeledFrames?.length ?? 0,
                predictions.tracks?.length ?? 0,
              );
              // As inference does: a box detector excluding labeled frames
              // leaves the frames with drawn boxes as they are.
              const { skipUserLabeled } = mergeOptionsFor(inferenceConfig);
              // A queue row's predictions replace only its own target's: its
              // skeleton's poses, or the box row's categories (one combined
              // predictions set for the project).
              const scope =
                targetRun?.kind === "boxes"
                  ? {
                      boxCategories:
                        targetRun.categories ??
                        (await import("@/lib/targetTrainingCopy")).boxTargetClasses(useAppStore.getState().labels),
                    }
                  : targetRun?.skeleton
                    ? { skeleton: targetRun.skeleton }
                    : {};
              await commandContext.execute(MergePredictions, { predictions, mode, videoTarget, skipUserLabeled, ...scope });
            };

            // Run inference; if it targeted the exported model and failed, retry
            // once with the PyTorch checkpoint (runtime auto) as a fallback.
            const runInferenceWithFallback = async (cfg: typeof inferenceConfig) => {
              let result = await runInference(cfg, projectPath, logEvent, labelsCopy);
              if (!result.success && useExported) {
                set((s) => ({ log: appendLog(s.log, "— Exported-model inference failed; retrying with the PyTorch checkpoint...") }));
                result = await runInference({ ...cfg, modelPaths: pipelinePaths, runtime: "auto", device: "auto" }, projectPath, logEvent, labelsCopy);
              }
              return result;
            };

            if (inferenceTarget === "random") {
              // Per-video random sampling
              const videos = currentLabels?.videos ?? [];
              let merged = 0;
              for (let vi = 0; vi < videos.length; vi++) {
                const nFrames = videos[vi].shape?.[0] ?? 0;
                if (nFrames === 0) continue;
                set((s) => ({ log: appendLog(s.log, `— Inference: video ${vi + 1}/${videos.length}...`) }));
                const perVideoConfig = { ...inferenceConfig, videoIndex: vi as number | "all", frameRange: "random_video" as typeof inferenceConfig.frameRange };
                const result = await runInferenceWithFallback(perVideoConfig);
                if (cancelled()) break;
                if (result.success && result.outputPath) {
                  await mergeOutputSlp(
                    result.outputPath,
                    mergeModeForRun(inferenceConfig.existingPredictions, merged++),
                    videoTargetOf(perVideoConfig.videoIndex),
                  );
                }
              }
            } else if (inferenceConfig.frameRange === "all_videos" || perVideoProjectTarget(inferenceConfig)) {
              // One "Entire video" run per video: a run on the project .slp alone
              // would predict only its already-labeled frames. A box detector
              // excluding labeled frames runs a project target per video too,
              // with the frames it lists itself (perVideoProjectTarget).
              const videos = currentLabels?.videos ?? [];
              let runIndex = 0;
              for (let vi = 0; vi < videos.length; vi++) {
                set((s) => ({ log: appendLog(s.log, `— Inference: video ${vi + 1}/${videos.length}...`) }));
                const frameRange = inferenceConfig.frameRange === "all_videos" ? "video" : inferenceConfig.frameRange;
                const result = await runInferenceWithFallback({ ...inferenceConfig, videoIndex: vi, frameRange });
                if (cancelled()) break;
                if (result.nothingToPredict) {
                  set((s) => ({ log: appendLog(s.log, `— Video ${vi + 1}: every target frame is user-labeled; skipped.`) }));
                } else if (result.success && result.outputPath) {
                  const mode = mergeModeForRun(inferenceConfig.existingPredictions, runIndex++);
                  await mergeOutputSlp(result.outputPath, mode, vi);
                } else if (!result.success) {
                  set((s) => ({ log: appendLog(s.log, `— Inference on video ${vi + 1} failed (non-zero exit).`) }));
                }
              }
            } else {
              const result = await runInferenceWithFallback(inferenceConfig);
              if (cancelled()) {
                // Cancel killed the inference run: nothing to merge, not a failure.
              } else if (result.nothingToPredict) {
                set((s) => ({ log: appendLog(s.log, "— Every target frame is user-labeled; nothing to predict.") }));
              } else if (result.success && result.outputPath) {
                await mergeOutputSlp(result.outputPath, undefined, videoTargetOf(inferenceConfig.videoIndex));
              } else if (!result.success) {
                set((s) => ({ log: appendLog(s.log, "— Post-training inference failed (non-zero exit).") }));
              }
            }
            set((s) => ({
              log: appendLog(s.log, cancelled() ? "— Post-training inference cancelled." : "— Predictions merged into project."),
            }));
          } catch (e) {
            console.error("[training] Post-training inference failed:", e);
            set((s) => ({
              log: appendLog(
                s.log,
                cancelled()
                  ? "— Post-training inference cancelled."
                  : `— Post-training inference failed: ${e instanceof Error ? e.message : String(e)}`,
              ),
            }));
          }
        }

        // A Cancel during export/inference leaves "Training cancelled" in place.
        if (cancelled()) return;
        set({ status: "completed" });
      } catch (e) {
        if (cancelled()) return;
        set({
          status: "error",
          error: `Local training error: ${e instanceof Error ? e.message : String(e)}`,
          stderrTail: [...stderrTail],
        });
      } finally {
        if (batchFlushTimer) { clearInterval(batchFlushTimer); batchFlushTimer = null; }
        if (batchBuffer.length > 0) {
          get().recordBatches(get().currentModelIndex, batchBuffer.splice(0, batchBuffer.length));
        }
        logFlusher.stop(); // drain any remaining buffered stdout into the log
        if (unlistenProgress) { unlistenProgress(); unlistenProgress = null; }
        try { await stopProgressRelay(); } catch { /* ignore */ }
        try { await stopZmqRelay(); } catch { /* ignore */ }
        // The job is over (done, failed or cancelled): delete its copy.
        await labelsCopy.release();
        await gpuHold?.release();
      }
    }
  },

  syncSkeletonSettings: (entries) => {
    if (entries.length === 0) return;
    const st = get();
    const map = { ...st.skeletonSettings };
    let shown = st.settingsSkeleton;
    let config = st.config;
    if (!shown || !entries.some((e) => e.tag === shown)) {
      // The panel's settings become the first skeleton with a body's.
      const skeletons = entries.filter((e) => e.kind !== "boxes" && !e.reidFor);
      const first = skeletons.find((e) => e.nodeCount > 1) ?? skeletons[0] ?? entries[0];
      shown = first.tag;
      config =
        map[first.tag]?.config ??
        (first.kind === "boxes" ? boxDetectorConfig(config) : first.nodeCount === 1 ? centroidOnlyConfig(config) : config);
      map[first.tag] = { config, startedFrom: map[first.tag]?.startedFrom ?? null };
    }
    const shownName = entries.find((e) => e.tag === shown)?.name ?? shown;
    for (const e of entries) {
      if (map[e.tag]) continue;
      map[e.tag] =
        e.kind === "boxes"
          ? { config: boxDetectorConfig(config), startedFrom: null }
          : e.reidFor
            ? { config: reidRunConfig(config), startedFrom: null }
          : e.nodeCount === 1
            ? { config: centroidOnlyConfig(config), startedFrom: null }
            : { config: copyTrainingConfig(config), startedFrom: shownName };
    }
    // Re-ID runs move with their row: not in the order.
    const tags = entries.filter((e) => !e.reidFor).map((e) => e.tag);
    const order = [...st.skeletonOrder.filter((t) => tags.includes(t)), ...tags.filter((t) => !st.skeletonOrder.includes(t))];
    set({ skeletonSettings: map, settingsSkeleton: shown, config, skeletonOrder: order });
  },

  showSkeletonSettings: (tag) => {
    const st = get();
    const next = st.skeletonSettings[tag];
    if (!next || tag === st.settingsSkeleton) return;
    const map = { ...st.skeletonSettings };
    if (st.settingsSkeleton) {
      map[st.settingsSkeleton] = { ...map[st.settingsSkeleton], config: st.config };
    }
    set({
      skeletonSettings: map,
      settingsSkeleton: tag,
      config: withSharedSettings(next.config, st.config),
    });
  },

  patchSkeletonConfig: (tag, config) => {
    const st = get();
    if (!st.skeletonSettings[tag]) return;
    set({
      skeletonSettings: { ...st.skeletonSettings, [tag]: { ...st.skeletonSettings[tag], config } },
      ...(tag === st.settingsSkeleton ? { config } : {}),
    });
  },

  setSkeletonOrder: (order) => set({ skeletonOrder: order }),

  setTargetCategories: (tag, categories) => {
    const st = get();
    const cur = st.skeletonSettings[tag];
    if (!cur) return;
    set({ skeletonSettings: { ...st.skeletonSettings, [tag]: { ...cur, categories } } });
  },

  setTargetReid: (tag, on) => {
    const st = get();
    const cur = st.skeletonSettings[tag];
    if (!cur || !!cur.reid === on) return;
    const map = { ...st.skeletonSettings, [tag]: { ...cur, reid: on } };
    // Its settings are kept while off, so turning it on again restores them.
    const reidTag = `${tag}.reid`;
    if (on && !map[reidTag]) map[reidTag] = { config: reidRunConfig(st.config), startedFrom: null };
    set({ skeletonSettings: map });
  },

  startSkeletonQueue: async (runs, opts) => {
    if (runs.length === 0 || get().status === "running" || get().dryRun?.status === "running") return;
    skeletonQueueStopRequested = false;
    const remote = !!opts && "remote" in opts;
    const predicting = !remote && !!opts?.inferenceTarget && opts.inferenceTarget !== "nothing";
    const update = (i: number, status: SkeletonQueueRunStatus, result?: Partial<SkeletonQueueRunState>) =>
      set((s) => ({
        skeletonQueue: s.skeletonQueue && {
          current: i,
          runs: s.skeletonQueue.runs.map((r, j) => (j === i ? { ...r, ...result, status } : r)),
        },
      }));
    // What a run left, kept for the results area once the next run resets
    // the store's per-run fields.
    const runResult = (): Partial<SkeletonQueueRunState> => ({
      models: get().models,
      modelDirs: get().modelOutputDirs,
      pipelineDirs: get().pipelineModelDirs,
    });
    set({
      skeletonQueue: {
        current: 0,
        runs: runs.map((r) => ({
          name: r.name,
          tag: r.tag,
          kind: r.kind,
          ...(r.reidFor ? { reidFor: r.reidFor } : {}),
          status: "pending" as const,
          modelDirs: [],
          pipelineDirs: [],
          models: [],
        })),
      },
    });
    for (let i = 0; i < runs.length; i++) {
      update(i, "running");
      // Local: each run predicts with its own models on its own target's
      // copy, merged into the project as that target's predictions only.
      // Remote: off (the Inference panel runs each target's model afterwards).
      const before = get().startedAt;
      // A Re-ID run predicts nothing; a run after its target's Re-ID run
      // tracks its predictions with that model.
      const run = runs[i];
      const hasReid = runs.some((r) => r.reidFor === run.tag);
      await get().startTraining({
        ...opts,
        inferenceTarget: remote
          ? "nothing"
          : effectivePostTrainingTarget(run.config?.modelType ?? get().config.modelType, opts?.inferenceTarget ?? "nothing"),
        targetRun: hasReid ? { ...run, reidModelDir: queueReidModelDir(get().skeletonQueue, run.tag) } : run,
      });
      const { startedAt } = get();
      // An early return (a declined confirm) leaves the previous run's status.
      const started = startedAt !== before;
      const status = started ? get().status : "idle";
      if (status === "completed") {
        update(i, "completed", runResult());
        if (skeletonQueueStopRequested && i < runs.length - 1) {
          set((s) => ({
            log: appendLog(s.log, "— Queue stopped: the remaining skeletons were not trained."),
            skeletonQueue: s.skeletonQueue && {
              ...s.skeletonQueue,
              runs: s.skeletonQueue.runs.map((r, j) => (j > i ? { ...r, status: "skipped" as const } : r)),
            },
          }));
          break;
        }
        continue;
      }
      // Failed, cancelled, or never started (a confirm was declined, an
      // upload was blocked): the rest of the queue doesn't run.
      const left = started ? runResult() : {};
      set((s) => ({
        skeletonQueue: s.skeletonQueue && {
          current: i,
          runs: s.skeletonQueue.runs.map((r, j) =>
            j === i
              ? { ...r, ...left, status: status === "idle" ? ("skipped" as const) : ("failed" as const) }
              : j > i
                ? { ...r, status: "skipped" as const }
                : r,
          ),
        },
      }));
      break;
    }
    skeletonQueueStopRequested = false;
    // Results cover every skeleton: View Metrics and Export get all their models.
    const queue = get().skeletonQueue;
    if (queue && predicting) {
      const trained = queue.runs.filter((r) => r.status === "completed" && !r.reidFor).map((r) => r.name);
      if (trained.length > 1) {
        const names = `${trained.slice(0, -1).join(", ")} and ${trained[trained.length - 1]}`;
        set((s) => ({ log: appendLog(s.log, `— ${names} predictions are in the project, each replacing only its own.`) }));
      }
    }
    if (queue) {
      set({
        modelOutputDirs: queue.runs.flatMap((r) => r.modelDirs),
        pipelineModelDirs: queue.runs.flatMap((r) => r.pipelineDirs),
      });
    }
  },

  stopTraining: async (opts) => {
    if (opts?.stopQueue && get().skeletonQueue) {
      skeletonQueueStopRequested = true;
      set((s) => ({ log: appendLog(s.log, "— The queue stops after this skeleton: no more skeletons will train.") }));
    }
    if (get()._isRemote) {
      // Remote: jobs.cancel(mode: "stop") for graceful early stop
      const { useConnectStore } = await import("@/stores/connectStore");
      const { stopJob } = useConnectStore.getState();
      stopJob(get()._remoteRunId ?? undefined);
      set((s) => ({
        log: appendLog(s.log, "— Stop Early requested, saving checkpoint..."),
      }));
    } else {
      // Local: send stop via ZMQ (same as PyQt GUI)
      const { sendTrainingStop } = await import("@/platform/backend");
      set((s) => ({
        _stopRequested: true,
        log: appendLog(s.log, "— Stop Early requested, finishing current epoch..."),
      }));
      try {
        await sendTrainingStop();
      } catch (e) {
        console.error("[training] sendTrainingStop() failed:", e);
        set((s) => ({
          log: appendLog(s.log, `[debug] Stop command failed: ${e instanceof Error ? e.message : String(e)}`),
        }));
      }
    }
  },

  cancelTraining: async () => {
    // Mark the run cancelled BEFORE ending it: killing sleap-nn makes the
    // local run exit non-zero, and the training loop must already see that
    // this was the user's Cancel — not report it as "failed at epoch N".
    set({ status: "error", error: TRAINING_CANCELLED });
    if (get()._isRemote) {
      // Remote: jobs.cancel(mode: "cancel")
      const { useConnectStore } = await import("@/stores/connectStore");
      const { cancelJob } = useConnectStore.getState();
      cancelJob(get()._remoteRunId ?? undefined);
    } else {
      // Local: kill subprocess
      await cancelCommand();
    }
  },

  startDryRun: async () => {
    if (!isTauri || get().status !== "idle" || get().dryRun?.status === "running") return;
    if (await blockedByMultiSkeleton("Training")) return;
    const { config } = get();
    // A stage reusing a trained model isn't trained, so there's nothing to dry-run.
    const slots = slotsToTrain(getConfigSlots(config.modelType), config.configs);
    if (slots.length === 0) return;
    // A dry run of a project whose file is still in SLP format 3.0 reads a
    // 2.x copy only when local sleap-nn is < 0.4.0a5 (or unknown), which a
    // View only project can't write until editing is allowed.
    {
      const { useAppStore } = await import("@/stores/appStore");
      const { projectFileIsFormat3, localSleapNnSupportsSlp3 } = await import("@/lib/jobLabelsFile");
      const { labels, projectPath } = useAppStore.getState();
      if (
        (await localTrainingLabelsPath(config)) === projectPath &&
        projectFileIsFormat3(labels) &&
        !(await localSleapNnSupportsSlp3())
      ) {
        const { ensureWritable } = await import("@/lib/slpAccess");
        if (!(await ensureWritable(labels, "check"))) return;
      }
    }
    const id = ++dryRunSeq;
    set({
      dryRun: {
        id,
        status: "running",
        models: slots.map((slot) => ({
          label: getSlotLabel(slot, config.modelType).replace(" Config", ""),
          status: "pending",
          summary: null,
          error: null,
          stderrTail: [],
        })),
        log: [],
        config,
      },
    });

    // Every write goes through here, so a cancel, a reset or a newer dry run
    // that replaced this one is never overwritten by its late results.
    const update = (fn: (d: DryRunState) => Partial<DryRunState>) =>
      set((s) =>
        s.dryRun?.id === id && s.dryRun.status === "running"
          ? { dryRun: { ...s.dryRun, ...fn(s.dryRun) } }
          : s,
      );
    const setModel = (i: number, patch: Partial<DryRunModel>) =>
      update((d) => ({ models: d.models.map((m, j) => (j === i ? { ...m, ...patch } : m)) }));
    const isLive = () => get().dryRun?.id === id && get().dryRun?.status === "running";

    // sleap-nn's progress bar repaints many times a second, one line event
    // each: buffer lines and flush a few times a second, never set() per line.
    let pending: string[] = [];
    const flush = () => {
      if (pending.length === 0) return;
      const lines = pending;
      pending = [];
      update((d) => ({ log: appendLog(d.log, ...lines) }));
    };
    const flushTimer = setInterval(flush, 250);

    const labelsPath = await localTrainingLabelsPath(config);
    const { useAppStore } = await import("@/stores/appStore");
    const labels = useAppStore.getState().labels;
    // A project file still in SLP format 3.0 is read through a 2.x copy,
    // deleted when the dry run ends.
    const { createJobLabelsCopy, jobLabelsPath } = await import("@/lib/jobLabelsFile");
    const labelsCopy = createJobLabelsCopy("training", (line) =>
      update((d) => ({ log: appendLog(d.log, line) })),
    );
    let dataLabelsPath = labelsPath;
    try {
      dataLabelsPath = await jobLabelsPath(labelsPath, labelsCopy);
    } catch (err) {
      await labelsCopy.release();
      update(() => ({ status: "failed", log: [`Couldn't write a 2.x copy of the project: ${err instanceof Error ? err.message : String(err)}`] }));
      clearInterval(flushTimer);
      return;
    }
    const sizeStats = computeInstanceSizeStats(labels);
    const { runTraining } = await import("@/platform/backend");
    // Next to the labels file, as a real run: the summary's run folder shows it.
    const modelDir = labelsPath.replace(/[/\\][^/\\]+$/, "") + "/models";
    // sleap-nn creates `modelDir` for its write check and removes it again; if a
    // Cancel kills it first, the app does (only if it wasn't there before).
    let modelDirExisted = true;
    try {
      const { exists } = await import("@tauri-apps/plugin-fs");
      modelDirExisted = await exists(modelDir);
    } catch {
      /* can't tell: keep the folder */
    }

    let allPassed = true;
    try {
      for (let i = 0; i < slots.length && isLive(); i++) {
        const cf = config.configs.find((c) => c.slot === slots[i]);
        if (!labelsPath || !cf) {
          setModel(i, {
            status: "failed",
            error: !labelsPath ? "No training labels file selected" : "No config loaded",
          });
          allPassed = false;
          continue;
        }
        setModel(i, { status: "running" });
        pending.push(`— Dry run: ${get().dryRun?.models[i]?.label}...`);

        const output: string[] = [];
        const stderrTail: string[] = [];
        const { configYaml, runName } = prepareLocalRun(cf, labels, sizeStats, config);
        let success = false;
        try {
          ({ success } = await runTraining(
            configYaml,
            dataLabelsPath,
            runName,
            (event) => {
              if (event.event !== "stdout" && event.event !== "stderr") return;
              // Lines arrive with their newline; without stripping it, joining
              // them (the log, the error box, Copy) double-spaces every line.
              const line = event.data.line.replace(/\r?\n$/, "");
              output.push(line);
              pending.push(line);
              if (event.event === "stderr" && line.trim()) {
                stderrTail.push(line);
                if (stderrTail.length > 25) stderrTail.shift();
              }
            },
            modelDir,
            true,
          ));
        } catch (e) {
          stderrTail.push(e instanceof Error ? e.message : String(e));
        }
        flush();
        if (!isLive()) {
          // Cancel killed sleap-nn (it has exited now) before it could remove its
          // scratch folder; this dry run's own leftovers are the app's to clear.
          const d = get().dryRun;
          if (d?.id === id && d.status === "cancelled") {
            await removeDryRunLeftovers(modelDir, runName, !modelDirExisted);
          }
          return;
        }

        if (isDryRunUnsupported(output)) {
          setModel(i, {
            status: "failed",
            error: "The installed sleap-nn has no --dry-run option.",
          });
          update(() => ({ status: "unsupported" }));
          return;
        }
        const summary = parseDryRunSummary(output);
        if (success && summary) {
          setModel(i, { status: "passed", summary });
        } else {
          // Check the remaining configs anyway: a top-down run's second head
          // can have its own problem, and both are worth fixing before a run.
          setModel(i, {
            status: "failed",
            error: lastErrorLine(stderrTail) ?? "sleap-nn exited with an error",
            stderrTail: [...stderrTail],
          });
          allPassed = false;
        }
      }
      update(() => ({ status: allPassed ? "passed" : "failed" }));
    } finally {
      clearInterval(flushTimer);
      flush();
      await labelsCopy.release();
    }
  },

  cancelDryRun: async () => {
    const d = get().dryRun;
    if (d?.status !== "running") return;
    set({ dryRun: { ...d, status: "cancelled" } });
    await cancelCommand();
  },

  clearDryRun: () => set({ dryRun: null }),

  recordEpoch: (modelIndex, sample) =>
    set((state) => {
      if (modelIndex < 0 || modelIndex >= state.models.length) return state;
      const startedAt = state.startedAt ?? Date.now();
      return {
        models: state.models.map((m, i) => {
          if (i !== modelIndex) return m;
          const epochSize = Math.max(m.epochSize, m.lastBatchNumber + 1);
          const epochSamples = [...m.epochSamples, sample];

          const metrics = computeRuntimeMetrics(epochSamples, startedAt, Date.now(), m.plateauMinDelta);

          return {
            ...m,
            epochSize,
            epochSamples,
            epoch: sample.epoch + 1,
            loss: sample.trainLoss ?? m.loss,
            valLoss: sample.valLoss ?? m.valLoss,
            bestValLoss:
              sample.valLoss != null &&
              (m.bestValLoss === null || sample.valLoss < m.bestValLoss)
                ? sample.valLoss
                : m.bestValLoss,
            metrics,
          };
        }),
      };
    }),

  setEpochTrainLoss: (modelIndex, epoch, trainLoss) =>
    set((state) => {
      if (modelIndex < 0 || modelIndex >= state.models.length) return state;
      return {
        models: state.models.map((m, i) => {
          if (i !== modelIndex) return m;
          const epochSamples = m.epochSamples.map((s) => (s.epoch === epoch ? { ...s, trainLoss } : s));
          const last = epochSamples[epochSamples.length - 1];
          return { ...m, epochSamples, loss: last?.epoch === epoch ? trainLoss : m.loss };
        }),
      };
    }),

  recordBatch: (modelIndex, sample) =>
    set((state) => {
      if (modelIndex < 0 || modelIndex >= state.models.length) return state;
      return {
        models: state.models.map((m, i) => {
          if (i !== modelIndex) return m;
          const globalBatch = sample.epoch * m.epochSize + sample.batch;
          const next = [...m.batchSamples, { globalBatch, loss: sample.loss }];
          return {
            ...m,
            lastBatchNumber: sample.batch,
            batchSamples: next.length > MAX_BATCH_SAMPLES ? next.slice(next.length - MAX_BATCH_SAMPLES) : next,
          };
        }),
      };
    }),

  recordBatches: (modelIndex, samples) =>
    set((state) => {
      if (modelIndex < 0 || modelIndex >= state.models.length || samples.length === 0) return state;
      return {
        models: state.models.map((m, i) => {
          if (i !== modelIndex) return m;
          let lastBatch = m.lastBatchNumber;
          const additions = samples.map((s) => {
            lastBatch = s.batch;
            return { globalBatch: s.epoch * m.epochSize + s.batch, loss: s.loss };
          });
          const next = [...m.batchSamples, ...additions];
          return {
            ...m,
            lastBatchNumber: lastBatch,
            batchSamples: next.length > MAX_BATCH_SAMPLES ? next.slice(next.length - MAX_BATCH_SAMPLES) : next,
          };
        }),
      };
    }),

  markEpochBegin: (modelIndex, epoch) =>
    set((state) => {
      if (modelIndex < 0 || modelIndex >= state.models.length) return state;
      return {
        models: state.models.map((m, i) =>
          i === modelIndex ? { ...m, epoch, epochStartedAt: Date.now() } : m,
        ),
      };
    }),

  applyRemoteTelemetry: (modelIndex, telemetry) => {
    const model = get().models[modelIndex];
    if (!model) return;
    if (get().remoteDownload !== null) set({ remoteDownload: null });
    const patch = (fn: (m: ModelProgress) => ModelProgress) =>
      set((s) => ({ models: s.models.map((m, i) => (i === modelIndex ? fn(m) : m)) }));

    if (telemetry.kind === "epoch") {
      // Local learns batches-per-epoch from batch_end's batch index; remote
      // only has the curve, whose x is the global batch step — so infer it
      // from how far the curve has advanced by the end of this epoch.
      // recordEpoch needs it to place epoch points on the batch axis.
      const lastX = model.batchSamples[model.batchSamples.length - 1]?.globalBatch;
      if (lastX !== undefined) {
        const estimate = Math.round((lastX + 1) / (telemetry.epoch + 1));
        if (estimate > model.epochSize) patch((m) => ({ ...m, epochSize: estimate }));
      }
      get().recordEpoch(modelIndex, {
        epoch: telemetry.epoch,
        trainLoss: telemetry.trainLoss,
        valLoss: telemetry.valLoss,
      });
      // No remote epoch_begin event: the epoch is over until the next
      // curve/metric shows training has moved on (see below).
      patch((m) => ({ ...m, epochStartedAt: null }));
      return;
    }

    // Curve/metric are emitted only while training is running, so the
    // first one after a job start or a completed epoch stands in for
    // local's epoch_begin (drives the monitor's "Epoch Runtime").
    if (model.epochStartedAt === null) get().markEpochBegin(modelIndex, model.epoch);

    if (telemetry.kind === "curve") {
      const samples = telemetry.points.map((p) => ({ globalBatch: p.x, loss: p.y }));
      patch((m) => ({
        ...m,
        // The whole curve every time: replace, never append.
        batchSamples:
          samples.length > MAX_BATCH_SAMPLES ? samples.slice(samples.length - MAX_BATCH_SAMPLES) : samples,
      }));
      return;
    }

    // job.metric: only the fields the local monitor has a home for.
    const safeWandbUrl = sanitizeWandbUrl(telemetry.wandbUrl);
    if (safeWandbUrl && safeWandbUrl !== get().wandbUrl) {
      set({ wandbUrl: safeWandbUrl });
    }
    patch((m) => ({
      ...m,
      maxEpochs: telemetry.totalEpochs != null && telemetry.totalEpochs > 0 ? telemetry.totalEpochs : m.maxEpochs,
      loss: telemetry.latestTrainLoss ?? m.loss,
    }));
  },

  clearRelayBlockedUpload: () => set({ relayBlockedUpload: null }),

  fetchAndLoadPostTrainingPredictions: async () => {
    const pending = get().postTrainingInference?.pendingMerge;
    if (!pending) return;
    const { mergeRemoteResults } = await import("@/stores/inferenceStore");
    try {
      await mergeRemoteResults(pending);
      set((s) => ({
        postTrainingInference: s.postTrainingInference && {
          ...s.postTrainingInference,
          pendingMerge: null,
          merged: true,
          message: null,
        },
        log: appendLog(s.log, "— Predictions merged into project."),
      }));
    } catch (e) {
      // Retriable: the job itself succeeded, only the fetch failed (or the
      // user kept a View only project as is) — keep pendingMerge so Fetch &
      // Load stays available (mirrors inferenceStore.mergePendingRemoteResults).
      const notMerged = (e as Error)?.name === "PredictionsNotMerged";
      set((s) => ({
        postTrainingInference: s.postTrainingInference && {
          ...s.postTrainingInference,
          message: notMerged
            ? (e as Error).message
            : `Failed to fetch/merge predictions: ${e instanceof Error ? e.message : String(e)}`,
        },
      }));
    }
  },
}));
