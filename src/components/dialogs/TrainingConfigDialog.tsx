import { useRef, useCallback, useState, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/NumberInput";
import { toast } from "@/lib/notify";
import { keepOpenOnToastClick } from "@/lib/dialogToasts";
import { TRAINING_CONFIG_ACCEPT } from "@/lib/legacyTrainingConfig";
import { LogNumberInput } from "@/components/LogNumberInput";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PretrainedModelIdInput } from "@/components/dialogs/PretrainedModelIdInput";
import { TRAINING_MODEL_TYPE_LABELS } from "@/lib/models/pipelines";
import { ModelsWindowTabs } from "@/components/models/ModelsWindowTabs";
import { Search, HelpCircle, RefreshCw, Check, RotateCcw, Lightbulb, AlertTriangle } from "lucide-react";
import type { Labels } from "@talmolab/sleap-io.js";
import type { ConfigFile, ConfigHyperparams, Backbone, BackboneSize, ModelType, DataPipeline, ColorMode, PostTrainingInferenceSettings } from "@/stores/trainingStore";
import { getSlotLabel, getConfigSlots, useTrainingStore, isBboxModelType, BACKBONE_SIZES, resolveBackboneSize } from "@/stores/trainingStore";
import { checkWandbAuth, detectGpu, type WandbAuth } from "@/platform/backend";
import { BackendPicker } from "@/components/common/BackendPicker";
import { useAppStore } from "@/stores/appStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { ModelStatsPreview } from "@/components/dialogs/ModelStatsPreview";
import type { PreviewFrame } from "@/lib/workerLabels";
import { getBaselineProfilesForHead, getRecommendedProfileForHead, slotToHeadType } from "@/lib/trainingProfiles";
import { computeInstanceSizeStats, recommendMaxStride, recommendBackboneProfile, recommendCentroidScale, resolveEffectiveCropSize, detectVideoChannels, resolveInputChannels } from "@/lib/modelStats";
import { computeNodeVisibility, visibilityTier, type NodeVisibility } from "@/lib/anchorVisibility";
import { isTauri } from "@/lib/platform";
import { openPreferences } from "@/stores/preferencesStore";
import {
  copyTrainingConfigsToClipboard,
  exportTrainingJobPackage,
  saveTrainingConfigFiles,
  type TrainingConfigRequest,
} from "@/commands/trainingConfigExport";
import { POST_TRAINING_TARGET_OPTIONS, describeClip } from "@/lib/postTrainingTarget";
import { cropSizeWarnings, isCropHead, negativeFramesWarning, usesNegativeFrames } from "@/lib/cropWarnings";
import { confirmDialog } from "@/stores/confirmStore";
import { headTypeMatches } from "@/lib/bboxModels";
import {
  DEFAULT_VIT_SETTINGS,
  PRETRAINED_MODELS,
  VIT_DECODERS,
  VIT_DECODER_LABELS,
  WINDOWED_SIZES,
  isPixelShuffleDecoder,
  isPlainVit,
  vitSettingsProblems,
  type VitSettings,
  type WindowedSize,
} from "@/lib/vitBackbone";
import { CondensedScope, CondensedSlot, CondensedView, useInCondensedSlot } from "@/components/dialogs/condensed/CondensedConfig";
import {
  ConfigViewToggle,
  useFullConfigView,
} from "@/components/dialogs/condensed/ConfigViewToggle";
import { TRAINING_HEAD_LAYOUT, TRAINING_PIPELINE_LAYOUT } from "@/components/dialogs/condensed/layouts";
import { BboxTrainingFields } from "@/components/panels/BboxTrainingFields";
import { DetrTrainingFields } from "@/components/panels/DetrTrainingFields";
import { DetectorTrainingOptions } from "@/components/panels/DetectorTrainingOptions";
import { BoxCategoryTrainingNotes } from "@/components/panels/BoxCategoryTrainingNotes";
import { SpatialPromptFields } from "@/components/dialogs/SpatialPromptFields";
import { DEFAULT_QAT_SETTINGS, qatProblems, type QatSettings } from "@/lib/qat";
import { EmbeddingFields } from "@/components/dialogs/EmbeddingFields";
import { CropHeadExtrasFields } from "@/components/dialogs/CropHeadExtrasFields";
import { ReuseTrainedModelSection } from "@/components/dialogs/ReuseTrainedModelSection";
import { reusePinNote } from "@/lib/reuseTrainedModel";
import { parseDeviceIndices } from "@/lib/computeDefaults";

/** Tailwind text color per visibility tier, matching the Training panel's log coloring. */
const VISIBILITY_COLOR: Record<ReturnType<typeof visibilityTier>, string> = {
  high: "text-green-600 dark:text-green-400",
  medium: "text-yellow-600 dark:text-yellow-400",
  low: "text-destructive",
};

// ── Props ──────────────────────────────────────────────────────────

/**
 * The subset of `useTrainingStore`'s config-mutating actions this dialog
 * normally writes to directly — overridable so the launcher wizard (PR5b)
 * can edit a wizard-local config copy instead of the app's real training
 * config when building a worker-file job. `parseYamlConfig` is never part
 * of this: it only parses and returns a `ConfigFile`, writing nothing, so
 * both modes always call the real `useTrainingStore` one.
 */
export interface TrainingConfigActions {
  addConfigFile: (file: ConfigFile) => void;
  updateConfigCheckpointPath: (slot: string, path: string | null) => void;
  resetConfigHyperparams: (slot: string) => void;
}

interface TrainingConfigDialogProps {
  open: boolean;
  onClose: () => void;
  /** Show the Models window's Library / Train / Run tabs (opened from the Training panel). */
  showModelsTabs?: boolean;
  modelType: ModelType;
  configs: ConfigFile[];
  onUpdateSlot: (slot: string, updates: Partial<ConfigHyperparams>) => void;
  inferenceTarget: string;
  onInferenceTargetChange: (target: string) => void;
  remoteEnabled: boolean;
  onRemoteEnabledChange: (enabled: boolean) => void;
  skeletonNodes?: string[];
  sampleCount: number;
  onSampleCountChange: (v: number) => void;
  skipUserLabeled: boolean;
  onSkipUserLabeledChange: (v: boolean) => void;
  existingPredictions: "clear_all" | "replace" | "keep";
  onExistingPredictionsChange: (v: "clear_all" | "replace" | "keep") => void;
  /**
   * Max instances and overlap filtering for the inference after training.
   * Without it (the Connect launcher) the two controls stay disabled.
   */
  postInference?: PostTrainingInferenceSettings;
  onPostInferenceChange?: (v: PostTrainingInferenceSettings) => void;
  /** Client-side only — no sleap-nn schema field for this, see trainingStore.ts. */
  autoOpenWandb: boolean;
  onAutoOpenWandbChange: (v: boolean) => void;
  /** Client-side only — post-training model export ("none" = don't export). */
  exportFormat: "none" | "onnx" | "tensorrt";
  onExportFormatChange: (v: "none" | "onnx" | "tensorrt") => void;
  /** Run post-training inference on the exported model (falls back to the checkpoint on failure). */
  useExportedForInference: boolean;
  onUseExportedForInferenceChange: (v: boolean) => void;
  /**
   * Launcher wizard (PR5b worker-file jobs): replaces every open-project
   * labels/skeleton read (`skeleton = labelsOverride.skeletons[0]`) with a
   * worker-side `Labels` loaded via `loadWorkerLabels` instead. Absent ->
   * identical behavior to before (reads the open project).
   */
  labelsOverride?: Labels;
  /**
   * Training several skeletons: one switcher tab per ticked skeleton (as in
   * the Inference Configuration window). Picking one shows that skeleton's
   * own settings here and in the panel.
   */
  skeletonTabs?: { value: string; label: string }[];
  /** The `skeletonTabs` value being edited. */
  activeSkeleton?: string;
  onSkeletonChange?: (value: string) => void;
  /** Launcher wizard: fetches the receptive-field preview's frame from the worker when `labelsOverride`'s video can't be decoded here (see `ModelStatsPreview`'s `remoteFrame`). */
  remoteFrame?: (videoIndex: number, frameIdx: number) => Promise<PreviewFrame>;
  /** See {@link TrainingConfigActions}. Absent -> identical behavior to before (writes `useTrainingStore` directly). */
  configActions?: TrainingConfigActions;
  /**
   * `"worker-file"` hides the Remote Training section (picking a backend is
   * meaningless — the worker this job targets is already chosen outside
   * this dialog) and the local checkpoint/config "Browse..." affordances
   * (they open a LOCAL file dialog, which can't reach a path on the
   * worker). Default `"project"`.
   */
  mode?: "project" | "worker-file";
}

// ── Constants ──────────────────────────────────────────────────────


const MODEL_TYPE_DESCRIPTIONS: Record<ModelType, string> = {
  single_animal: 'This pipeline uses a single "confidence map" model to predict node locations for a single animal in the frame.',
  top_down: 'This pipeline uses two models: a "centroid" model to locate and crop around each animal in the frame, and a "centered-instance confidence map" model for predicted node locations for each individual animal predicted by the centroid model.',
  bottom_up: 'This pipeline uses a single "bottom-up" model that predicts confidence maps for all body parts and part affinity fields to group them into individual animals.',
  top_down_id: 'This pipeline uses two models: a "centroid" model to locate and crop around each animal in the frame, and a "top-down identity" model that predicts node locations and classifies identity for each individual animal.',
  bottom_up_id: 'This pipeline uses a single "bottom-up identity" model that predicts confidence maps, part affinity fields for grouping, and identity classification maps.',
  bbox: 'This pipeline uses a single "box detector" model that predicts a bounding box around each animal in the frame, with a score; it predicts no poses. Its training boxes are the boxes drawn in the project, or boxes around the labeled poses. Pick CenterNet, SSD or a DETR (DINOv3 or RF-DETR) with the config preset; DETR keeps touching animals apart and needs the Pretrained backbones extra.',
  top_down_bbox: 'This pipeline uses two models: a "box detector" model to find a box around each animal in the frame, and a "centered-instance confidence map" model that predicts node locations inside each box, cropped and resized so animals of different sizes fill the crop the same way. Needs sleap-nn 0.3.5 or newer.',
  top_down_bbox_id: 'This pipeline uses two models: a "box detector" model to find a box around each animal in the frame, and a "top-down identity" model that predicts node locations and classifies identity inside each box, cropped and resized so animals of different sizes fill the crop the same way. Needs tracks (identities) on the labeled animals, and sleap-nn 0.3.5 or newer.',
  embedding: 'This pipeline trains a single "re-ID embedding" model that turns each animal\'s crop into an appearance vector, so animals that look alike end up close together. It predicts no poses: at inference it adds the vectors to existing detections for appearance tracking. It learns from tracks (the same track is the same animal), or self-supervised from augmented views. Needs sleap-nn 0.3.4 or newer.',
  centroid: 'This pipeline uses a single "centroid" model that predicts one point per animal: its anchor node, or the center of its labeled nodes. For a 1-node skeleton (a pellet, a food port) that point is its whole pose. Offered when training several skeletons.',
};

const PIPELINE_NAV = [
  { id: "pipeline-type", label: "Pipeline Type" },
  { id: "pipeline-inference", label: "Inference Target" },
  { id: "pipeline-preprocessing", label: "Pre/Post-proc." },
  { id: "pipeline-performance", label: "Performance" },
  { id: "pipeline-wandb", label: "W&B" },
  { id: "pipeline-evaluation", label: "Evaluation" },
  { id: "pipeline-output", label: "Output" },
  { id: "pipeline-remote", label: "Remote Training" },
] as const;

const HEAD_NAV = [
  { id: "head-data", label: "Data" },
  { id: "head-augmentation", label: "Augmentation" },
  { id: "head-optimization", label: "Optimization" },
  { id: "head-model", label: "Model" },
] as const;

const BACKBONE_OPTIONS: { value: Backbone; label: string }[] = [
  { value: "unet", label: "UNet" },
  { value: "convnext", label: "ConvNeXt" },
  { value: "swint", label: "Swin Transformer" },
  { value: "pretrained", label: "Pretrained (HuggingFace Hub)" },
];

/** A config whose `bbox_detr` head is set (a DETR box detector). */
function isDetrConfig(cf: ConfigFile): boolean {
  return /^\s*bbox_detr\s*:/m.test(cf.content) && !/^\s*bbox_detr\s*:\s*(?:null|~)\s*(?:#.*)?$/m.test(cf.content);
}

/** Shown in the model picker for "type another HuggingFace model id". */
const CUSTOM_MODEL = "__custom__";

// ── Searchable field registry ──────────────────────────────────────
// Single source of truth for the search bar. Each entry's `id`, `label`
// (and `hint`, where the field renders one) is the SAME metadata rendered
// by the field below — Field/Toggle/SectionHeading rows spread the entry
// ({...DEF}); custom multi-input rows attach `id={DEF.id}` to the row and
// render `{DEF.label}` — so the index cannot silently drift from the UI.
// A field is searchable iff it appears here AND its id is wired into the
// JSX (rows carry `data-search-field` so tests can enforce both directions).
// `keywords` add search synonyms; `conditional` marks fields that only
// render for some model/head types. See tests/unit/trainingConfigSearch.test.tsx.
export type SearchField = {
  id: string;
  label: string;
  hint?: string;
  keywords?: string;
  conditional?: boolean;
};

const PIPELINE_FIELD_DEFS = {
  secType: { id: "pipeline-type", label: "Pipeline Type" },
  anchorPart: { id: "field-anchorpart", label: "Anchor Part", hint: "The body part used to center the crop around each animal. Choose one that is consistently visible and near the center of the animal.", conditional: true },
  sigmaCentroids: { id: "field-sigma-centroid", label: "Sigma for Centroids", hint: "Gaussian spread for centroid confidence maps. Controls how wide the target peak is around each animal's center point.", keywords: "sigma", conditional: true },
  sigmaNodes: { id: "field-sigma-nodes", label: "Sigma for Nodes", hint: "Gaussian spread for node confidence maps. Controls how wide the target peak is around each keypoint location.", keywords: "sigma" },
  secInference: { id: "pipeline-inference", label: "Inference Target" },
  inferenceTarget: { id: "field-inferencetarget", label: "Post-Training Inference Target", hint: "Which frames to run inference on after training completes. Predictions will be merged back into the project.", keywords: "inference target frames" },
  skipUserLabeled: { id: "field-skipuserlabeled", label: "Skip user labeled frames", hint: "Exclude frames that already have user-created labels from the inference target." },
  existingPredictions: { id: "field-existingpredictions", label: "Existing predictions", keywords: "clear all replace keep predictions" },
  secPreproc: { id: "pipeline-preprocessing", label: "Pre-processing / Post-processing", keywords: "preprocessing postprocessing" },
  convertColors: { id: "field-ensurechannels", label: "Convert Colors", hint: "Convert input images to a specific channel format. Use RGB for pretrained backbones or Grayscale for single-channel videos.", keywords: "ensure channels grayscale rgb" },
  maxInstances: { id: "field-maxinstances", label: "Max Instances", hint: "Maximum number of animal instances to detect per frame. Leave empty or check 'No max' for no limit." },
  filterOverlapping: { id: "field-filteroverlap", label: "Filter Overlapping Instances", keywords: "iou oks nms overlap" },
  secPerformance: { id: "pipeline-performance", label: "Performance" },
  dataPipeline: { id: "field-datapipeline", label: "Data Pipeline", hint: "How training data is loaded. 'Cache in Memory' is fastest but uses more RAM. 'Stream' reads from disk each epoch. 'Cache to Disk' saves processed data to disk.", keywords: "cache memory stream disk" },
  dataloaderWorkers: { id: "field-dataloaderworkers", label: "Dataloader Workers", hint: "Number of parallel workers for loading training data. More workers = faster data loading but more CPU/memory usage. 0 = main thread only. Only takes effect with a caching pipeline (Cache in Memory / Cache to Disk); the Stream pipeline forces 0." },
  accelerator: { id: "field-accelerator", label: "Accelerator", hint: "Hardware to use for training. 'Auto' detects available hardware. Use 'cuda' for NVIDIA GPUs, 'mps' for Apple Silicon, or 'cpu' for CPU-only (slow).", keywords: "gpu cuda mps cpu device hardware" },
  numDevices: { id: "field-numdevices", label: "Number of Devices", hint: "Number of GPUs/devices to use for training. Set to 1 for single-GPU training.", keywords: "gpu devices" },
  trainerStrategy: { id: "field-trainerstrategy", label: "Multi-GPU Strategy", hint: "Distributed-training strategy across multiple GPUs. 'auto' lets Lightning choose; 'ddp' (DistributedDataParallel) is the common multi-GPU default; 'fsdp' (Fully Sharded Data Parallel) shards model state for very large models. Only applies when Number of Devices > 1.", keywords: "gpu multi ddp fsdp strategy distributed parallel" },
  deviceIndices: { id: "field-deviceindices", label: "GPU Indices", hint: "Which GPUs to train on, by index, e.g. \"1\" or \"0, 2\". Overrides Number of Devices. Leave empty to start from GPU 0.", keywords: "gpu device index indices cuda select which" },
  secWandb: { id: "pipeline-wandb", label: "WandB", keywords: "weights and biases w&b logging" },
  wandbEnable: { id: "field-wandb-enable", label: "Enable WandB for logging", hint: "Log training metrics, loss curves, and visualizations to Weights & Biases for experiment tracking.", keywords: "wandb w&b weights and biases" },
  wandbOffline: { id: "field-wandb-offline", label: "Offline Mode", hint: "Log to local disk only — no network or W&B login required. Upload later with `wandb sync`.", keywords: "wandb w&b offline mode local sync network airgap" },
  wandbApiKey: { id: "field-wandb-apikey", label: "API Key", hint: "W&B API key from wandb.ai/authorize. Optional — leave blank if you've run 'wandb login' or set the WANDB_API_KEY environment variable.", keywords: "wandb w&b api key token auth login" },
  wandbUploadViz: { id: "field-wandb-uploadviz", label: "Upload Viz", hint: "Upload prediction visualization images to W&B for remote viewing.", keywords: "wandb w&b" },
  wandbOpenBrowser: { id: "field-wandb-openbrowser", label: "Open in browser", hint: "Automatically open the W&B run page in your browser when training starts.", keywords: "wandb w&b" },
  wandbEntity: { id: "field-wandb-entity", label: "Entity Name", keywords: "wandb w&b entity" },
  wandbProject: { id: "field-wandb-project", label: "Project Name", keywords: "wandb w&b project" },
  wandbRunId: { id: "field-wandb-runid", label: "Previous Run ID", keywords: "wandb w&b resume" },
  wandbGroup: { id: "field-wandb-group", label: "Group Name", keywords: "wandb w&b" },
  secEvaluation: { id: "pipeline-evaluation", label: "Evaluation" },
  evalEnable: { id: "field-eval-enable", label: "Run evaluation during training", hint: "Run inference on validation frames at epoch intervals and compute pose metrics (mOKS, mAP, PCK). Useful for monitoring training quality beyond loss.", keywords: "evaluation metrics moks map pck" },
  evalFrequency: { id: "field-eval-frequency", label: "Frequency (epochs)", keywords: "evaluation frequency epochs" },
  evalOksStddev: { id: "field-eval-oksstddev", label: "OKS Std. Dev.", hint: "Object Keypoint Similarity standard deviation used when scoring evaluation predictions.", keywords: "evaluation oks stddev standard deviation" },
  evalOksScale: { id: "field-eval-oksscale", label: "OKS Scale", hint: "Override the OKS scale used during evaluation. Leave empty to use the model's own scale.", keywords: "evaluation oks scale" },
  evalMatchThreshold: { id: "field-eval-matchthreshold", label: "Match Threshold", hint: "Centroid models: max centroid distance in pixels to count as a match. Segmentation models: minimum mask IoU (0, 1].", keywords: "evaluation pck centroid distance match threshold iou" },
  secOutput: { id: "pipeline-output", label: "Output" },
  runName: { id: "field-runname", label: "Run Name", hint: "Name for this training run. Leave empty to auto-generate from timestamp and head type." },
  runsFolder: { id: "field-runsfolder", label: "Runs Folder", hint: "Directory where the run folder and checkpoints will be created." },
  checkpoint: { id: "field-checkpoint", label: "Checkpoint", hint: "Best Model saves the highest-scoring checkpoint(s) (by the Monitor metric). Latest Model also saves a last.ckpt after every checkpoint, useful for resuming training.", keywords: "best model latest model save" },
  checkpointTopK: { id: "field-checkpoint-topk", label: "Keep Top N", hint: "How many of the best checkpoints to keep. -1 keeps all of them.", keywords: "save top k checkpoint retention count" },
  checkpointMonitor: { id: "field-checkpoint-monitor", label: "Monitor", hint: "Metric name used to pick the \"best\" checkpoint(s), e.g. val/loss.", keywords: "checkpoint monitor metric" },
  checkpointMode: { id: "field-checkpoint-mode", label: "Mode", hint: "Direction of improvement for the Monitor metric — Min for loss-like metrics, Max for accuracy-like metrics.", keywords: "checkpoint mode min max" },
  visualization: { id: "field-visualization", label: "Visualization", hint: "Visualize Predictions saves sample prediction images each epoch (used by this app's epoch scrubber to review training progress). Keep Viz Images keeps that folder after training instead of deleting it; only has an effect when Visualize Predictions is on.", keywords: "visualize predictions keep viz images" },
  exportFormat: { id: "field-export-format", label: "Export Model", hint: "Convert the trained model to a portable runtime after training completes, for faster inference. ONNX runs everywhere; TensorRT is NVIDIA-only (CUDA). The sleap-nn [export] support is installed automatically before training if you pick a format.", keywords: "export onnx tensorrt model convert runtime" },
  useExportedForInference: { id: "field-use-exported-inference", label: "Use exported for inference", hint: "Run the post-training inference on the exported model instead of the PyTorch checkpoint. Falls back to the checkpoint automatically if the exported model fails to load or run.", keywords: "export onnx tensorrt inference runtime fallback" },
  secRemote: { id: "pipeline-remote", label: "Remote Training" },
} satisfies Record<string, SearchField>;

const HEAD_FIELD_DEFS = {
  secData: { id: "head-data", label: "Data" },
  validationFraction: { id: "field-validationfraction", label: "Validation Fraction", hint: 'Fraction of labeled frames to use as a validation set. Ignored if "Overfit Mode" is enabled.', keywords: "val fraction split" },
  overfitMode: { id: "field-overfitmode", label: "Overfit Mode (train=val)", hint: "If enabled, the same data will be used for both training and validation. This is useful for intentional overfitting on small datasets (fewer than 10 labeled frames) to test model capacity.", keywords: "overfit" },
  randomSeed: { id: "field-randomseed", label: "Random Seed", keywords: "seed reproducible split" },
  useNegativeFrames: { id: "field-usenegativeframes", label: "Use Negative Frames", hint: "If enabled, frames you explicitly marked as negative (background frames with no instances) are added to the training set. The model learns to predict nothing on them, reducing false positives on empty frames. Mark frames in the labeling window with Labels > Mark Frame as Negative (N). Has no effect for centered-instance and top-down-ID models.", keywords: "negative background empty frames false positives", conditional: true },
  negativeLossWeight: { id: "field-negativelossweight", label: "Negative Loss Weight", hint: "Relative weight of the loss on negative (background) frames. 1.0 weights them the same as labeled frames; increase above 1.0 if false positives persist, or decrease below 1.0 to reduce their influence. Must be greater than 0. Only used when Use Negative Frames is enabled.", keywords: "negative background loss weight", conditional: true },
  inputScaling: { id: "field-inputscaling", label: "Input Scaling", keywords: "scale rescale downsample input scale" },
  cropSize: { id: "field-cropsize", label: "Crop Size", keywords: "crop bounding box", conditional: true },
  secAugmentation: { id: "head-augmentation", label: "Augmentation" },
  rotation: { id: "field-rotation", label: "Rotation", keywords: "augmentation angle rotate" },
  scaleAug: { id: "field-scaleaug", label: "Scale", keywords: "scale augmentation" },
  uniformNoise: { id: "field-uniformnoise", label: "Uniform Noise", keywords: "augmentation noise" },
  gaussianNoise: { id: "field-gaussiannoise", label: "Gaussian Noise", keywords: "augmentation noise" },
  contrast: { id: "field-contrast", label: "Contrast", keywords: "augmentation gamma" },
  brightness: { id: "field-brightness", label: "Brightness", keywords: "augmentation" },
  flip: { id: "field-flip", label: "Flip Left/Right", keywords: "augmentation mirror horizontal flip symmetry symmetries" },
  secOptimization: { id: "head-optimization", label: "Optimization" },
  optimizer: { id: "field-optimizer", label: "Optimizer", hint: "Adam is the default. AdamW applies weight decay separately from the gradient update.", keywords: "adam adamw optimizer" },
  trainStepsPerEpoch: { id: "field-trainstepsperepoch", label: "Steps per Epoch", hint: "Batches per epoch. Auto runs one pass over the training data, or Min Steps per Epoch if that's more.", keywords: "batches per epoch iterations steps" },
  minTrainStepsPerEpoch: { id: "field-mintrainstepsperepoch", label: "Min Steps per Epoch", hint: "Fewest batches per epoch when Steps per Epoch is Auto. Keeps epochs from being very short on small datasets; lower it to finish epochs sooner.", keywords: "min batches per epoch iterations steps small dataset" },
  batchSize: { id: "field-batchsize", label: "Batch Size", hint: "Number of examples per minibatch. Higher numbers can increase generalization by averaging gradient updates over more examples, at the cost of more GPU memory. Lower numbers may lead to overfitting but can help optimization with few varied examples." },
  maxEpochs: { id: "field-maxepochs", label: "Epochs", hint: "Maximum number of epochs to train for. Training can be stopped manually or automatically if early stopping is enabled and a plateau is detected.", keywords: "max epochs" },
  learningRate: { id: "field-learningrate", label: "Initial Learning Rate", hint: "The initial learning rate for the optimizer. Typically 1e-3 or 1e-4. Can be decreased automatically with learning rate reduction on plateau. If too high or too low, training may fail to find good initial local minima.", keywords: "lr learning rate" },
  lrSchedulerType: { id: "field-lrschedulertype", label: "LR Scheduler", hint: "How the learning rate changes over training. Reduce on Plateau lowers it when validation loss stalls; Step decays it on a fixed epoch schedule; the warmup schedulers ramp up then cosine/linearly decay it.", keywords: "learning rate scheduler step cosine warmup decay plateau" },
  lrStepSize: { id: "field-lrscheduler-stepsize", label: "Step Size", keywords: "learning rate scheduler step lr", conditional: true },
  lrGamma: { id: "field-lrscheduler-gamma", label: "Gamma", keywords: "learning rate scheduler step lr decay factor", conditional: true },
  lrThreshold: { id: "field-lrscheduler-threshold", label: "Threshold", keywords: "learning rate scheduler reduce plateau" },
  lrThresholdMode: { id: "field-lrscheduler-thresholdmode", label: "Threshold Mode", keywords: "learning rate scheduler reduce plateau rel abs" },
  lrCooldown: { id: "field-lrscheduler-cooldown", label: "Cooldown", keywords: "learning rate scheduler reduce plateau" },
  lrPatience: { id: "field-lrscheduler-patience", label: "LR Patience", keywords: "learning rate scheduler reduce plateau patience" },
  lrFactor: { id: "field-lrscheduler-factor", label: "Factor", keywords: "learning rate scheduler reduce plateau" },
  lrMinLR: { id: "field-lrscheduler-minlr", label: "Min LR", keywords: "learning rate scheduler reduce plateau minimum" },
  lrCosineWarmupEpochs: { id: "field-lrscheduler-cosine-warmupepochs", label: "Warmup Epochs", keywords: "learning rate scheduler cosine annealing warmup", conditional: true },
  lrCosineWarmupStartLR: { id: "field-lrscheduler-cosine-warmupstartlr", label: "Warmup Start LR", keywords: "learning rate scheduler cosine annealing warmup", conditional: true },
  lrCosineEtaMin: { id: "field-lrscheduler-cosine-etamin", label: "Eta Min", keywords: "learning rate scheduler cosine annealing warmup minimum", conditional: true },
  lrLinearWarmupEpochs: { id: "field-lrscheduler-linear-warmupepochs", label: "Warmup Epochs", keywords: "learning rate scheduler linear warmup decay", conditional: true },
  lrLinearWarmupStartLR: { id: "field-lrscheduler-linear-warmupstartlr", label: "Warmup Start LR", keywords: "learning rate scheduler linear warmup decay", conditional: true },
  lrLinearEndLR: { id: "field-lrscheduler-linear-endlr", label: "End LR", keywords: "learning rate scheduler linear warmup decay", conditional: true },
  stopOnPlateau: { id: "field-stoponplateau", label: "Stop Training on Plateau", hint: "If enabled, training will terminate automatically when the validation loss plateaus. This saves time and compute, and prevents training into the overfitting regime.", keywords: "early stopping plateau" },
  plateauMinDelta: { id: "field-plateaumindelta", label: "Plateau Min. Delta", hint: "Minimum absolute decrease in the loss in order to consider an epoch as not in a plateau.", keywords: "plateau min delta" },
  plateauPatience: { id: "field-earlystopping", label: "Plateau Patience", hint: "Number of epochs without an improvement of at least min_delta in order for a plateau to be detected.", keywords: "early stopping patience plateau" },
  onlineMining: { id: "field-onlinemining", label: "Online Mining", hint: "If enabled, online hard keypoint mining (OHKM) will compute loss per keypoint, sort from easy to hard, and scale hard keypoints to have higher weight. This encourages training to focus on tricky body parts. If disabled, all keypoints are weighted equally.", keywords: "ohkm hard keypoint mining" },
  minHardKeypoints: { id: "field-minhardkeypoints", label: "Min Hard Keypoints", keywords: "ohkm mining online" },
  maxHardKeypoints: { id: "field-maxhardkeypoints", label: "Max Hard Keypoints", keywords: "ohkm mining online" },
  hardToEasyRatio: { id: "field-hardtoeasyratio", label: "Hard/Easy Ratio", keywords: "ohkm mining online ratio hard easy" },
  lossScale: { id: "field-lossscale", label: "Loss Scale", keywords: "ohkm mining online loss scale" },
  secModel: { id: "head-model", label: "Model" },
  backbone: { id: "field-backbone", label: "Backbone", hint: "Select the backbone architecture. UNet is the default and works well for most cases. ConvNeXt and Swin Transformer can start from ImageNet-pretrained weights, which need RGB input.", keywords: "unet convnext swin architecture" },
  backboneSize: { id: "field-backbonesize", label: "Model Size", hint: "Size of the ConvNeXt / Swin Transformer encoder. Larger sizes have more capacity but train slower and use more GPU memory. Tiny is a good default.", keywords: "convnext swin tiny small base large variant", conditional: true },
  pretrainedWeights: { id: "field-pretrainedweights", label: "Pretrained Weights (ImageNet)", hint: "Initialize the encoder from torchvision's ImageNet weights (downloaded on first use). Usually trains faster and generalizes better than from scratch. Requires RGB input — grayscale videos are converted.", keywords: "pretrained imagenet weights transfer convnext swin", conditional: true },
  // Pretrained (HuggingFace / timm) backbones, sleap-nn >= 0.4 (lib/vitBackbone.ts).
  vitModel: { id: "field-vit-model", label: "Pretrained Model", hint: "The pretrained encoder, downloaded from HuggingFace (timm models are the ones under timm/). Plain ViTs (DINOv2/v3, CLIP, SigLIP, ...) feed a pyramid neck and decoder; hierarchical ones (ConvNeXtV2, ResNet, Swinv2) feed the decoder directly. Needs sleap-nn 0.4 with the backbones extra; weights download on first use.", keywords: "vit dinov2 dinov3 huggingface timm transformer clip siglip eva model name backbone", conditional: true },
  vitWeights: { id: "field-vit-weights", label: "Load Pretrained Weights", hint: "Download and load the encoder's pretrained weights. Off builds the same architecture with random weights.", keywords: "vit pretrained weights random init", conditional: true },
  vitFreeze: { id: "field-vit-freeze", label: "Freeze Encoder", hint: "Keep the pretrained encoder fixed and train only the neck, decoder and heads. Faster and lighter; can help on very small datasets.", keywords: "vit freeze feature extraction fine-tune", conditional: true },
  vitTokenStride: { id: "field-vit-tokenstride", label: "Token Stride", hint: "Stride of the ViT's token grid. Auto is 16 (a patch-14 model is resized to it). 8 gives a 2x finer grid at about 4x the encoder cost.", keywords: "vit token stride patch grid resolution", conditional: true },
  vitDecoder: { id: "field-vit-decoder", label: "ViT Decoder", hint: "How the ViT's tokens become output maps. Pyramid neck + UNet decoder is the default. ViTPose classic/simple and pixel-shuffle read only the last layer, decode to Output Stride 4, and are faster; pixel-shuffle keeps TensorRT engines small.", keywords: "vit decoder vitpose classic simple pixel shuffle pixshuf neck", conditional: true },
  vitNeck: { id: "field-vit-neck", label: "Pyramid Neck", hint: "DPT taps one ViT layer per pyramid level. SFP (ViTDet Simple Feature Pyramid) builds every level from the last layer.", keywords: "vit neck dpt sfp pyramid vitdet", conditional: true },
  vitDecoderChannels: { id: "field-vit-decoderchannels", label: "Decoder Channels", hint: "Classic: channels of the deconv blocks. Pixel-shuffle: channels at stride 8 (the default 256 means 96).", keywords: "vit decoder channels width", conditional: true },
  vitDetailStem: { id: "field-vit-detailstem", label: "Detail Stem", hint: "Add a light conv stream on the image whose stride-2/4/8 features join the pyramid, giving the decoder real detail below the token stride (~0.3 M parameters).", keywords: "vit detail stem skip high resolution", conditional: true },
  vitDetailSkipChannels: { id: "field-vit-stemchannels", label: "Stride-8 Stem Channels", hint: "Width of the pixel-shuffle decoder's stride-8 image stem (at least 16).", keywords: "vit pixel shuffle stem channels detail skip", conditional: true },
  vitDropPath: { id: "field-vit-droppath", label: "Drop Path Rate", hint: "Stochastic depth, ramped from 0 at the first block to this value at the last (0.1-0.3 is typical). Empty keeps the checkpoint's own. Ignored by CLIP, SigLIP, ViT and MAE.", keywords: "vit drop path stochastic depth regularization", conditional: true },
  vitGradCkpt: { id: "field-vit-gradckpt", label: "Gradient Checkpointing", hint: "Recompute encoder activations in the backward pass: less GPU memory, slower steps.", keywords: "vit gradient checkpointing memory", conditional: true },
  encoderLrScale: { id: "field-vit-encoderlrscale", label: "Encoder LR Scale", hint: "Learning-rate multiplier for the pretrained encoder (e.g. 0.1 moves it more slowly than the new neck and decoder). Empty = 1.", keywords: "vit encoder learning rate scale fine-tune optimizer", conditional: true },
  layerDecay: { id: "field-vit-layerdecay", label: "Layer Decay", hint: "Layer-wise learning-rate decay for plain-ViT blocks: earlier blocks train more slowly (0.65-0.9 is common). Empty = off.", keywords: "vit layer decay learning rate optimizer", conditional: true },
  // Spatial keypoint prompts (sleap-nn >= 0.4.0a3, lib/spatialPrompts.ts).
  promptsEnabled: { id: "field-prompts-enable", label: "Spatial Prompts (experimental)", hint: "Draw the box detector's keypoints for each animal into its crop as extra input, so the model knows which animal in a crowded crop to pose. Works on UNet and Pretrained backbones (sleap-nn 0.4.0a3+), with box crops. At inference sleap-nn draws them from the detector's predicted keypoints, matched by node name; without them the model runs prompt-free.", keywords: "prompt prompts spatial keypoint hint conditioning crowded overlap hierarchical", conditional: true },
  promptMode: { id: "field-prompts-mode", label: "Prompt", hint: "Draw this animal's prompt nodes only, or also the same nodes of the other animals overlapping the crop (twice the channels).", keywords: "prompt mode neighbours neighbors overlapping", conditional: true },
  promptNodes: { id: "field-prompts-nodes", label: "Prompt Nodes", hint: "The nodes drawn as prompts, one channel each (a Gaussian at the point). Pick a few distinctive ones the detector predicts well.", keywords: "prompt nodes keypoints channels", conditional: true },
  promptEdges: { id: "field-prompts-edges", label: "Prompt Lines", hint: "Optional line channels between two prompt nodes (a soft ridge along the segment).", keywords: "prompt edges lines", conditional: true },
  promptSigma: { id: "field-prompts-sigma", label: "Prompt Sigma", hint: "Width of each prompt Gaussian in crop pixels, in training and at inference.", keywords: "prompt sigma gaussian width", conditional: true },
  promptVisPower: { id: "field-prompts-vispower", label: "Visibility Power", hint: "At inference, the detector's keypoint visibilities are raised to this power before drawing (higher fades uncertain points).", keywords: "prompt visibility power inference", conditional: true },
  promptDetectorKeypoints: { id: "field-prompts-detectorkeypoints", label: "Detector Predicts Prompt Nodes", hint: "Also train the DETR box detector to predict the prompt nodes (detr.keypoints). sleap-nn draws its predictions as the prompts at inference. A DETR detector with keypoints can't be exported to ONNX / TensorRT.", keywords: "prompt detr detector keypoints", conditional: true },
  promptCorruption: { id: "field-prompts-corruption", label: "Prompt Corruption (training)", hint: "Training draws prompts from the labels and corrupts them like detector output, so the model doesn't trust them blindly: dropped prompts, dropped points, jitter, a swapped or misplaced point. sleap-nn's defaults are a good start.", keywords: "prompt dropout jitter corruption augmentation neighbours", conditional: true },
  // NVFP4 quantization-aware training (sleap-nn >= 0.4.0a3, lib/qat.ts).
  qatEnable: { id: "field-qat-enable", label: "NVFP4 Quantization-Aware Training", hint: "Train with the NVFP4 TensorRT engine's 4-bit rounding in the encoder's linear layers, so an nvfp4 export (Blackwell GPUs) keeps its accuracy. Use it as a short fine-tune of a trained model: init from it, learning rate ~3e-5, weight EMA, 3-4 epochs. Saves the activation ranges the export needs. Experimental, sleap-nn 0.4.0a3+.", keywords: "qat quantization aware training nvfp4 fp4 blackwell tensorrt export", conditional: true },
  qatTargets: { id: "field-qat-targets", label: "QAT Layers", hint: "Module-name globs of the linear layers to train quantized, e.g. backbone.enc.*.mlp.fc*. Empty: every linear layer of the plain-ViT encoder, which is what the export quantizes by default; export with the same layers if you change it.", keywords: "qat targets layers globs quantization", conditional: true },
  qatAmaxDecay: { id: "field-qat-amaxdecay", label: "QAT Range EMA Decay", hint: "Decay of each layer's running activation-range average (training quantizes with the larger of the batch's range and this average).", keywords: "qat amax ema decay activation range", conditional: true },
  // Re-ID embedding model (sleap-nn >= 0.3.4, lib/embeddingModel.ts).
  embeddingDim: { id: "field-embedding-dim", label: "Embedding Size", hint: "Length of the appearance vector each crop becomes (embedding_dim).", keywords: "embedding dim size vector re-id reid appearance", conditional: true },
  embeddingFcLayers: { id: "field-embedding-fclayers", label: "FC Layers", hint: "Fully-connected layers between the pooled features and the vector.", keywords: "embedding fc layers", conditional: true },
  embeddingFcUnits: { id: "field-embedding-fcunits", label: "FC Units", hint: "Units in each fully-connected layer.", keywords: "embedding fc units", conditional: true },
  embeddingPool: { id: "field-embedding-pool", label: "Pooling", hint: "How the encoder's feature map is pooled into one vector. Auto uses Average for a frozen pretrained encoder (its features are about half negative, which GeM discards) and GeM otherwise.", keywords: "embedding pool gem max average", conditional: true },
  embeddingNormalize: { id: "field-embedding-normalize", label: "Normalize Vector", hint: "L2-normalize the vector (in training and at inference). Appearance matching compares vectors by cosine similarity.", keywords: "embedding normalize l2", conditional: true },
  embeddingFreeze: { id: "field-embedding-freeze", label: "Freeze Pretrained Encoder", hint: "Keep the pretrained encoder fixed and train only what sits on top. Without pretrained weights the encoder would stay random (sleap-nn warns).", keywords: "embedding freeze backbone encoder", conditional: true },
  embeddingAnchor: { id: "field-embedding-anchor", label: "Crop Anchor Part", hint: "Node the re-ID crop is centered on (pose data). None centers on the mean of the visible nodes.", keywords: "embedding anchor part crop center", conditional: true },
  embeddingCentroidMethod: { id: "field-embedding-centroidmethod", label: "Crop Centering", hint: "How the crop center is computed from the pose. Geometric median moves least when one node is mislocalized.", keywords: "embedding centroid method center of mass bbox geometric median", conditional: true },
  embeddingCentroidFallback: { id: "field-embedding-centroidfallback", label: "If Anchor Hidden", hint: "Center to use when the anchor part isn't visible.", keywords: "embedding centroid fallback anchor hidden", conditional: true },
  embeddingDetectionMode: { id: "field-embedding-detectionmode", label: "Detections", hint: "Which detections are cropped: poses or segmentation masks. Auto picks masks with mask burn-in, else whichever has more samples.", keywords: "embedding detection mode pose mask carrier", conditional: true },
  embeddingBurnIn: { id: "field-embedding-burnin", label: "Mask Burn-In", hint: "Blank out everything outside the animal's mask in the crop (mask data), so the vector describes the animal, not its surroundings.", keywords: "embedding burn in mask background", conditional: true },
  embeddingBackgroundFill: { id: "field-embedding-backgroundfill", label: "Background Fill", hint: "What the masked-out background becomes. Noise forces the model to ignore background texture.", keywords: "embedding background fill black grey mean noise", conditional: true },
  embeddingCropCentering: { id: "field-embedding-cropcentering", label: "Mask Crop Centering", hint: "Mask data only: center the crop on the mask's center of mass, or on its box center (better for concave masks).", keywords: "embedding crop centering mask com bbox", conditional: true },
  embeddingPositives: { id: "field-embedding-positives", label: "Positives", hint: "Which crops count as the same animal. Across videos: the same identity (or the same track name, if track names are global). In a video: the same track. Augmented views: only two augmented copies of the same crop, so no tracks are needed.", keywords: "embedding positives scope global id tracklet aug view self-supervised", conditional: true },
  embeddingNegatives: { id: "field-embedding-negatives", label: "Negatives From", hint: "Which crops count as different animals: others in the same frame (hard negatives; assumes one detection per animal) and the rest of the batch.", keywords: "embedding negatives sources same frame in batch", conditional: true },
  embeddingExcludeSameTrack: { id: "field-embedding-excludesametrack", label: "Skip Same-Track Negatives", hint: "Never use two crops of the same track in a video as a negative pair.", keywords: "embedding exclude same track", conditional: true },
  embeddingSameVideo: { id: "field-embedding-samevideo", label: "Negatives From the Same Video Only", hint: "Use only negatives from the same video. Required with \"Same track in a video\": across videos, two tracks aren't known to be different animals.", keywords: "embedding restrict same video", conditional: true },
  embeddingLoss: { id: "field-embedding-loss", label: "Loss", hint: "Contrastive loss: SupCon (default), InfoNCE, or Triplet.", keywords: "embedding loss supcon infonce triplet contrastive", conditional: true },
  embeddingTemperature: { id: "field-embedding-temperature", label: "Temperature", hint: "Softmax temperature of SupCon / InfoNCE.", keywords: "embedding temperature", conditional: true },
  embeddingMargin: { id: "field-embedding-margin", label: "Margin", hint: "Triplet loss margin.", keywords: "embedding margin triplet", conditional: true },
  embeddingSampler: { id: "field-embedding-sampler", label: "Batch Sampler", hint: "How a batch is drawn: P groups × K crops each, one video per batch (for in-video tracks), or random (self-supervised). Each step is P × K crops; the Batch Size setting doesn't apply.", keywords: "embedding sampler pk within video random batch", conditional: true },
  embeddingGroups: { id: "field-embedding-groups", label: "Groups per Batch (P)", hint: "Animals (or tracks) per batch.", keywords: "embedding groups per batch p", conditional: true },
  embeddingSamplesPerGroup: { id: "field-embedding-samplespergroup", label: "Crops per Group (K)", hint: "Crops of each animal per batch.", keywords: "embedding samples per group k crops", conditional: true },
  embeddingProjection: { id: "field-embedding-projection", label: "Projection Head", hint: "Train through an extra projection head (SupCon / InfoNCE) that is dropped at inference.", keywords: "embedding projection head", conditional: true },
  embeddingProjectionDim: { id: "field-embedding-projectiondim", label: "Projection Size", hint: "Width of the projection head.", keywords: "embedding projection dim", conditional: true },
  embeddingProofread: { id: "field-embedding-proofread", label: "Tracks Are Proofread", hint: "Tracks have no identity swaps within a video. \"Same track in a video\" relies on it.", keywords: "embedding identity tracks proofread", conditional: true },
  embeddingGlobalNames: { id: "field-embedding-globalnames", label: "Track Names Are Global", hint: "The same track name means the same animal in every video, so it can stand in for an identity. \"Same animal across videos\" needs this unless the labels carry identities.", keywords: "embedding identity track names global", conditional: true },
  embeddingDeduplicated: { id: "field-embedding-deduplicated", label: "One Detection per Animal", hint: "No duplicate detections of an animal in a frame. Same-frame negatives rely on it.", keywords: "embedding identity detections deduplicated", conditional: true },
  embeddingSelectMetric: { id: "field-embedding-selectmetric", label: "Best-Model Metric", hint: "Retrieval metric, measured on the validation crops every evaluation epoch, that picks the best checkpoint and drives early stopping.", keywords: "embedding eval select metric rank1 map auc knn eer", conditional: true },
  // Experimental centered-instance heads + SimCC (sleap-nn 0.4.0a1–a3, lib/cropHeadExtras.ts).
  probpose: { id: "field-cropextras-probpose", label: "ProbPose Head (experimental)", hint: "Add a ProbPose head: per node, calibrated probabilities that the point is inside the crop, visible, or outside it. At inference, ProbPose Threshold (Inference settings) drops points it calls absent. sleap-nn 0.4.0a1+.", keywords: "probpose visibility presence absent head experimental", conditional: true },
  probposeLossWeight: { id: "field-cropextras-probposeweight", label: "ProbPose Loss Weight", hint: "Weight of the ProbPose loss.", keywords: "probpose loss weight", conditional: true },
  probposeEoks: { id: "field-cropextras-probposeeoks", label: "Expected-OKS Score", hint: "Also predict one expected-OKS quality score per crop.", keywords: "probpose eoks expected oks score quality", conditional: true },
  probposeEoksLossWeight: { id: "field-cropextras-probposeeoksweight", label: "Expected-OKS Loss Weight", hint: "Weight of the expected-OKS loss.", keywords: "probpose eoks loss weight", conditional: true },
  cosineHead: { id: "field-cropextras-cosine", label: "Cosine Head (experimental)", hint: "Use a cosine-similarity output layer (normalized features and weights, a scale per node) instead of a plain convolution. sleap-nn 0.4.0a1+.", keywords: "cosine head experimental", conditional: true },
  cosineScale: { id: "field-cropextras-cosinescale", label: "Cosine Scale", hint: "Initial per-node scale of the cosine head.", keywords: "cosine scale", conditional: true },
  imcorr: { id: "field-cropextras-imcorr", label: "ImCorr Refinement (experimental)", hint: "Add a sub-pixel refinement head that samples a small patch around each coarse peak and predicts an offset. sleap-nn 0.4.0a2+.", keywords: "imcorr refinement subpixel offset head experimental", conditional: true },
  imcorrProjChannels: { id: "field-cropextras-imcorrchannels", label: "ImCorr Channels", hint: "Projected feature channels of the ImCorr head.", keywords: "imcorr channels proj", conditional: true },
  imcorrWindow: { id: "field-cropextras-imcorrwindow", label: "ImCorr Window", hint: "Side of the sampled patch (odd).", keywords: "imcorr window patch", conditional: true },
  imcorrHiddenDim: { id: "field-cropextras-imcorrhidden", label: "ImCorr Hidden Size", hint: "Hidden size of the ImCorr MLP.", keywords: "imcorr hidden dim", conditional: true },
  imcorrMaxOffset: { id: "field-cropextras-imcorrmaxoffset", label: "ImCorr Max Offset", hint: "Largest refinement offset, in crop pixels.", keywords: "imcorr max offset", conditional: true },
  imcorrLossWeight: { id: "field-cropextras-imcorrweight", label: "ImCorr Loss Weight", hint: "Weight of the refinement loss.", keywords: "imcorr loss weight", conditional: true },
  chirality: { id: "field-cropextras-chirality", label: "Chirality Head (experimental)", hint: "Add a handedness head: is the animal seen from one side or the other along its body axis. With view-factored training, left/right nodes are swapped by the predicted handedness (Chirality View in Inference settings). sleap-nn 0.4.0a2+.", keywords: "chirality handedness left right mirror head experimental", conditional: true },
  chiralityAxis: { id: "field-cropextras-chiralityaxis", label: "Body Axis (front \u2192 back)", hint: "The front and back nodes that define the body axis handedness is measured against.", keywords: "chirality anterior posterior front back axis nodes", conditional: true },
  chiralityPairs: { id: "field-cropextras-chiralitypairs", label: "Left/Right Pairs", hint: "Symmetric node pairs used for chirality supervision and view-factored channel swaps.", keywords: "chirality bilateral pairs left right symmetry", conditional: true },
  chiralityViewFactored: { id: "field-cropextras-chiralityviewfactored", label: "View-Factored Training", hint: "Train on targets put into one canonical handedness, and swap the left/right channels back by the predicted handedness at evaluation. Needs left/right pairs.", keywords: "chirality view factored", conditional: true },
  chiralityLossWeight: { id: "field-cropextras-chiralityweight", label: "Chirality Loss Weight", hint: "Weight of the chirality loss.", keywords: "chirality loss weight", conditional: true },
  chiralityFeatureSource: { id: "field-cropextras-chiralitysource", label: "Chirality Features", hint: "Which features feed the chirality head: the stride-4 decoder (default) or the encoder (sleap-nn 0.4.0a3+).", keywords: "chirality feature source decoder encoder", conditional: true },
  chiralityPosWeight: { id: "field-cropextras-chiralityposweight", label: "Chirality Positive Weight", hint: "Weight of positive-handedness samples, to balance a rare handedness (sleap-nn 0.4.0a3+).", keywords: "chirality positive weight balance", conditional: true },
  simcc: { id: "field-cropextras-simcc", label: "SimCC Decoder (experimental)", hint: "Predict each coordinate as a 1-D classification over bins instead of a heatmap (plain ViT backbones). The model reads crops of exactly the configured crop size; A runs at output stride 16, B at 8. sleap-nn 0.4.0a3+.", keywords: "simcc coordinate classification decoder vit experimental", conditional: true },
  windowedSize: { id: "field-windowed-size", label: "DINOv2 Size", hint: "Size of RF-DETR's windowed DINOv2 encoder and the DINOv2 checkpoint it starts from.", keywords: "dinov2 windowed rf-detr detr size vit small base", conditional: true },
  numWindows: { id: "field-windowed-numwindows", label: "Attention Windows", hint: "Attention windows per side in the blocks between taps (1 = global attention everywhere). Input sides are padded to a multiple of 16 x this.", keywords: "dinov2 windowed rf-detr detr attention windows", conditional: true },
  stemStride: { id: "field-stemstride", label: "Stem Stride", keywords: "downsampling stride" },
  maxStride: { id: "field-maxstride", label: "Max Stride", keywords: "downsampling receptive field stride" },
  filters: { id: "field-filters", label: "Filters", keywords: "channels" },
  filtersRate: { id: "field-filtersrate", label: "Filters Rate", keywords: "channels scale" },
  middleBlock: { id: "field-middleblock", label: "Middle Block" },
  upInterpolate: { id: "field-upinterpolate", label: "Up Interpolate", keywords: "bilinear upsampling" },
  sigma: { id: "field-sigma", label: "Sigma", hint: "Spread of the Gaussian distribution of the confidence maps. Smaller values are more precise but harder to learn. Larger values are easier to learn but less precise. This spread is in units of pixels of the model input image (after any input scaling)." },
  outputStride: { id: "field-outputstride", label: "Output Stride", keywords: "resolution downsample stride" },
  confmapsLossWeight: { id: "field-confmapsweight", label: "Confmaps Loss Weight", keywords: "loss weight", conditional: true },
  pafsLossWeight: { id: "field-pafsweight", label: "PAFs Loss Weight", keywords: "loss weight part affinity fields", conditional: true },
  classVectorsLossWeight: { id: "field-classvectorsweight", label: "Class Vectors Loss Weight", keywords: "loss weight identity classification", conditional: true },
  classMapsLossWeight: { id: "field-classmapsweight", label: "Class Maps Loss Weight", keywords: "loss weight identity classification", conditional: true },
  pafsSigma: { id: "field-pafssigma", label: "Sigma for Edges", hint: "Spread of the part affinity fields around each edge, in pixels of the model input.", keywords: "sigma pafs part affinity fields edges", conditional: true },
  pafsOutputStride: { id: "field-pafsoutputstride", label: "PAFs Output Stride", hint: "Output stride of the part affinity fields. Often coarser than the confidence maps'.", keywords: "stride pafs part affinity fields resolution", conditional: true },
  classMapsSigma: { id: "field-classmapssigma", label: "Class Maps Sigma", hint: "Spread of the identity class maps, in pixels of the model input.", keywords: "sigma class maps identity", conditional: true },
  classMapsOutputStride: { id: "field-classmapsoutputstride", label: "Class Maps Output Stride", keywords: "stride class maps identity resolution", conditional: true },
  classVectorsFcLayers: { id: "field-classvectorsfclayers", label: "FC Layers", hint: "Fully connected layers in the identity classifier.", keywords: "identity class vectors fully connected layers", conditional: true },
  classVectorsFcUnits: { id: "field-classvectorsfcunits", label: "FC Units", hint: "Units in each fully connected layer of the identity classifier.", keywords: "identity class vectors fully connected units", conditional: true },
  classVectorsGlobalPool: { id: "field-classvectorsglobalpool", label: "Global Pool", hint: "Pool the features over the whole crop before the fully connected layers.", keywords: "identity class vectors global pooling", conditional: true },
} satisfies Record<string, SearchField>;

export type IndexedField = SearchField & { tab: "pipeline" | "head" };

export const SEARCHABLE_FIELDS: IndexedField[] = [
  ...Object.values(PIPELINE_FIELD_DEFS).map((f) => ({ ...f, tab: "pipeline" as const })),
  ...Object.values(HEAD_FIELD_DEFS).map((f) => ({ ...f, tab: "head" as const })),
];

/**
 * Case-insensitive match against label + hint + keywords. Every whitespace-
 * separated token in the query must appear somewhere in the field's text, so
 * multi-word queries ("wandb entity", "learning rate") match even when the
 * words are not contiguous in the label/keyword list.
 */
export function fieldMatchesQuery(f: SearchField, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const haystack = `${f.label} ${f.hint ?? ""} ${f.keywords ?? ""}`.toLowerCase();
  return tokens.every((t) => haystack.includes(t));
}

// ── Shared components ──────────────────────────────────────────────

function HintBubble({ text }: { text: string }) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  return (
    <span className="relative">
      <HelpCircle
        className="h-3.5 w-3.5 text-muted-foreground/50 hover:text-muted-foreground cursor-help"
        onMouseEnter={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setPos({ x: rect.left + rect.width / 2, y: rect.top });
        }}
        onMouseLeave={() => setPos(null)}
      />
      {pos && createPortal(
        <span
          className="fixed z-[9999] px-3 py-2 text-xs bg-popover border rounded-md shadow-lg w-64 text-foreground leading-relaxed"
          style={{ left: pos.x, top: pos.y - 8, transform: "translate(-50%, -100%)" }}
        >
          {text}
        </span>,
        document.body,
      )}
    </span>
  );
}

/** Wraps a field with an id in a CondensedSlot, unless it's inside one already. */
function Slotted({ id, children }: { id?: string; children: React.ReactNode }) {
  const inSlot = useInCondensedSlot();
  return id && !inSlot ? <CondensedSlot id={id}>{children}</CondensedSlot> : <>{children}</>;
}

function Field(props: { label: string; id?: string; hint?: string; children: React.ReactNode }) {
  return <Slotted id={props.id}><FieldRow {...props} /></Slotted>;
}

function FieldRow({ label, id, hint, children }: { label: string; id?: string; hint?: string; children: React.ReactNode }) {
  return (
    <div id={id} data-search-field={id ? "" : undefined} className="flex items-center gap-6 py-2.5 scroll-mt-4">
      <span className="text-sm text-muted-foreground shrink-0 flex items-center gap-1.5">
        {label}
        {hint && <HintBubble text={hint} />}
      </span>
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  );
}

type ToggleProps = { label: string; id?: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean };

function Toggle(props: ToggleProps) {
  return <Slotted id={props.id}><ToggleRow {...props} /></Slotted>;
}

function ToggleRow({ label, id, hint, checked, onChange, disabled = false }: ToggleProps) {
  return (
    <div id={id} data-search-field={id ? "" : undefined} className={`flex items-center gap-6 py-2.5 scroll-mt-4 ${disabled ? "opacity-50" : ""}`}>
      <span className="text-sm text-muted-foreground shrink-0 flex items-center gap-1.5">
        {label}
        {hint && <HintBubble text={hint} />}
      </span>
      <button
        disabled={disabled}
        className={`w-10 h-6 rounded-full relative transition-colors ${checked ? "bg-primary" : "bg-zinc-700"} ${disabled ? "cursor-not-allowed" : ""}`}
        onClick={() => onChange(!checked)}
      >
        <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white transition-transform ${checked ? "translate-x-4" : ""}`} />
      </button>
    </div>
  );
}

// ── Pretrained (HuggingFace / timm) backbones, sleap-nn >= 0.4 ─────────

/** Output strides of the map heads a config of `headType` has (confmaps, PAFs, class maps). */
function mapHeadStrides(headType: string, hp: ConfigHyperparams): number[] {
  if (headType === "bottomup") return [hp.outputStride, hp.pafsOutputStride];
  if (headType === "multi_class_bottomup") return [hp.outputStride, hp.classMapsOutputStride];
  return [hp.outputStride];
}

/** Every map head at output stride 4 (what the direct ViT decoders decode to). */
function allHeadsAtStride4(headType: string): Partial<ConfigHyperparams> {
  if (headType === "bottomup") return { outputStride: 4, pafsOutputStride: 4 };
  if (headType === "multi_class_bottomup") return { outputStride: 4, classMapsOutputStride: 4 };
  return { outputStride: 4 };
}

function PretrainedBackboneFields({ hp, headType, onUpdate }: { hp: ConfigHyperparams; headType: string; onUpdate: (u: Partial<ConfigHyperparams>) => void }) {
  const vit = hp.vit ?? DEFAULT_VIT_SETTINGS;
  const setVit = (u: Partial<VitSettings>, extra: Partial<ConfigHyperparams> = {}) => onUpdate({ vit: { ...vit, ...u }, ...extra });
  const known = PRETRAINED_MODELS.find((m) => m.id === vit.modelName);
  const [customOpen, setCustomOpen] = useState(!known);
  const plain = isPlainVit(vit.modelName);
  const problems = vitSettingsProblems(vit, mapHeadStrides(headType, hp));
  const D = HEAD_FIELD_DEFS;
  return (
    <>
      <CondensedSlot id={D.vitModel.id}>
        <FieldRow {...D.vitModel}>
          <Select
            value={customOpen ? CUSTOM_MODEL : vit.modelName}
            onValueChange={(v) => {
              if (v === CUSTOM_MODEL) {
                setCustomOpen(true);
                return;
              }
              setCustomOpen(false);
              setVit({ modelName: v });
            }}
          >
            <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectLabel className="text-[10px] uppercase tracking-wide text-muted-foreground">Plain ViTs</SelectLabel>
                {PRETRAINED_MODELS.filter((m) => m.plain).map((m) => (
                  <SelectItem key={m.id} value={m.id}>{m.label}</SelectItem>
                ))}
              </SelectGroup>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel className="text-[10px] uppercase tracking-wide text-muted-foreground">Hierarchical (CNN / Swin)</SelectLabel>
                {PRETRAINED_MODELS.filter((m) => !m.plain).map((m) => (
                  <SelectItem key={m.id} value={m.id}>{m.label}</SelectItem>
                ))}
              </SelectGroup>
              <SelectSeparator />
              <SelectItem value={CUSTOM_MODEL}>Other HuggingFace model…</SelectItem>
            </SelectContent>
          </Select>
        </FieldRow>
        {customOpen && (
          <PretrainedModelIdInput value={vit.modelName} onCommit={(modelName) => setVit({ modelName })} />
        )}
        <p className="text-[10px] text-muted-foreground pl-1">
          <span className="font-mono select-text">{vit.modelName}</span>
          {" · "}
          {plain ? "plain ViT: tapped layers → pyramid neck → decoder" : "hierarchical encoder → decoder"}
          {known ? ` · ${known.license}` : ""}
        </p>
      </CondensedSlot>
      <Toggle {...D.vitWeights} checked={vit.weights} onChange={(weights) => setVit({ weights })} />
      <Toggle {...D.vitFreeze} checked={vit.freeze} onChange={(freeze) => setVit({ freeze })} />
      {plain && (
        <>
          <Field {...D.vitDecoder}>
            <Select
              value={vit.decoder}
              onValueChange={(decoder) => {
                // The direct decoders emit one map, at output stride 4 (ViTPose's; pixel-shuffle requires it).
                const extra = decoder !== "unet" ? allHeadsAtStride4(headType) : {};
                setVit(isPixelShuffleDecoder(decoder) && vit.tokenStride === 8 ? { decoder, tokenStride: null } : { decoder }, extra);
              }}
            >
              <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                {VIT_DECODERS.map((d) => <SelectItem key={d} value={d}>{VIT_DECODER_LABELS[d]}</SelectItem>)}
                {!(VIT_DECODERS as readonly string[]).includes(vit.decoder) && (
                  <SelectItem value={vit.decoder}>{vit.decoder} (from config)</SelectItem>
                )}
              </SelectContent>
            </Select>
          </Field>
          <Field {...D.vitTokenStride}>
            <Select
              value={vit.tokenStride === null ? "auto" : String(vit.tokenStride)}
              onValueChange={(v) => setVit({ tokenStride: v === "auto" ? null : Number(v) })}
            >
              <SelectTrigger className="h-8 text-sm w-28"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">Auto (16)</SelectItem>
                <SelectItem value="16">16</SelectItem>
                <SelectItem value="8" disabled={isPixelShuffleDecoder(vit.decoder)}>8 (~4x cost)</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {vit.decoder === "unet" && (
            <>
              <Field {...D.vitNeck}>
                <Select value={vit.neck} onValueChange={(v) => setVit({ neck: v as VitSettings["neck"] })}>
                  <SelectTrigger className="h-8 text-sm w-28"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="dpt">DPT</SelectItem>
                    <SelectItem value="sfp">SFP</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Toggle {...D.vitDetailStem} checked={vit.detailStem} onChange={(detailStem) => setVit({ detailStem })} />
            </>
          )}
          {(vit.decoder === "classic" || isPixelShuffleDecoder(vit.decoder)) && (
            <Field {...D.vitDecoderChannels}>
              <NumberInput min={1} integer value={vit.decoderChannels} onCommit={(n) => setVit({ decoderChannels: n })} className="h-8 text-sm w-20" />
            </Field>
          )}
          {vit.decoder === "pixshuf_s4_s8" && (
            <Field {...D.vitDetailSkipChannels}>
              <NumberInput min={16} integer value={vit.detailSkipChannels} onCommit={(n) => setVit({ detailSkipChannels: n })} className="h-8 text-sm w-20" />
            </Field>
          )}
        </>
      )}
      <Field {...D.vitDropPath}>
        <NumberInput min={0} max={1} step={0.05} nullable value={vit.dropPathRate} onCommit={(n) => setVit({ dropPathRate: n })} placeholder="Auto" className="h-8 text-sm w-20" />
      </Field>
      <Toggle {...D.vitGradCkpt} checked={vit.gradientCheckpointing} onChange={(gradientCheckpointing) => setVit({ gradientCheckpointing })} />
      <Field {...D.encoderLrScale}>
        <NumberInput min={0} step={0.05} nullable value={vit.encoderLrScale} onCommit={(n) => setVit({ encoderLrScale: n })} placeholder="1" className="h-8 text-sm w-20" />
      </Field>
      {plain && (
        <Field {...D.layerDecay}>
          <NumberInput min={0} max={1} step={0.05} nullable value={vit.layerDecay} onCommit={(n) => setVit({ layerDecay: n })} placeholder="Off" className="h-8 text-sm w-20" />
        </Field>
      )}
      {problems.length > 0 && (
        <CondensedSlot id="vit-problems">
          {problems.map((p) => (
            <p key={p} className="text-[11px] text-amber-500 pl-1 flex items-center gap-1">
              <AlertTriangle className="h-3 w-3 shrink-0" /> {p}
            </p>
          ))}
        </CondensedSlot>
      )}
    </>
  );
}

function QatFields({ hp, onUpdate }: { hp: ConfigHyperparams; onUpdate: (u: Partial<ConfigHyperparams>) => void }) {
  const qat = hp.qat ?? DEFAULT_QAT_SETTINGS;
  const vit = hp.vit ?? DEFAULT_VIT_SETTINGS;
  const setQat = (u: Partial<QatSettings>) => onUpdate({ qat: { ...qat, ...u } });
  const [targetsText, setTargetsText] = useState((qat.targets ?? []).join(", "));
  useEffect(() => setTargetsText((qat.targets ?? []).join(", ")), [qat.targets]);
  const problems = qatProblems(qat, {
    plainVit: hp.backbone === "dinov2_windowed" || isPlainVit(vit.modelName),
    gradientCheckpointing: hp.backbone === "pretrained" && vit.gradientCheckpointing,
  });
  const D = HEAD_FIELD_DEFS;
  return (
    <>
      <Toggle {...D.qatEnable} checked={qat.enabled} onChange={(enabled) => setQat({ enabled })} />
      {qat.enabled && (
        <>
          <Field {...D.qatTargets}>
            <Input
              aria-label="QAT layer globs"
              value={targetsText}
              onChange={(e) => setTargetsText(e.target.value)}
              onBlur={() => {
                const targets = targetsText.split(/[\s,]+/).filter(Boolean);
                setQat({ targets: targets.length > 0 ? targets : null });
              }}
              placeholder="ViT encoder's linear layers"
              className="h-8 text-xs font-mono"
            />
          </Field>
          <Field {...D.qatAmaxDecay}>
            <NumberInput min={0} max={0.9999} step={0.01} value={qat.amaxEmaDecay} onCommit={(n) => setQat({ amaxEmaDecay: n })} className="h-8 text-sm w-20" />
          </Field>
          {problems.length > 0 && (
            <CondensedSlot id="qat-problems">
              {problems.map((p) => (
                <p key={p} className="text-[11px] text-amber-500 pl-1 flex items-center gap-1">
                  <AlertTriangle className="h-3 w-3 shrink-0" /> {p}
                </p>
              ))}
            </CondensedSlot>
          )}
        </>
      )}
    </>
  );
}

function WindowedBackboneFields({ hp, onUpdate }: { hp: ConfigHyperparams; onUpdate: (u: Partial<ConfigHyperparams>) => void }) {
  const vit = hp.vit ?? DEFAULT_VIT_SETTINGS;
  const setVit = (u: Partial<VitSettings>) => onUpdate({ vit: { ...vit, ...u } });
  const D = HEAD_FIELD_DEFS;
  return (
    <>
      <Field {...D.windowedSize}>
        <Select value={vit.windowedSize} onValueChange={(v) => setVit({ windowedSize: v as WindowedSize })}>
          <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
          <SelectContent>
            {(Object.keys(WINDOWED_SIZES) as WindowedSize[]).map((s) => (
              <SelectItem key={s} value={s}>{WINDOWED_SIZES[s].label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field {...D.numWindows}>
        <NumberInput min={1} max={8} integer value={vit.numWindows} onCommit={(n) => setVit({ numWindows: n })} className="h-8 text-sm w-20" />
      </Field>
      <Field {...D.encoderLrScale}>
        <NumberInput min={0} step={0.05} nullable value={vit.encoderLrScale} onCommit={(n) => setVit({ encoderLrScale: n })} placeholder="1" className="h-8 text-sm w-20" />
      </Field>
    </>
  );
}

const STRIDE_OPTIONS = [1, 2, 4, 8, 16, 32, 64];

function StrideSelect({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <Select value={String(value)} onValueChange={(v) => onChange(Number(v))}>
      <SelectTrigger className="h-8 text-sm w-20"><SelectValue /></SelectTrigger>
      <SelectContent>
        {STRIDE_OPTIONS.map((v) => <SelectItem key={v} value={String(v)}>{v}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

// Shared with Preferences ▸ Compute (lib/computeDefaults.ts).
export { parseDeviceIndices };

function DeviceIndicesInput({ value, onCommit }: { value: number[] | null; onCommit: (v: number[] | null) => void }) {
  const shown = value?.join(", ") ?? "";
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const parsed = parseDeviceIndices(text);
    if (parsed === undefined) setText(shown);
    else onCommit(parsed);
  };
  return (
    <input
      type="text"
      value={text}
      placeholder="All"
      aria-label="GPU indices"
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") commit(); }}
      className="h-8 w-24 rounded-md border border-input bg-transparent px-2 text-sm"
    />
  );
}

/**
 * The top-down anchor-part picker, shown once above the centroid /
 * centered-instance tab split (it's one concept — where to crop around each
 * animal — not a per-head setting). Writes into the `centered_instance`
 * slot's hyperparams, which is what actually gets serialized to
 * `centered_instance.confmaps.anchor_part`.
 */
// Note: unlike the sidebar's AnchorPartField, this does NOT offer "pick from
// canvas" — the video canvas is behind this modal dialog, so an interactive
// canvas pick can't actually work here. Use the sidebar field for that.
function PipelineAnchorPartField({
  hp,
  onUpdate,
  skeletonNodes,
  nodeVisibility,
  lockedReason = null,
}: {
  hp: ConfigHyperparams;
  onUpdate: (updates: Partial<ConfigHyperparams>) => void;
  skeletonNodes: string[];
  nodeVisibility: Map<string, NodeVisibility>;
  /** A reused stage's model fixes the anchor part (lib/reuseTrainedModel.ts): locked, with this note. */
  lockedReason?: string | null;
}) {
  return (
    <div id={PIPELINE_FIELD_DEFS.anchorPart.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
      <span className="text-sm text-muted-foreground flex items-center gap-1.5">
        {PIPELINE_FIELD_DEFS.anchorPart.label}
        <HintBubble text="The body part used to center the crop around each animal. Choose one that is consistently visible and near the center of the animal." />
      </span>
      <Select value={hp.anchorPart ?? "__auto__"} onValueChange={(v) => onUpdate({ anchorPart: v === "__auto__" ? null : v })} disabled={!!lockedReason}>
        <SelectTrigger className="h-8 text-sm w-40" aria-label={PIPELINE_FIELD_DEFS.anchorPart.label}><SelectValue placeholder="Auto" /></SelectTrigger>
        <SelectContent>
          <SelectItem value="__auto__">Auto (bbox center)</SelectItem>
          {skeletonNodes.map((n) => {
            const vis = nodeVisibility.get(n);
            return (
              <SelectItem key={n} value={n}>
                <span className="flex items-center gap-1.5">
                  {n}
                  {vis && vis.total > 0 && (
                    <span className={`text-xs ${VISIBILITY_COLOR[visibilityTier(vis.pct)]}`}>
                      {vis.pct}%
                    </span>
                  )}
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      {lockedReason && <span className="text-xs text-muted-foreground" data-testid="anchor-part-locked">{lockedReason}</span>}
    </div>
  );
}

function SectionHeading({ id, label }: { id: string; label: string }) {
  return (
    <h3 id={id} data-search-field="" className="text-base font-medium pt-6 pb-3 first:pt-0 scroll-mt-4">
      {label}
    </h3>
  );
}

// ── Per-head tab content ───────────────────────────────────────────

function HeadTabContent({
  slot,
  modelType,
  configFile,
  hp,
  onUpdate,
  scrollRefCallback,
  labelsOverride,
  remoteFrame,
  configActions,
  mode = "project",
  skeletonNodes = [],
  pairHasDetrDetector = false,
}: {
  pairHasDetrDetector?: boolean;
  slot: string;
  modelType: ModelType;
  configFile: ConfigFile | undefined;
  hp: ConfigHyperparams;
  onUpdate: (updates: Partial<ConfigHyperparams>) => void;
  scrollRefCallback: (el: HTMLDivElement | null) => void;
  labelsOverride?: Labels;
  remoteFrame?: (videoIndex: number, frameIdx: number) => Promise<PreviewFrame>;
  configActions?: Pick<TrainingConfigActions, "addConfigFile" | "updateConfigCheckpointPath">;
  mode?: "project" | "worker-file";
  skeletonNodes?: string[];
}) {
  const headType = slotToHeadType(modelType, slot);
  const baselineProfiles = getBaselineProfilesForHead(headType);
  const sleapNnExtras = useEnvironmentStore((s) => s.extras);
  const backbonesMissing = sleapNnExtras !== null && !sleapNnExtras.backbones;
  // Detectors and centroid models see the whole frame: no crop.
  const showCropSize = slot !== "centroid" && slot !== "bbox";
  const showNegativeFrames = usesNegativeFrames(headType);
  const setSizeDistributionDialogOpen = useAppStore((s) => s.setSizeDistributionDialogOpen);
  const storeLabels = useAppStore((s) => s.labels);
  const labels = labelsOverride ?? storeLabels;
  const sizeStats = useMemo(() => computeInstanceSizeStats(labels), [labels]);
  const isPretrainedBackbone = !!hp.backbone && hp.backbone !== "unet";
  const isDetrHead = headType === "bbox" && !!configFile && isDetrConfig(configFile);
  // A box detector's own settings, in this model's sections (#659); the box
  // source / padding shared by a box pair stay under Pipeline Type.
  const detectorConfig = headType === "bbox" && configFile ? { ...configFile, hyperparams: hp } : null;
  const showPrompts = headType === "centered_instance" || headType === "centered_instance_bbox";
  // The skeleton's left/right pairs, to seed the chirality head's pairs (the
  // skeleton whose nodes are the ones this model trains on).
  const skeletonSymmetries = useMemo<[string, string][]>(() => {
    if (!showPrompts) return [];
    const skeletons = labels?.skeletons ?? [];
    const sk = skeletons.find((k) => k.nodes.length === skeletonNodes.length && k.nodes.every((n, i) => n.name === skeletonNodes[i])) ?? skeletons[0];
    return (sk?.symmetries ?? [])
      .map((sym) => [...sym.nodes].map((n) => n.name))
      .filter((p): p is [string, string] => p.length === 2);
  }, [showPrompts, labels, skeletonNodes]);
  const recommendedMaxStride = isPretrainedBackbone
    ? 32
    : sizeStats
      ? recommendMaxStride(sizeStats.avgAnimalSize, sizeStats.maxBboxDim, hp.scale, hp.backbone)
      : 16;
  const effectiveMaxStride = hp.maxStride ?? recommendedMaxStride;
  const backboneRecommendation = sizeStats
    ? recommendBackboneProfile(sizeStats.maxBboxDim, sizeStats.maxFrameDim)
    : null;
  // recommendCentroidScale handles a null avgBboxDim itself (e.g. a
  // single-keypoint skeleton has no bounding box to measure) by defaulting
  // to the standard 0.5 — always call it, so the reasoning hint below still
  // explains why, instead of silently showing nothing.
  const centroidScaleRecommendation = recommendCentroidScale(
    sizeStats?.avgBboxDim ?? null,
    sizeStats?.maxFrameDim ?? 0,
  );
  const effectiveInputChannels = resolveInputChannels(hp.colorMode, detectVideoChannels(labels));
  // The real Auto crop size (padding-aware), so unchecking "Auto" seeds the
  // value the user was just looking at instead of an arbitrary fallback.
  const effectiveCropSize = useMemo(
    () => resolveEffectiveCropSize(labels, hp).cropSize,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, hp.cropSize, hp.maxStride, hp.scale, hp.rotationPreset, hp.rotationCustomAngle, hp.scaleEnabled, hp.scaleMax],
  );
  const cropWarnings = useMemo(
    () => cropSizeWarnings(headType, hp, labels),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [headType, labels, hp.cropSize, hp.maxStride, hp.scale, hp.rotationPreset, hp.rotationCustomAngle, hp.scaleEnabled, hp.scaleMax, hp.backbone],
  );
  const noNegativeFramesWarning = useMemo(
    () => (showNegativeFrames ? negativeFramesWarning(hp.useNegativeFrames, labels) : null),
    [showNegativeFrames, hp.useNegativeFrames, labels],
  );
  const trainingMode = hp.trainingMode ?? "reuse_config";
  const [view] = useFullConfigView();
  // "Use a trained model": this stage isn't trained, so none of its training
  // settings apply (PyQt disables every form in that mode).
  const reused = !!configFile?.reuse;
  // Lists/browses local model folders, so desktop project mode only.
  const canReuse = isTauri && mode !== "worker-file";
  const modelLocked = trainingMode === "resume" || trainingMode === "finetune" || reused;
  const allLocked = trainingMode === "resume" || reused;
  const {
    parseYamlConfig,
    addConfigFile: storeAddConfigFile,
    updateConfigCheckpointPath: storeUpdateConfigCheckpointPath,
  } = useTrainingStore();
  const addConfigFile = configActions?.addConfigFile ?? storeAddConfigFile;
  const updateConfigCheckpointPath =
    configActions?.updateConfigCheckpointPath ?? storeUpdateConfigCheckpointPath;

  const handleBrowseCheckpoint = async () => {
    try {
      const { open: tauriOpen } = await import("@/lib/nativeDialog");
      const selected = await tauriOpen({
        title: "Select Checkpoint File",
        filters: [
          trainingMode === "finetune"
            ? { name: "Checkpoint", extensions: ["ckpt", "h5"] }
            : { name: "Checkpoint", extensions: ["ckpt"] },
        ],
      });
      if (!selected) return;
      const checkpointPath = selected as string;

      // Warn (but don't block, mirroring handleConfigBrowse's modelType check
      // below) if the checkpoint's own head type — read from its sibling
      // training_config.yaml, sleap-nn's standard run layout — doesn't match
      // this slot's head. A backbone/head-shape mismatch would otherwise only
      // surface as an opaque state_dict error once training starts.
      try {
        const [{ dirname, join }, { readTextFile, exists }, { parseTrainingConfig }] = await Promise.all([
          import("@tauri-apps/api/path"),
          import("@tauri-apps/plugin-fs"),
          import("@/lib/metrics/loadModelMetrics"),
        ]);
        const runDir = await dirname(checkpointPath);
        const cfgPath = await join(runDir, "training_config.yaml");
        if (await exists(cfgPath)) {
          const info = parseTrainingConfig(await readTextFile(cfgPath));
          if (info.headKey && !headTypeMatches(headType, { headKey: info.headKey })) {
            toast.warning("Possible checkpoint head mismatch", {
              description: `The checkpoint you selected was trained for "${info.headKey}" and may not be compatible with this ${headType} head.`,
            });
          }
        }
      } catch {
        // Sibling config unreadable/missing — nothing to validate against.
      }

      updateConfigCheckpointPath(slot, checkpointPath);
    } catch {
      // User cancelled or not in Tauri
    }
  };

  const handleConfigBrowse = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = TRAINING_CONFIG_ACCEPT;
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) {
        const reader = new FileReader();
        reader.onload = () => {
          const text = reader.result as string;
          const parsed = parseYamlConfig(text, file.name, slot);
          if (parsed) {
            if (parsed.modelType !== "unknown" && !headTypeMatches(headType, { headKey: parsed.modelType })) {
              toast.error("Wrong model type", {
                description: `The file you selected was a training config for ${parsed.modelType} and cannot be used for ${headType}.`,
              });
            }
            addConfigFile(parsed);
          } else {
            toast.error("The file you selected was not a valid training config.");
          }
        };
        reader.readAsText(file);
      }
    };
    input.click();
  };

  return (
    <div ref={scrollRefCallback} className={`h-full overflow-y-auto bg-muted/20 ${view === "condensed" ? "px-5 py-4" : "px-8 py-6"}`}>
      <CondensedView active={view === "condensed"} layout={TRAINING_HEAD_LAYOUT} testId={`training-head-condensed-${slot}`}>
      {/* ── Config file selector (dropdown like PyQt) ── */}
      <CondensedSlot id="head-config-file">
        <div className="mb-5 pb-4 border-b">
          <Select
            value={configFile ? configFile.filename : ""}
            onValueChange={(v) => {
              if (v === "__browse__") {
                handleConfigBrowse();
              } else {
                const baseline = baselineProfiles.find((p) => p.filename === v);
                if (baseline) {
                  const parsed = parseYamlConfig(baseline.content, baseline.filename, slot);
                  if (parsed) addConfigFile(parsed);
                }
              }
            }}
          >
            <SelectTrigger className="h-10 text-sm font-mono bg-background">
              <SelectValue placeholder="Select training config file..." />
            </SelectTrigger>
            <SelectContent>
              {baselineProfiles.map((p) => {
                const needsBackbones = Boolean(p.requiresBackbones) && backbonesMissing;
                return (
                  <SelectItem
                    key={p.filename}
                    value={p.filename}
                    disabled={needsBackbones && configFile?.filename !== p.filename}
                  >
                    {p.label}
                    {needsBackbones ? " (install Pretrained backbones extra)" : ""}
                  </SelectItem>
                );
              })}
              {configFile && !baselineProfiles.some((p) => p.filename === configFile.filename) && (
                <SelectItem value={configFile.filename}>
                  {(() => {
                    const runNameMatch = configFile.content.match(/run_name:\s*(.+)/);
                    const runName = runNameMatch?.[1]?.trim();
                    return runName && runName !== "null"
                      ? `[Trained] ${runName} (${configFile.filename})`
                      : `[${configFile.modelType}] (${configFile.filename})`;
                  })()}
                </SelectItem>
              )}
              {mode !== "worker-file" && (
                <SelectItem value="__browse__" className="text-primary font-medium">
                  Browse for config file...
                </SelectItem>
              )}
            </SelectContent>
          </Select>
          {(() => {
            if (!backboneRecommendation || !configFile || baselineProfiles.length <= 1) return null;
            const isLarge = configFile.filename.includes("large_rf");
            const isMedium = configFile.filename.includes("medium_rf");
            if (!isLarge && !isMedium) return null; // not an RF-tiered profile (e.g. multi-class)
            if ((backboneRecommendation.tier === "large") === isLarge) return null;
            return (
              <p className="text-[10px] text-muted-foreground mt-1.5">
                <Lightbulb className="mr-1 inline h-3 w-3 align-[-2px]" />Recommended: {backboneRecommendation.tier === "large" ? "Large RF" : "Medium RF"} — {backboneRecommendation.reason}
              </p>
            );
          })()}
        </div>
      </CondensedSlot>

      {/* ── Use a trained model (PyQt's per-tab "Reuse model") ── */}
      {configFile && canReuse && (
        <CondensedSlot id="head-reuse">
          <ReuseTrainedModelSection
            slot={slot}
            modelType={modelType}
            configFile={configFile}
            skeletonNodes={skeletonNodes}
          />
        </CondensedSlot>
      )}

      {/* ── Training mode ── */}
      {configFile && !reused && (
        <CondensedSlot id="head-training-mode">
          <div className="mb-5 pb-4 border-b">
            <div className="flex items-center gap-5">
              {([
                { value: "reuse_config" as const, label: "Train from scratch" },
                { value: "finetune" as const, label: "Fine-tune (start from prior weights)" },
                { value: "resume" as const, label: "Resume training (continue from checkpoint)" },
              ]).map((opt) => (
                <label key={opt.value} className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name={`training-mode-${slot}`}
                    checked={trainingMode === opt.value}
                    onChange={() => onUpdate({ trainingMode: opt.value })}
                    className="accent-primary"
                  />
                  <span className="text-sm">{opt.label}</span>
                </label>
              ))}
            </div>

            {(trainingMode === "finetune" || trainingMode === "resume") && (
              <div className="mt-3 space-y-1">
                <div className="flex items-center gap-2">
                  <Input
                    value={configFile.checkpointPath ?? ""}
                    onChange={(e) => updateConfigCheckpointPath(slot, e.target.value || null)}
                    placeholder={trainingMode === "finetune" ? "Path to .ckpt or .h5 file" : "Path to .ckpt file"}
                    className="h-9 text-sm font-mono flex-1"
                  />
                  {isTauri && mode !== "worker-file" && (
                    <button
                      type="button"
                      onClick={handleBrowseCheckpoint}
                      className="h-9 px-3 text-sm rounded-md border hover:bg-muted shrink-0"
                    >
                      Browse...
                    </button>
                  )}
                </div>
                {trainingMode === "resume" &&
                  configFile.checkpointPath &&
                  !configFile.checkpointPath.toLowerCase().endsWith(".ckpt") && (
                    <p className="text-[10px] text-destructive">
                      Resume training requires a .ckpt file (.h5 is only supported for Fine-tune).
                    </p>
                  )}
              </div>
            )}
          </div>
        </CondensedSlot>
      )}

      {/* ── Model Stats Preview (thumbnail + RF + crop size + params) ── */}
      <CondensedSlot id="head-model-preview">
        <ModelStatsPreview hp={hp} maxStride={effectiveMaxStride} filters={hp.filters} filtersRate={hp.filtersRate} outputStride={hp.outputStride} stemStride={hp.stemStride} backbone={hp.backbone || "unet"} inputChannels={effectiveInputChannels} slot={slot} labels={labels} remoteFrame={remoteFrame} />
      </CondensedSlot>

      {/* ── 1. Data ── */}
      <CondensedScope className={allLocked ? "opacity-40 pointer-events-none" : ""}>
      <SectionHeading {...HEAD_FIELD_DEFS.secData} />
      <div className="space-y-2">
        <CondensedSlot id="field-validationfraction">
          <div className={hp.overfitMode ? "opacity-50" : ""}>
            <Field {...HEAD_FIELD_DEFS.validationFraction}>
              <NumberInput min={0} max={1} value={hp.validationFraction} onCommit={(n) => onUpdate({ validationFraction: n })} step={0.05} className="h-9 text-sm" disabled={hp.overfitMode} />
            </Field>
          </div>
        </CondensedSlot>
        <div className="flex items-center gap-6">
          <Toggle {...HEAD_FIELD_DEFS.overfitMode} checked={hp.overfitMode} onChange={(v) => onUpdate({ overfitMode: v })} />
        </div>
        {showNegativeFrames && (
          <>
            <CondensedSlot id="field-usenegativeframes">
              <Toggle {...HEAD_FIELD_DEFS.useNegativeFrames} checked={hp.useNegativeFrames} onChange={(v) => onUpdate({ useNegativeFrames: v })} />
              {noNegativeFramesWarning && (
                <div role="alert" className="rounded-md border border-orange-500/50 bg-orange-500/10 px-3 py-2 text-xs text-orange-700 dark:text-orange-300">
                  <AlertTriangle className="mr-1 inline h-3.5 w-3.5 align-[-3px]" />
                  {noNegativeFramesWarning}
                </div>
              )}
            </CondensedSlot>
            <CondensedSlot id="field-negativelossweight">
              <div className={hp.useNegativeFrames ? "" : "opacity-50"}>
                <Field {...HEAD_FIELD_DEFS.negativeLossWeight}>
                  <NumberInput min={0.01} max={100} value={hp.negativeLossWeight} onCommit={(n) => onUpdate({ negativeLossWeight: n })} step={0.1} className="h-9 text-sm" disabled={!hp.useNegativeFrames} />
                </Field>
              </div>
            </CondensedSlot>
          </>
        )}
        <CondensedSlot id="field-randomseed">
          <div className="flex items-center gap-4 flex-wrap">
            <div id={HEAD_FIELD_DEFS.randomSeed.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
              <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                {HEAD_FIELD_DEFS.randomSeed.label}
                <HintBubble text="Random seed for reproducible train/validation data splits. Leave empty (Auto) for random seed each run." />
              </span>
              <NumberInput min={0} integer nullable value={hp.randomSeed} onCommit={(n) => onUpdate({ randomSeed: n })} disabled={hp.randomSeed === null} placeholder="0" className="h-8 text-sm w-20" />
            </div>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={hp.randomSeed === null} onChange={(e) => onUpdate({ randomSeed: e.target.checked ? null : 0 })} className="accent-primary" />
              <span className="text-sm">Auto</span>
            </label>
          </div>
        </CondensedSlot>
        <CondensedSlot id="field-inputscaling">
          <Field {...HEAD_FIELD_DEFS.inputScaling} hint="Rescaling factor applied to input images before training. Values less than 1.0 downsample the image, which reduces memory usage and speeds up training at the cost of spatial resolution. Note that crop size and sigma values are relative to the scaled image.">
            <NumberInput min={0.01} value={hp.scale} onCommit={(n) => onUpdate({ scale: n })} step={0.125} className="h-9 text-sm" />
          </Field>
          {slot === "centroid" && centroidScaleRecommendation && (
            <p className="text-[10px] text-green-400 -mt-1 pl-1">
              <Lightbulb className="mr-1 inline h-3 w-3 align-[-2px]" />
              {hp.scale === centroidScaleRecommendation.scale
                ? `${centroidScaleRecommendation.scale}× recommended — ${centroidScaleRecommendation.reason}`
                : `Recommended: ${centroidScaleRecommendation.scale}× — ${centroidScaleRecommendation.reason}`}
            </p>
          )}
        </CondensedSlot>
        {showCropSize && (
          <>
            <CondensedSlot id="field-cropsize">
              <div className="flex items-center gap-4">
                <Field {...HEAD_FIELD_DEFS.cropSize} hint="Bounding box crop size around each instance in pixels. Set to 'Auto' to compute from the data (largest instance bounding box, padded for rotation/scale augmentation, aligned to max_stride).">
                  <NumberInput
                    integer
                    min={32}
                    max={1024}
                    value={hp.cropSize ?? effectiveCropSize ?? null}
                    // Not nullable: only the explicit "Auto" checkbox below sets
                    // cropSize:null, never a momentarily empty box mid-edit.
                    onCommit={(n) => onUpdate({ cropSize: n })}
                    disabled={hp.cropSize === null}
                    className="h-9 text-sm"
                  />
                </Field>
                <label className="flex items-center gap-1.5 cursor-pointer shrink-0">
                  <input type="checkbox" checked={hp.cropSize === null} onChange={(e) => onUpdate({ cropSize: e.target.checked ? null : (effectiveCropSize ?? 256) })} className="accent-primary" />
                  <span className="text-sm">Auto</span>
                </label>
                {isCropHead(headType) && labels && mode !== "worker-file" && (
                  <button
                    type="button"
                    onClick={() => setSizeDistributionDialogOpen(true)}
                    title="View the distribution of instance sizes and identify outliers"
                    className="h-9 px-3 text-sm rounded-md border hover:bg-muted shrink-0"
                  >
                    Analyze Sizes...
                  </button>
                )}
              </div>
              {cropWarnings.length > 0 && (
                <div role="alert" className="rounded-md border border-orange-500/50 bg-orange-500/10 px-3 py-2 text-xs text-orange-700 dark:text-orange-300 space-y-1">
                  {cropWarnings.map((w) => (
                    <p key={w}>
                      <AlertTriangle className="mr-1 inline h-3.5 w-3.5 align-[-3px]" />
                      {w}
                    </p>
                  ))}
                </div>
              )}
              {hp.cropSize === null && sizeStats && (
                <p className="text-[10px] text-muted-foreground pl-1">
                  <Lightbulb className="mr-1 inline h-3 w-3 align-[-2px]" />Auto: padded for ±{hp.rotationPreset === "custom" ? hp.rotationCustomAngle : hp.rotationPreset === "off" ? 0 : hp.rotationPreset}° rotation
                  {hp.scaleEnabled ? ` and ${hp.scaleMax}× scale` : ""} augmentation.
                </p>
              )}
            </CondensedSlot>
          </>
        )}
        {detectorConfig && (
          <CondensedSlot id="head-detector-data">
            <DetectorTrainingOptions detector={detectorConfig} onUpdate={onUpdate} size="md" part="data" />
            <BoxCategoryTrainingNotes detector={detectorConfig} onUpdate={onUpdate} size="md" />
          </CondensedSlot>
        )}
      </div>

      </CondensedScope>

      <Separator className="my-5" />

      {/* ── 2. Augmentation ── */}
      <CondensedScope className={allLocked ? "opacity-40 pointer-events-none" : ""}>
      <SectionHeading {...HEAD_FIELD_DEFS.secAugmentation} />
      <div className="space-y-2">
        {/* Rotation */}
        <CondensedSlot id="field-rotation">
          <div id={HEAD_FIELD_DEFS.rotation.id} data-search-field="" className="flex items-center gap-2 mb-2 scroll-mt-4">
            <span className="text-sm text-muted-foreground flex items-center gap-1.5">
              {HEAD_FIELD_DEFS.rotation.label}
              <HintBubble text="Rotation augmentation range. Off: disabled. ±15°: for side-view cameras where upside-down would be unnatural. ±180°: for top-view/overhead cameras where all orientations are valid." />
            </span>
            <Select value={hp.rotationPreset} onValueChange={(v) => onUpdate({ rotationPreset: v as "off" | "15" | "180" | "custom" })}>
              <SelectTrigger className="h-8 text-sm w-28"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="off">Off</SelectItem>
                <SelectItem value="15">&plusmn;15&deg;</SelectItem>
                <SelectItem value="180">&plusmn;180&deg;</SelectItem>
                <SelectItem value="custom">Custom</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {hp.rotationPreset === "custom" && (
            <div className="flex items-center gap-2 pl-6 mb-2">
              <span className="text-sm text-muted-foreground">Angle (&plusmn;&deg;)</span>
              <NumberInput min={1} max={180} value={hp.rotationCustomAngle} onCommit={(n) => onUpdate({ rotationCustomAngle: n })} step={1} className="h-8 text-sm w-20" />
            </div>
          )}

        </CondensedSlot>
        {/* Scale */}
        <div className="space-y-2">
          <CondensedSlot id="field-scaleaug">
            <label id={HEAD_FIELD_DEFS.scaleAug.id} data-search-field="" className="flex items-center gap-1.5 cursor-pointer scroll-mt-4">
              <input type="checkbox" checked={hp.scaleEnabled} onChange={(e) => onUpdate({ scaleEnabled: e.target.checked })} className="accent-primary" />
              <span className="text-sm flex items-center gap-1">{HEAD_FIELD_DEFS.scaleAug.label} <HintBubble text="Enable random scaling augmentation. Scaling is applied independently with 100% probability when enabled." /></span>
            </label>
            {hp.scaleEnabled && (
              <div className="flex items-center gap-4 pl-6">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Scale Min</span>
                  <NumberInput min={0.01} value={hp.scaleMin} onCommit={(n) => onUpdate({ scaleMin: n })} step={0.05} className="h-8 text-sm w-20" />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Scale Max</span>
                  <NumberInput min={0.01} value={hp.scaleMax} onCommit={(n) => onUpdate({ scaleMax: n })} step={0.05} className="h-8 text-sm w-20" />
                </div>
              </div>
            )}
          </CondensedSlot>

          {/* Uniform Noise */}
          <CondensedSlot id="field-uniformnoise">
            <label id={HEAD_FIELD_DEFS.uniformNoise.id} data-search-field="" className="flex items-center gap-1.5 cursor-pointer scroll-mt-4">
              <input type="checkbox" checked={hp.uniformNoiseEnabled} onChange={(e) => onUpdate({ uniformNoiseEnabled: e.target.checked })} className="accent-primary" />
              <span className="text-sm flex items-center gap-1">{HEAD_FIELD_DEFS.uniformNoise.label} <HintBubble text="Add random noise, uniform between Min and Max, as a fraction of full brightness (0–1; 0.04 is about 10 gray levels)." /></span>
            </label>
            {hp.uniformNoiseEnabled && (
              <div className="flex items-center gap-4 pl-6">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Min Val</span>
                  <NumberInput min={0} max={1} value={hp.uniformNoiseMin} onCommit={(n) => onUpdate({ uniformNoiseMin: n })} step={0.01} className="h-8 text-sm w-20" />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Max Val</span>
                  <NumberInput min={0} max={1} value={hp.uniformNoiseMax} onCommit={(n) => onUpdate({ uniformNoiseMax: n })} step={0.01} className="h-8 text-sm w-20" />
                </div>
              </div>
            )}
          </CondensedSlot>

          {/* Gaussian Noise */}
          <CondensedSlot id="field-gaussiannoise">
            <label id={HEAD_FIELD_DEFS.gaussianNoise.id} data-search-field="" className="flex items-center gap-1.5 cursor-pointer scroll-mt-4">
              <input type="checkbox" checked={hp.gaussianNoiseEnabled} onChange={(e) => onUpdate({ gaussianNoiseEnabled: e.target.checked })} className="accent-primary" />
              <span className="text-sm flex items-center gap-1">{HEAD_FIELD_DEFS.gaussianNoise.label} <HintBubble text="Add normally distributed noise to each pixel independently. Mean and Std are fractions of full brightness (0–1; Std 0.02 is about 5 gray levels)." /></span>
            </label>
            {hp.gaussianNoiseEnabled && (
              <div className="flex items-center gap-4 pl-6">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Mean</span>
                  <NumberInput value={hp.gaussianNoiseMean} onCommit={(n) => onUpdate({ gaussianNoiseMean: n })} step={0.01} className="h-8 text-sm w-20" />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Std Dev</span>
                  <NumberInput min={0} value={hp.gaussianNoiseStd} onCommit={(n) => onUpdate({ gaussianNoiseStd: n })} step={0.01} className="h-8 text-sm w-20" />
                </div>
              </div>
            )}
          </CondensedSlot>

          {/* Contrast */}
          <CondensedSlot id="field-contrast">
            <label id={HEAD_FIELD_DEFS.contrast.id} data-search-field="" className="flex items-center gap-1.5 cursor-pointer scroll-mt-4">
              <input type="checkbox" checked={hp.contrastEnabled} onChange={(e) => onUpdate({ contrastEnabled: e.target.checked })} className="accent-primary" />
              <span className="text-sm flex items-center gap-1">{HEAD_FIELD_DEFS.contrast.label} <HintBubble text="Stretch or flatten contrast around mid-gray by a random factor between Min and Max (1 = unchanged)." /></span>
            </label>
            {hp.contrastEnabled && (
              <div className="flex items-center gap-4 pl-6">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Contrast Min</span>
                  <NumberInput min={0} value={hp.contrastMin} onCommit={(n) => onUpdate({ contrastMin: n })} step={0.05} className="h-8 text-sm w-20" />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Contrast Max</span>
                  <NumberInput min={0} value={hp.contrastMax} onCommit={(n) => onUpdate({ contrastMax: n })} step={0.05} className="h-8 text-sm w-20" />
                </div>
              </div>
            )}
          </CondensedSlot>

          {/* Brightness */}
          <CondensedSlot id="field-brightness">
            <label id={HEAD_FIELD_DEFS.brightness.id} data-search-field="" className="flex items-center gap-1.5 cursor-pointer scroll-mt-4">
              <input type="checkbox" checked={hp.brightnessEnabled} onChange={(e) => onUpdate({ brightnessEnabled: e.target.checked })} className="accent-primary" />
              <span className="text-sm flex items-center gap-1">{HEAD_FIELD_DEFS.brightness.label} <HintBubble text="Multiply every pixel by a random factor between Min and Max (1 = unchanged), to simulate illumination changes." /></span>
            </label>
            {hp.brightnessEnabled && (
              <div className="flex items-center gap-4 pl-6">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Brightness Min</span>
                  <NumberInput value={hp.brightnessMin} onCommit={(n) => onUpdate({ brightnessMin: n })} step={0.01} className="h-8 text-sm w-20" />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Brightness Max</span>
                  <NumberInput value={hp.brightnessMax} onCommit={(n) => onUpdate({ brightnessMax: n })} step={0.01} className="h-8 text-sm w-20" />
                </div>
              </div>
            )}
          </CondensedSlot>

          {/* Flip */}
          <CondensedSlot id="field-flip">
            <label id={HEAD_FIELD_DEFS.flip.id} data-search-field="" className="flex items-center gap-1.5 cursor-pointer scroll-mt-4">
              <input type="checkbox" checked={hp.flipEnabled} onChange={(e) => onUpdate({ flipEnabled: e.target.checked })} className="accent-primary" />
              <span className="text-sm flex items-center gap-1">{HEAD_FIELD_DEFS.flip.label} <HintBubble text="Mirror images left/right. Left and right nodes are swapped using the skeleton's symmetries, so set those up first (Skeleton panel). Without symmetries, only use this if your animal looks the same mirrored. Needs sleap-nn 0.3 or newer." /></span>
            </label>
            {hp.flipEnabled && (
              <div className="flex items-center gap-4 pl-6">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Probability</span>
                  <NumberInput min={0.01} max={1} value={hp.flipProbability} onCommit={(n) => onUpdate({ flipProbability: n })} step={0.05} className="h-8 text-sm w-20" />
                </div>
              </div>
            )}
          </CondensedSlot>
        </div>
        {detectorConfig && (
          <CondensedSlot id="head-detector-augmentation">
            <DetectorTrainingOptions detector={detectorConfig} onUpdate={onUpdate} size="md" part="augmentation" />
          </CondensedSlot>
        )}
      </div>
      </CondensedScope>

      <Separator className="my-5" />

      {/* ── 3. Optimization ── */}
      <CondensedScope className={allLocked ? "opacity-40 pointer-events-none" : ""}>
      <SectionHeading {...HEAD_FIELD_DEFS.secOptimization} />
      <div className="space-y-2">
        <Field {...HEAD_FIELD_DEFS.batchSize}>
          <NumberInput min={1} max={512} integer value={hp.batchSize} onCommit={(n) => onUpdate({ batchSize: n })} className="h-9 text-sm" />
        </Field>
        <Field {...HEAD_FIELD_DEFS.maxEpochs}>
          <NumberInput min={1} max={1000} integer value={hp.maxEpochs} onCommit={(n) => onUpdate({ maxEpochs: n })} className="h-9 text-sm" />
        </Field>
        <Field {...HEAD_FIELD_DEFS.trainStepsPerEpoch}>
          <div className="flex items-center gap-2">
            <NumberInput min={1} integer nullable value={hp.trainStepsPerEpoch} onCommit={(n) => onUpdate({ trainStepsPerEpoch: n })} disabled={hp.trainStepsPerEpoch === null} placeholder="Auto" className="h-9 text-sm w-24" />
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={hp.trainStepsPerEpoch === null} onChange={(e) => onUpdate({ trainStepsPerEpoch: e.target.checked ? null : hp.minTrainStepsPerEpoch })} className="accent-primary" />
              <span className="text-sm">Auto</span>
            </label>
          </div>
        </Field>
        <Field {...HEAD_FIELD_DEFS.minTrainStepsPerEpoch}>
          <NumberInput min={1} integer value={hp.minTrainStepsPerEpoch} onCommit={(n) => onUpdate({ minTrainStepsPerEpoch: n })} disabled={hp.trainStepsPerEpoch !== null} className="h-9 text-sm" />
        </Field>
        <Field {...HEAD_FIELD_DEFS.optimizer}>
          <Select value={hp.optimizerName} onValueChange={(v) => onUpdate({ optimizerName: v as ConfigHyperparams["optimizerName"] })}>
            <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="Adam">Adam</SelectItem>
              <SelectItem value="AdamW">AdamW</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field {...HEAD_FIELD_DEFS.learningRate}>
          <NumberInput min={0} value={hp.learningRate} onCommit={(n) => onUpdate({ learningRate: n })} step={0.0001} className="h-9 text-sm" />
        </Field>
        <Field {...HEAD_FIELD_DEFS.lrSchedulerType}>
          <Select value={hp.lrSchedulerType} onValueChange={(v) => onUpdate({ lrSchedulerType: v as ConfigHyperparams["lrSchedulerType"] })}>
            <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="reduce_lr_on_plateau">Reduce on Plateau</SelectItem>
              <SelectItem value="step_lr">Step</SelectItem>
              <SelectItem value="cosine_annealing_warmup">Cosine Annealing Warmup</SelectItem>
              <SelectItem value="linear_warmup_linear_decay">Linear Warmup + Decay</SelectItem>
              <SelectItem value="none">None</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        {hp.lrSchedulerType === "step_lr" && (
          <div className="flex items-center gap-4 flex-wrap">
            <CondensedSlot id="field-lrscheduler-stepsize">
              <div id={HEAD_FIELD_DEFS.lrStepSize.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrStepSize.label}</span>
                <NumberInput min={1} integer value={hp.stepLRStepSize} onCommit={(n) => onUpdate({ stepLRStepSize: n })} className="h-8 text-sm w-20" />
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-gamma">
              <div id={HEAD_FIELD_DEFS.lrGamma.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrGamma.label}</span>
                <NumberInput min={0} value={hp.stepLRGamma} onCommit={(n) => onUpdate({ stepLRGamma: n })} step={0.01} className="h-8 text-sm w-20" />
              </div>
            </CondensedSlot>
          </div>
        )}
        {hp.lrSchedulerType === "reduce_lr_on_plateau" && (
          <div className="flex items-center gap-4 flex-wrap">
            <CondensedSlot id="field-lrscheduler-threshold">
              <div id={HEAD_FIELD_DEFS.lrThreshold.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrThreshold.label}</span>
                <NumberInput min={0} value={hp.reduceLRThreshold} onCommit={(n) => onUpdate({ reduceLRThreshold: n })} className="h-8 text-sm w-20" />
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-thresholdmode">
              <div id={HEAD_FIELD_DEFS.lrThresholdMode.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrThresholdMode.label}</span>
                <Select value={hp.reduceLRThresholdMode} onValueChange={(v) => onUpdate({ reduceLRThresholdMode: v as "rel" | "abs" })}>
                  <SelectTrigger className="h-8 text-sm w-20"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="abs">abs</SelectItem>
                    <SelectItem value="rel">rel</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-cooldown">
              <div id={HEAD_FIELD_DEFS.lrCooldown.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrCooldown.label}</span>
                <NumberInput min={0} integer value={hp.reduceLRCooldown} onCommit={(n) => onUpdate({ reduceLRCooldown: n })} className="h-8 text-sm w-16" />
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-patience">
              <div id={HEAD_FIELD_DEFS.lrPatience.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrPatience.label}</span>
                <NumberInput min={0} integer value={hp.reduceLRPatience} onCommit={(n) => onUpdate({ reduceLRPatience: n })} className="h-8 text-sm w-16" />
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-factor">
              <div id={HEAD_FIELD_DEFS.lrFactor.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrFactor.label}</span>
                <NumberInput min={0} max={1} value={hp.reduceLRFactor} onCommit={(n) => onUpdate({ reduceLRFactor: n })} step={0.05} className="h-8 text-sm w-16" />
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-minlr">
              <div id={HEAD_FIELD_DEFS.lrMinLR.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrMinLR.label}</span>
                <NumberInput min={0} value={hp.reduceLRMinLR} onCommit={(n) => onUpdate({ reduceLRMinLR: n })} className="h-8 text-sm w-20" />
              </div>
            </CondensedSlot>
          </div>
        )}
        {hp.lrSchedulerType === "cosine_annealing_warmup" && (
          <div className="flex items-center gap-4 flex-wrap">
            <CondensedSlot id="field-lrscheduler-cosine-warmupepochs">
              <div id={HEAD_FIELD_DEFS.lrCosineWarmupEpochs.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrCosineWarmupEpochs.label}</span>
                <NumberInput min={0} integer value={hp.cosineWarmupEpochs} onCommit={(n) => onUpdate({ cosineWarmupEpochs: n })} className="h-8 text-sm w-16" />
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-cosine-warmupstartlr">
              <div id={HEAD_FIELD_DEFS.lrCosineWarmupStartLR.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrCosineWarmupStartLR.label}</span>
                <NumberInput min={0} value={hp.cosineWarmupStartLR} onCommit={(n) => onUpdate({ cosineWarmupStartLR: n })} step={0.0001} className="h-8 text-sm w-20" />
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-cosine-etamin">
              <div id={HEAD_FIELD_DEFS.lrCosineEtaMin.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrCosineEtaMin.label}</span>
                <NumberInput min={0} value={hp.cosineEtaMin} onCommit={(n) => onUpdate({ cosineEtaMin: n })} step={0.0001} className="h-8 text-sm w-20" />
              </div>
            </CondensedSlot>
          </div>
        )}
        {hp.lrSchedulerType === "linear_warmup_linear_decay" && (
          <div className="flex items-center gap-4 flex-wrap">
            <CondensedSlot id="field-lrscheduler-linear-warmupepochs">
              <div id={HEAD_FIELD_DEFS.lrLinearWarmupEpochs.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrLinearWarmupEpochs.label}</span>
                <NumberInput min={0} integer value={hp.linearWarmupEpochs} onCommit={(n) => onUpdate({ linearWarmupEpochs: n })} className="h-8 text-sm w-16" />
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-linear-warmupstartlr">
              <div id={HEAD_FIELD_DEFS.lrLinearWarmupStartLR.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrLinearWarmupStartLR.label}</span>
                <NumberInput min={0} value={hp.linearWarmupStartLR} onCommit={(n) => onUpdate({ linearWarmupStartLR: n })} step={0.0001} className="h-8 text-sm w-20" />
              </div>
            </CondensedSlot>
            <CondensedSlot id="field-lrscheduler-linear-endlr">
              <div id={HEAD_FIELD_DEFS.lrLinearEndLR.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                <span className="text-sm text-muted-foreground">{HEAD_FIELD_DEFS.lrLinearEndLR.label}</span>
                <NumberInput min={0} value={hp.linearEndLR} onCommit={(n) => onUpdate({ linearEndLR: n })} step={0.0001} className="h-8 text-sm w-20" />
              </div>
            </CondensedSlot>
          </div>
        )}
        <Toggle {...HEAD_FIELD_DEFS.stopOnPlateau} checked={hp.stopOnPlateau} onChange={(v) => onUpdate({ stopOnPlateau: v })} />
        <Field {...HEAD_FIELD_DEFS.plateauMinDelta}>
          <NumberInput min={0} value={hp.plateauMinDelta} onCommit={(n) => onUpdate({ plateauMinDelta: n })} disabled={!hp.stopOnPlateau} className="h-9 text-sm" />
        </Field>
        <Field {...HEAD_FIELD_DEFS.plateauPatience}>
          <NumberInput min={1} integer value={hp.earlyStoppingPatience} onCommit={(n) => onUpdate({ earlyStoppingPatience: n })} disabled={!hp.stopOnPlateau} className="h-9 text-sm" />
        </Field>
        <Toggle {...HEAD_FIELD_DEFS.onlineMining} checked={hp.onlineMining} onChange={(v) => onUpdate({ onlineMining: v })} />
        <CondensedScope className={`flex items-center gap-4 flex-wrap ${!hp.onlineMining ? "opacity-50" : ""}`} carry={!hp.onlineMining ? "opacity-50" : ""}>
          <CondensedSlot id="field-minhardkeypoints">
            <div id={HEAD_FIELD_DEFS.minHardKeypoints.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
              <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                {HEAD_FIELD_DEFS.minHardKeypoints.label}
                <HintBubble text="The minimum number of keypoints that will be considered as 'hard', even if they are not below the hard_to_easy_ratio." />
              </span>
              <NumberInput min={1} integer value={hp.minHardKeypoints} onCommit={(n) => onUpdate({ minHardKeypoints: n })} disabled={!hp.onlineMining} className="h-8 text-sm w-16" />
            </div>
          </CondensedSlot>
          <CondensedSlot id="field-maxhardkeypoints">
            <div id={HEAD_FIELD_DEFS.maxHardKeypoints.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
              <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                {HEAD_FIELD_DEFS.maxHardKeypoints.label}
                <HintBubble text="The maximum number of hard keypoints to apply scaling to. This can help when there are few very easy keypoints which may skew the ratio." />
              </span>
              <NumberInput min={1} integer nullable value={hp.maxHardKeypoints} onCommit={(n) => onUpdate({ maxHardKeypoints: n })} disabled={!hp.onlineMining} placeholder="None" className="h-8 text-sm w-16" />
            </div>
          </CondensedSlot>
          <CondensedSlot id="field-hardtoeasyratio">
            <div id={HEAD_FIELD_DEFS.hardToEasyRatio.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
              <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                {HEAD_FIELD_DEFS.hardToEasyRatio.label}
                <HintBubble text="The minimum ratio of an individual keypoint's loss to the lowest keypoint loss for it to be considered 'hard'. This helps switch focus across groups of keypoints during training." />
              </span>
              <NumberInput min={0} value={hp.hardToEasyRatio} onCommit={(n) => onUpdate({ hardToEasyRatio: n })} disabled={!hp.onlineMining} step={0.5} className="h-8 text-sm w-16" />
            </div>
          </CondensedSlot>
          <CondensedSlot id="field-lossscale">
            <div id={HEAD_FIELD_DEFS.lossScale.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
              <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                {HEAD_FIELD_DEFS.lossScale.label}
                <HintBubble text="Factor by which the hard keypoints' losses are scaled up in the total loss." />
              </span>
              <NumberInput min={0} value={hp.lossScale} onCommit={(n) => onUpdate({ lossScale: n })} disabled={!hp.onlineMining} step={0.5} className="h-8 text-sm w-16" />
            </div>
          </CondensedSlot>
        </CondensedScope>
        {detectorConfig && (
          <CondensedSlot id="head-detector-optimization">
            <DetectorTrainingOptions detector={detectorConfig} onUpdate={onUpdate} size="md" part="optimization" />
          </CondensedSlot>
        )}
      </div>
      </CondensedScope>

      <Separator className="my-5" />

      {/* ── 4. Model ── */}
      <CondensedScope className={modelLocked ? "opacity-40 pointer-events-none" : ""}>
      <SectionHeading {...HEAD_FIELD_DEFS.secModel} />
      <div className="space-y-2">
        <CondensedSlot id="field-backbone">
          <Field {...HEAD_FIELD_DEFS.backbone}>
            <Select
              value={hp.backbone || ""}
              onValueChange={(v) => {
                const backbone = v as Backbone;
                // ImageNet weights for ConvNeXt/SwinT expect 3-channel input —
                // nudge Convert Colors to RGB the moment one is picked with
                // pretrained weights on (still freely overridable afterward).
                const needsRgb =
                  ((backbone === "convnext" || backbone === "swint") && hp.pretrainedWeights) ||
                  backbone === "pretrained" ||
                  backbone === "dinov2_windowed";
                onUpdate(needsRgb ? { backbone, colorMode: "rgb" as ColorMode } : { backbone });
              }}
            >
              <SelectTrigger className="h-9 text-sm"><SelectValue placeholder="From config..." /></SelectTrigger>
              <SelectContent>
                {BACKBONE_OPTIONS.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                {(hp.backbone === "dinov2_windowed" || isDetrHead) && (
                  <SelectItem value="dinov2_windowed">DINOv2 Windowed (RF-DETR)</SelectItem>
                )}
              </SelectContent>
            </Select>
          </Field>
          {(hp.backbone === "pretrained" || hp.backbone === "dinov2_windowed") && (
            <p className={`text-[10px] pl-1 ${backbonesMissing ? "text-amber-500" : "text-muted-foreground"}`}>
              <Lightbulb className="mr-1 inline h-3 w-3 align-[-2px]" />
              Needs sleap-nn 0.4 with the <code className="font-mono">backbones</code> extra
              {backbonesMissing ? ", which isn't installed (Environment ▸ Pretrained backbones)" : ""}. Input is converted to RGB.
            </p>
          )}
        </CondensedSlot>
        {(hp.backbone === "convnext" || hp.backbone === "swint") && (
          <>
            <Field {...HEAD_FIELD_DEFS.backboneSize}>
              <Select
                value={resolveBackboneSize(hp.backbone, hp.backboneSize)}
                onValueChange={(v) => onUpdate({ backboneSize: v as BackboneSize })}
              >
                <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {BACKBONE_SIZES[hp.backbone].map((s) => (
                    <SelectItem key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <CondensedSlot id="field-pretrainedweights">
              <label id={HEAD_FIELD_DEFS.pretrainedWeights.id} data-search-field="" className="flex items-center gap-1.5 cursor-pointer scroll-mt-4">
                <input
                  type="checkbox"
                  checked={hp.pretrainedWeights}
                  onChange={(e) => {
                    const pretrainedWeights = e.target.checked;
                    onUpdate(pretrainedWeights ? { pretrainedWeights, colorMode: "rgb" as ColorMode } : { pretrainedWeights });
                  }}
                  className="accent-primary"
                />
                <span className="text-sm flex items-center gap-1">{HEAD_FIELD_DEFS.pretrainedWeights.label} <HintBubble text={HEAD_FIELD_DEFS.pretrainedWeights.hint ?? ""} /></span>
              </label>
              <p className="text-[10px] text-muted-foreground pl-1">
                <Lightbulb className="mr-1 inline h-3 w-3 align-[-2px]" />
                {hp.pretrainedWeights
                  ? `${hp.backbone === "convnext" ? "ConvNeXt" : "Swin Transformer"} ImageNet weights expect RGB — Convert Colors set to RGB. Max stride is fixed at 32.`
                  : `Training ${hp.backbone === "convnext" ? "ConvNeXt" : "Swin Transformer"} from scratch. Max stride is fixed at 32.`}
              </p>
            </CondensedSlot>
          </>
        )}
        {hp.backbone === "pretrained" && <PretrainedBackboneFields hp={hp} headType={headType} onUpdate={onUpdate} />}
        {hp.backbone === "dinov2_windowed" && <WindowedBackboneFields hp={hp} onUpdate={onUpdate} />}
        {(hp.backbone === "pretrained" || hp.backbone === "dinov2_windowed") && <QatFields hp={hp} onUpdate={onUpdate} />}
        {detectorConfig?.modelType === "bbox_detr" && (
          <CondensedSlot id="head-detr-model">
            <DetrTrainingFields detector={detectorConfig} onUpdate={onUpdate} size="md" showBackbone={false} />
          </CondensedSlot>
        )}
        <Separator className="my-3" />
        {!isPretrainedBackbone && (
        <>
        <div className="flex items-center gap-6 flex-wrap">
          <CondensedSlot id="field-stemstride">
            <div id={HEAD_FIELD_DEFS.stemStride.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
              <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                {HEAD_FIELD_DEFS.stemStride.label}
                <HintBubble text="If not None, controls how many stem blocks to use for initial downsampling. These are useful for learned downsampling that retains spatial information while reducing large input image sizes." />
              </span>
              <NumberInput min={1} integer nullable value={hp.stemStride} onCommit={(n) => onUpdate({ stemStride: n })} disabled={hp.stemStride === null} placeholder="0" className="h-8 text-sm w-16" />
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={hp.stemStride === null} onChange={(e) => onUpdate({ stemStride: e.target.checked ? null : 0 })} className="accent-primary" />
                <span className="text-sm">None</span>
              </label>
            </div>
          </CondensedSlot>
        </div>
        <div className="flex items-center gap-6 flex-wrap">
          <CondensedSlot id="field-maxstride">
            <div id={HEAD_FIELD_DEFS.maxStride.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
              <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                {HEAD_FIELD_DEFS.maxStride.label}
                <HintBubble text="Determines the number of downsampling blocks in the network, increasing receptive field size at the cost of network size. Auto picks a value from your labeled animals' sizes." />
              </span>
              <Select value={String(effectiveMaxStride)} onValueChange={(v) => onUpdate({ maxStride: Number(v) })} disabled={hp.maxStride === null}>
                <SelectTrigger className="h-8 text-sm w-20"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {[2, 4, 8, 16, 32, 64, 128].map((v) => <SelectItem key={v} value={String(v)}>{v}</SelectItem>)}
                </SelectContent>
              </Select>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={hp.maxStride === null}
                  onChange={(e) => onUpdate({ maxStride: e.target.checked ? null : effectiveMaxStride })}
                  className="accent-primary"
                />
                <span className="text-sm">Auto</span>
              </label>
            </div>
          </CondensedSlot>
          <CondensedSlot id="field-filters">
            <div id={HEAD_FIELD_DEFS.filters.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
              <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                {HEAD_FIELD_DEFS.filters.label}
                <HintBubble text="Base number of filters in the network." />
              </span>
              <NumberInput min={1} integer value={hp.filters} onCommit={(n) => onUpdate({ filters: n })} className="h-8 text-sm w-16" />
            </div>
          </CondensedSlot>
        </div>
        <CondensedSlot id="head-maxstride-note">
          {hp.maxStride === null && sizeStats && (
            <p className="text-[10px] text-muted-foreground pl-1">
              <Lightbulb className="mr-1 inline h-3 w-3 align-[-2px]" />Auto: {effectiveMaxStride} — based on avg. animal size ~{Math.round(sizeStats.avgAnimalSize)}px (scaled {hp.scale}×)
            </p>
          )}
        </CondensedSlot>
        </>
        )}
        <div className="flex items-center gap-6 flex-wrap">
          <CondensedSlot id="field-filtersrate">
            <div id={HEAD_FIELD_DEFS.filtersRate.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
              <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                {HEAD_FIELD_DEFS.filtersRate.label}
                <HintBubble text="Factor to scale the number of filters by at each block." />
              </span>
              <NumberInput min={1} value={hp.filtersRate} onCommit={(n) => onUpdate({ filtersRate: n })} step={0.1} className="h-8 text-sm w-20" />
            </div>
          </CondensedSlot>
          {!isPretrainedBackbone && (
          <CondensedSlot id="field-middleblock">
            <label id={HEAD_FIELD_DEFS.middleBlock.id} data-search-field="" className="flex items-center gap-1.5 cursor-pointer scroll-mt-4">
              <input type="checkbox" checked={hp.middleBlock} onChange={(e) => onUpdate({ middleBlock: e.target.checked })} className="accent-primary" />
              <span className="text-sm flex items-center gap-1">{HEAD_FIELD_DEFS.middleBlock.label} <HintBubble text="If enabled, adds an intermediate block between the downsampling and upsampling branch for additional processing at the largest receptive field size." /></span>
            </label>
          </CondensedSlot>
          )}
          <CondensedSlot id="field-upinterpolate">
            <label id={HEAD_FIELD_DEFS.upInterpolate.id} data-search-field="" className="flex items-center gap-1.5 cursor-pointer scroll-mt-4">
              <input type="checkbox" checked={hp.upInterpolate} onChange={(e) => onUpdate({ upInterpolate: e.target.checked })} className="accent-primary" />
              <span className="text-sm flex items-center gap-1">{HEAD_FIELD_DEFS.upInterpolate.label} <HintBubble text="If enabled, use bilinear upsampling instead of transposed convolutions. This can save computations but may lower overall accuracy." /></span>
            </label>
          </CondensedSlot>
        </div>
        <Separator className="my-3" />
        <h4 className="text-sm font-medium text-muted-foreground mb-2">Head</h4>
        {/* A box detector's heatmap spread is sized per box by sleap-nn. */}
        {headType !== "bbox" && headType !== "embedding" && (
          <Field {...HEAD_FIELD_DEFS.sigma}>
            <NumberInput min={0.1} value={hp.sigma} onCommit={(n) => onUpdate({ sigma: n })} step={0.5} className="h-9 text-sm" />
          </Field>
        )}
        {headType !== "embedding" && (
        <CondensedSlot id="field-outputstride">
          <div id={HEAD_FIELD_DEFS.outputStride.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
            <span className="text-sm text-muted-foreground flex items-center gap-1.5">
              {HEAD_FIELD_DEFS.outputStride.label}
              <HintBubble text="The stride of the output confidence maps relative to the input image. This is the reciprocal of the resolution (e.g., stride 2 = 0.5x size). Increasing this value speeds up performance and decreases memory, at the cost of spatial resolution." />
            </span>
            <StrideSelect value={hp.outputStride} onChange={(v) => onUpdate({ outputStride: v })} />
          </div>
        </CondensedSlot>
        )}
        {headType === "embedding" && (
          <EmbeddingFields
            settings={hp.embedding}
            onChange={(embedding) => onUpdate({ embedding })}
            skeletonNodes={skeletonNodes}
            dataPipeline={hp.dataPipeline}
            defs={HEAD_FIELD_DEFS}
            Field={Field}
            Toggle={Toggle}
          />
        )}
        {headType === "bottomup" && (
          <>
            <Field {...HEAD_FIELD_DEFS.confmapsLossWeight} hint="Loss weight for the confidence maps head. Increase to prioritize this head during multi-head training.">
              <LogNumberInput value={hp.confmapsLossWeight} onChange={(v) => onUpdate({ confmapsLossWeight: v })} className="h-9 text-sm" />
            </Field>
            <Field {...HEAD_FIELD_DEFS.pafsLossWeight} hint="Loss weight for the part affinity fields head. Increase to prioritize this head during multi-head training.">
              <LogNumberInput value={hp.pafsLossWeight} onChange={(v) => onUpdate({ pafsLossWeight: v })} className="h-9 text-sm" />
            </Field>
            <Field {...HEAD_FIELD_DEFS.pafsSigma}>
              <NumberInput min={0.1} value={hp.pafsSigma} onCommit={(n) => onUpdate({ pafsSigma: n })} step={1} className="h-9 text-sm" />
            </Field>
            <Field {...HEAD_FIELD_DEFS.pafsOutputStride}>
              <StrideSelect value={hp.pafsOutputStride} onChange={(v) => onUpdate({ pafsOutputStride: v })} />
            </Field>
          </>
        )}
        {headType === "multi_class_topdown" && (
          <>
            <Field {...HEAD_FIELD_DEFS.confmapsLossWeight} hint="Loss weight for the confidence maps head. Increase to prioritize this head during multi-head training.">
              <LogNumberInput value={hp.confmapsLossWeight} onChange={(v) => onUpdate({ confmapsLossWeight: v })} className="h-9 text-sm" />
            </Field>
            <Field {...HEAD_FIELD_DEFS.classVectorsLossWeight} hint="Loss weight for the classification head. Increase to prioritize this head during multi-head training.">
              <LogNumberInput value={hp.classLossWeight} onChange={(v) => onUpdate({ classLossWeight: v })} className="h-9 text-sm" />
            </Field>
            <Field {...HEAD_FIELD_DEFS.classVectorsFcLayers}>
              <NumberInput min={1} max={8} integer value={hp.classVectorsFcLayers} onCommit={(n) => onUpdate({ classVectorsFcLayers: n })} className="h-9 text-sm" />
            </Field>
            <Field {...HEAD_FIELD_DEFS.classVectorsFcUnits}>
              <NumberInput min={1} max={4096} integer value={hp.classVectorsFcUnits} onCommit={(n) => onUpdate({ classVectorsFcUnits: n })} className="h-9 text-sm" />
            </Field>
            <Toggle {...HEAD_FIELD_DEFS.classVectorsGlobalPool} checked={hp.classVectorsGlobalPool} onChange={(v) => onUpdate({ classVectorsGlobalPool: v })} />
          </>
        )}
        {headType === "multi_class_bottomup" && (
          <>
            <Field {...HEAD_FIELD_DEFS.confmapsLossWeight} hint="Loss weight for the confidence maps head. Increase to prioritize this head during multi-head training.">
              <LogNumberInput value={hp.confmapsLossWeight} onChange={(v) => onUpdate({ confmapsLossWeight: v })} className="h-9 text-sm" />
            </Field>
            <Field {...HEAD_FIELD_DEFS.classMapsLossWeight} hint="Loss weight for the classification maps head. Increase to prioritize this head during multi-head training.">
              <LogNumberInput value={hp.classLossWeight} onChange={(v) => onUpdate({ classLossWeight: v })} className="h-9 text-sm" />
            </Field>
            <Field {...HEAD_FIELD_DEFS.classMapsSigma}>
              <NumberInput min={0.1} value={hp.classMapsSigma} onCommit={(n) => onUpdate({ classMapsSigma: n })} step={1} className="h-9 text-sm" />
            </Field>
            <Field {...HEAD_FIELD_DEFS.classMapsOutputStride}>
              <StrideSelect value={hp.classMapsOutputStride} onChange={(v) => onUpdate({ classMapsOutputStride: v })} />
            </Field>
          </>
        )}
        {showPrompts && (
          <>
            <Separator className="my-3" />
            <SpatialPromptFields
              prompts={hp.prompts}
              onChange={(prompts) => onUpdate({ prompts })}
              backbone={hp.backbone || "unet"}
              cropMode={hp.cropMode}
              skeletonNodes={skeletonNodes}
              detrDetector={pairHasDetrDetector}
              defs={HEAD_FIELD_DEFS}
              Row={FieldRow}
              ToggleRow={ToggleRow}
            />
          </>
        )}
        {showPrompts && (
          <>
            <Separator className="my-3" />
            <CropHeadExtrasFields
              extras={hp.cropExtras}
              onChange={(cropExtras) => onUpdate({ cropExtras })}
              skeletonNodes={skeletonNodes}
              skeletonSymmetries={skeletonSymmetries}
              plainVit={hp.backbone === "pretrained" && isPlainVit((hp.vit ?? DEFAULT_VIT_SETTINGS).modelName)}
              vitDecoder={(hp.vit ?? DEFAULT_VIT_SETTINGS).decoder}
              cropSize={hp.cropSize}
              maxStride={hp.backbone === "pretrained" ? 32 : hp.maxStride}
              outputStride={hp.outputStride}
              onSimcc={({ decoder, outputStride }) => onUpdate({ vit: { ...(hp.vit ?? DEFAULT_VIT_SETTINGS), decoder }, outputStride })}
              defs={HEAD_FIELD_DEFS}
              Field={Field}
              Toggle={Toggle}
            />
          </>
        )}
      </div>
      </CondensedScope>
      </CondensedView>
    </div>
  );
}

// ── Main dialog ────────────────────────────────────────────────────

export function TrainingConfigDialog({
  open,
  onClose,
  showModelsTabs = false,
  modelType,
  configs,
  onUpdateSlot,
  inferenceTarget,
  onInferenceTargetChange,
  remoteEnabled,
  onRemoteEnabledChange,
  skeletonNodes = [],
  sampleCount,
  onSampleCountChange,
  skipUserLabeled,
  onSkipUserLabeledChange,
  existingPredictions,
  onExistingPredictionsChange,
  postInference,
  onPostInferenceChange,
  autoOpenWandb,
  onAutoOpenWandbChange,
  exportFormat,
  onExportFormatChange,
  useExportedForInference,
  onUseExportedForInferenceChange,
  labelsOverride,
  remoteFrame,
  configActions,
  mode = "project",
  skeletonTabs,
  activeSkeleton,
  onSkeletonChange,
}: TrainingConfigDialogProps) {
  const post = onPostInferenceChange ? postInference : undefined;
  const setPost = (patch: Partial<PostTrainingInferenceSettings>) => {
    if (post && onPostInferenceChange) onPostInferenceChange({ ...post, ...patch });
  };
  const pipelineScrollRef = useRef<HTMLDivElement>(null);
  const headScrollRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [activeTab, setActiveTab] = useState("pipeline");
  // Another skeleton's settings may not have the open model tab (Top-Down's
  // Centered Instance on a Centroid Only skeleton): fall back to Pipeline.
  useEffect(() => {
    if (activeTab !== "pipeline" && !configs.some((c) => c.slot === activeTab)) setActiveTab("pipeline");
  }, [activeTab, configs]);
  const [searchQuery, setSearchQuery] = useState("");
  const [view] = useFullConfigView();
  const condensed = view === "condensed";
  // TensorRT export is NVIDIA/CUDA-only — detect the GPU to gate the dropdown option.
  const [gpuBackend, setGpuBackend] = useState<string | null>(null);
  useEffect(() => {
    if (isTauri) detectGpu().then(setGpuBackend).catch(() => setGpuBackend(null));
  }, []);
  const trtAvailable = gpuBackend === "cuda";

  // Detect existing W&B auth (env var / ~/.netrc) on the local machine so the
  // API-key field can advertise itself as optional. Desktop-only; a no-op in
  // the browser (checkWandbAuth returns not-authenticated there).
  const [wandbAuth, setWandbAuth] = useState<WandbAuth | null>(null);
  const refreshWandbAuth = useCallback(() => {
    checkWandbAuth().then(setWandbAuth).catch(() => {});
  }, []);
  // Re-detect every time the dialog opens (the component stays mounted, so a
  // one-shot mount effect would go stale after a `wandb login`).
  useEffect(() => {
    if (!open) return;
    refreshWandbAuth();
  }, [open, refreshWandbAuth]);

  // App store for suggestions count — overridden by `labelsOverride` (and its
  // one skeleton) in worker-file mode, so every stat below reflects the
  // worker-side SLP instead of whatever project happens to be open.
  const storeLabels = useAppStore((s) => s.labels);
  const labels = labelsOverride ?? storeLabels;
  const suggestionsCount = labels?.suggestions?.length ?? 0;
  const clipRange = useAppStore((s) => s.frameRange);
  const clipDescription = describeClip(clipRange);
  const storeSkeleton = useAppStore((s) => s.skeleton);
  const skeleton = labelsOverride ? (labelsOverride.skeletons[0] ?? null) : storeSkeleton;
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const nodeVisibility = useMemo(
    () => computeNodeVisibility(labels, skeleton),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, skeleton, overlayVersion]
  );

  // Auto-load baseline configs for empty slots when dialog opens
  const {
    parseYamlConfig,
    addConfigFile: storeAddConfigFile,
    resetConfigHyperparams: storeResetConfigHyperparams,
  } = useTrainingStore();
  const addConfigFile = configActions?.addConfigFile ?? storeAddConfigFile;
  const resetConfigHyperparams = configActions?.resetConfigHyperparams ?? storeResetConfigHyperparams;
  useEffect(() => {
    if (!open) return;
    const slots = getConfigSlots(modelType);
    const sizeStats = computeInstanceSizeStats(labels);
    const backboneRecommendation = sizeStats
      ? recommendBackboneProfile(sizeStats.maxBboxDim, sizeStats.maxFrameDim)
      : null;
    for (const slot of slots) {
      const existing = configs.find((c) => c.slot === slot);
      if (existing) continue;
      const headType = slotToHeadType(modelType, slot);
      const baseline = getRecommendedProfileForHead(headType, backboneRecommendation);
      if (baseline) {
        const parsed = parseYamlConfig(baseline.content, baseline.filename, slot);
        // Fresh configs keep the preset's fixed max_stride, as in SLEAP (Auto
        // is opt-in; see recommendMaxStride in modelStats.ts).
        if (parsed) addConfigFile(parsed);
      }
    }
  }, [open, modelType]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sort configs to match canonical slot order (centroid first for top-down)
  const slotOrder = getConfigSlots(modelType);
  const sortedConfigs = [...configs].sort((a, b) => {
    const ai = slotOrder.indexOf(a.slot);
    const bi = slotOrder.indexOf(b.slot);
    return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
  });

  // PyQt's footer buttons: Copy to clipboard / Save configuration files... / Export Training Job Package...
  const [configBusy, setConfigBusy] = useState(false);
  const runConfigAction = async (action: (req: TrainingConfigRequest) => Promise<unknown>) => {
    setConfigBusy(true);
    try {
      await action({ modelType, configs: sortedConfigs, inferenceTarget, sampleCount, skipUserLabeled });
    } finally {
      setConfigBusy(false);
    }
  };

  const scrollTo = useCallback((id: string) => {
    const activeRef = activeTab === "pipeline"
      ? pipelineScrollRef.current
      : headScrollRefs.current[activeTab];
    const el = activeRef?.querySelector(`#${id}`);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [activeTab]);

  const searchResults = searchQuery.trim()
    ? SEARCHABLE_FIELDS.filter((f) => fieldMatchesQuery(f, searchQuery))
    : [];

  const handleSearchSelect = (field: IndexedField) => {
    setSearchQuery("");
    // Per-head fields render identically in every head tab. Keep the user on
    // the head tab they're already viewing; otherwise jump to the first head
    // tab (never leave a head result stranded on the pipeline tab).
    const headSlots = sortedConfigs.map((c) => c.slot);
    const targetTab = field.tab === "pipeline"
      ? "pipeline"
      : headSlots.includes(activeTab)
        ? activeTab
        : headSlots[0] ?? "pipeline";
    setActiveTab(targetTab);
    setTimeout(() => {
      const ref = targetTab === "pipeline" ? pipelineScrollRef.current : headScrollRefs.current[targetTab];
      const el = ref?.querySelector(`#${CSS.escape(field.id)}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.classList.add("ring-2", "ring-primary", "rounded");
        setTimeout(() => el.classList.remove("ring-2", "ring-primary", "rounded"), 1500);
      }
    }, 100);
  };

  // Reset to the values loaded from the baseline profile (each config's
  // `originalHyperparams`). Scoped to the active tab: the Pipeline tab edits
  // shared fields across every slot, so it resets them all; a head tab resets
  // only its own slot.
  const handleResetDefaults = async () => {
    const isPipeline = activeTab === "pipeline";
    const scope = isPipeline
      ? "all model configs"
      : `the ${getSlotLabel(activeTab, modelType).replace(" Config", "")} config`;
    const ok = await confirmDialog({
      title: "Reset to profile defaults?",
      message: `This restores ${scope} to the values loaded from the baseline profile, discarding your edits.`,
      confirmLabel: "Reset",
      destructive: true,
    });
    if (!ok) return;
    if (isPipeline) sortedConfigs.forEach((c) => resetConfigHyperparams(c.slot));
    else resetConfigHyperparams(activeTab);
  };

  const navItems =
    activeTab === "pipeline"
      ? mode === "worker-file"
        ? PIPELINE_NAV.filter((item) => item.id !== "pipeline-remote")
        : PIPELINE_NAV
      : HEAD_NAV;
  const firstConfig = sortedConfigs[0];
  const firstHp = firstConfig?.hyperparams;

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) { onClose(); setSearchQuery(""); } }}>
      <DialogContent showCloseButton={false} className="w-[92vw] h-[90vh] min-w-[640px] min-h-[480px] max-w-[96vw] sm:max-w-[96vw] max-h-[94vh] resize overflow-hidden p-0 inset-0 translate-x-0 translate-y-0 m-auto flex flex-col" onKeyDown={(e) => e.stopPropagation()} onInteractOutside={keepOpenOnToastClick}>
        <Tabs value={activeTab} onValueChange={setActiveTab} className="flex flex-col flex-1 min-h-0 gap-0">
          {/* Compact header: title (left) · flat centered tabs · saved indicator (right) */}
          <div className="relative flex items-center justify-between gap-4 px-6 py-2.5 border-b shrink-0">
            <div className="flex items-center gap-3 shrink-0">
              <DialogTitle className="text-base font-semibold shrink-0">Training Configuration</DialogTitle>
              {showModelsTabs && <ModelsWindowTabs active="train" onLeave={onClose} />}
            </div>
            <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
              <TabsList>
                <TabsTrigger value="pipeline" className="text-sm px-4 data-[state=active]:bg-primary data-[state=active]:text-primary-foreground dark:data-[state=active]:bg-primary dark:data-[state=active]:text-primary-foreground">Pipeline</TabsTrigger>
                {sortedConfigs.map((cf) => (
                  <TabsTrigger key={cf.slot} value={cf.slot} className="text-sm px-4 data-[state=active]:bg-primary data-[state=active]:text-primary-foreground dark:data-[state=active]:bg-primary dark:data-[state=active]:text-primary-foreground">
                    {getSlotLabel(cf.slot, modelType).replace(" Config", "")}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <ConfigViewToggle />
              <span
                className="flex items-center gap-1.5 text-xs text-muted-foreground shrink-0"
                title="Edits are saved automatically as you type"
              >
                <Check className="h-3.5 w-3.5 text-emerald-500" />
                All changes saved
              </span>
            </div>
          </div>

          {/* Several skeletons: whose settings these are */}
          {skeletonTabs && skeletonTabs.length > 0 && activeSkeleton !== undefined && onSkeletonChange && (
            <div className="flex items-center gap-2 px-6 py-1.5 border-b shrink-0" data-testid="training-config-skeleton-switcher">
              <span className="text-sm text-muted-foreground shrink-0">Skeleton:</span>
              <Tabs value={activeSkeleton} onValueChange={onSkeletonChange}>
                <TabsList className="h-7">
                  {skeletonTabs.map((t) => (
                    <TabsTrigger
                      key={t.value}
                      value={t.value}
                      className="text-xs h-6 px-3 data-[state=active]:font-semibold data-[state=active]:text-green-600 dark:data-[state=active]:text-green-400"
                      data-testid={`training-config-skeleton-tab-${t.label}`}
                    >
                      {t.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>
          )}

          {/* Field search — full-width row snug below the header */}
          <div className="relative px-6 py-2 border-b shrink-0">
            <Search className="absolute left-8 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
            <Input
              type="text"
              placeholder="Search parameters..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="h-9 text-sm pl-9"
            />
            {searchResults.length > 0 && (
              <div className="absolute top-full left-6 right-6 mt-1 bg-popover border rounded-md shadow-lg z-10 max-h-48 overflow-y-auto">
                {searchResults.map((r) => (
                  <button
                    key={`${r.tab}:${r.id}`}
                    className="w-full text-left px-3 py-2 text-sm hover:bg-accent/50 flex items-center justify-between"
                    onClick={() => handleSearchSelect(r)}
                  >
                    <span>{r.label}</span>
                    <span className="text-xs text-muted-foreground">{r.tab === "pipeline" ? "Training Pipeline" : "Per-Head"}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-1 min-h-0">
            {/* Jump list: Full view only (Condensed shows every box at once) */}
            {!condensed && (
            <nav className="w-[180px] border-r bg-muted/30 py-3 shrink-0">
              {navItems.map((item) => (
                <button
                  key={item.id}
                  className="w-full text-left px-5 py-2.5 text-sm transition-colors text-muted-foreground hover:text-foreground hover:bg-accent/50"
                  onClick={() => scrollTo(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </nav>
            )}

            {/* ── Training Pipeline tab ── */}
            <TabsContent value="pipeline" className="flex-1 min-h-0 mt-0 overflow-hidden">
              <div ref={pipelineScrollRef} className={`h-full overflow-y-auto bg-muted/20 ${condensed ? "px-5 py-4" : "px-8 py-6"}`}>
                <CondensedView active={condensed} layout={TRAINING_PIPELINE_LAYOUT} testId="training-pipeline-condensed">

                {/* 1. Pipeline Type */}
                <SectionHeading {...PIPELINE_FIELD_DEFS.secType} />
                <div className="space-y-3">
                  <CondensedSlot id="pipeline-type-info">
                    <Field label="Type">
                      <span className="text-sm font-medium">{TRAINING_MODEL_TYPE_LABELS[modelType]}</span>
                    </Field>
                    <p className="text-sm text-muted-foreground leading-relaxed">
                      {MODEL_TYPE_DESCRIPTIONS[modelType]}
                    </p>
                  </CondensedSlot>
                  {(modelType === "top_down" || modelType === "top_down_id") && (
                    <div className="flex items-center gap-4 flex-wrap pt-1">
                      {(() => {
                        const ciConfig = configs.find((c) => c.slot === "centered_instance");
                        return ciConfig ? (
                          <CondensedSlot id="field-anchorpart">
                            <PipelineAnchorPartField
                              hp={ciConfig.hyperparams}
                              onUpdate={(updates) => onUpdateSlot("centered_instance", updates)}
                              skeletonNodes={skeletonNodes}
                              nodeVisibility={nodeVisibility}
                              lockedReason={reusePinNote(modelType, configs, (s) => getSlotLabel(s).replace(" Config", ""))}
                            />
                          </CondensedSlot>
                        ) : null;
                      })()}
                      <CondensedSlot id="field-sigma-centroid">
                        <div id={PIPELINE_FIELD_DEFS.sigmaCentroids.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.sigmaCentroids.label}
                            <HintBubble text="Gaussian spread for centroid confidence maps. Controls how wide the target peak is around each animal's center point." />
                          </span>
                          <NumberInput min={0.1}
                            value={configs.find((c) => c.slot === "centroid")?.hyperparams.sigma ?? 5.0}
                            onCommit={(n) => { const slot = configs.find((c) => c.slot === "centroid")?.slot; if (slot) onUpdateSlot(slot, { sigma: n }); }}
   step={0.5}
                            className="h-8 text-sm w-20"
                          />
                        </div>
                      </CondensedSlot>
                      <CondensedSlot id="field-sigma-nodes">
                        <div id={PIPELINE_FIELD_DEFS.sigmaNodes.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.sigmaNodes.label}
                            <HintBubble text="Gaussian spread for node confidence maps. Controls how wide the target peak is around each keypoint location." />
                          </span>
                          <NumberInput min={0.1}
                            value={configs.find((c) => c.slot === "centered_instance")?.hyperparams.sigma ?? 5.0}
                            onCommit={(n) => { const slot = configs.find((c) => c.slot === "centered_instance")?.slot; if (slot) onUpdateSlot(slot, { sigma: n }); }}
   step={0.5}
                            className="h-8 text-sm w-20"
                          />
                        </div>
                      </CondensedSlot>
                    </div>
                  )}
                  {isBboxModelType(modelType) && (
                    <CondensedSlot id="pipeline-bbox-fields">
                      <div className="max-w-md pt-1">
                        <BboxTrainingFields
                          modelType={modelType}
                          configs={configs}
                          onUpdateSlot={onUpdateSlot}
                          size="md"
                          detectorSettings="sections"
                          boxSettingsLockedBy={reusePinNote(modelType, configs, (s) => getSlotLabel(s).replace(" Config", ""))}
                        />
                      </div>
                    </CondensedSlot>
                  )}
                  {modelType === "single_animal" && firstHp && (
                    <div className="flex items-center gap-4 pt-1">
                      <CondensedSlot id="field-sigma-nodes">
                        <div id={PIPELINE_FIELD_DEFS.sigmaNodes.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            Sigma
                            <HintBubble text="Gaussian spread for keypoint heatmaps. Smaller = more precise but harder to train. Larger = easier to train but less spatially precise." />
                          </span>
                          <NumberInput min={0.1}
                            value={firstHp.sigma}
                            onCommit={(n) => onUpdateSlot(firstConfig!.slot, { sigma: n })}
   step={0.5}
                            className="h-8 text-sm w-20"
                          />
                        </div>
                      </CondensedSlot>
                    </div>
                  )}
                  {(modelType === "bottom_up" || modelType === "bottom_up_id") && firstHp && (
                    <div className="flex items-center gap-4 pt-1">
                      <CondensedSlot id="field-sigma-nodes">
                        <div id={PIPELINE_FIELD_DEFS.sigmaNodes.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            Sigma
                            <HintBubble text="Gaussian spread for confidence maps. Controls how wide the target peak is around each keypoint." />
                          </span>
                          <NumberInput min={0.1}
                            value={firstHp.sigma}
                            onCommit={(n) => onUpdateSlot(firstConfig!.slot, { sigma: n })}
   step={0.5}
                            className="h-8 text-sm w-20"
                          />
                        </div>
                      </CondensedSlot>
                    </div>
                  )}
                </div>

                {/*
                  Post-training inference target/sample-count/existing-
                  predictions controls are "project" mode only: a worker-file
                  launch (PR5b's NewJobWizard) owns its own toggle + a
                  restricted target list with no current-video/current-frame
                  options (there's no open project to have a "current"
                  anything), and wires its OWN state into THIS dialog's post-
                  train inference fields would be meaningless here — showing
                  controls that silently don't affect the submitted spec is
                  more confusing than hiding them, same rationale as the
                  Remote Training section below.
                */}
                {mode !== "worker-file" && (
                  <>
                    <Separator className="my-5" />

                    {/* 2. Inference Target */}
                    <SectionHeading {...PIPELINE_FIELD_DEFS.secInference} />
                    <div className="space-y-3">
                      <CondensedSlot id="field-inferencetarget">
                        <div className="flex items-center gap-4 flex-wrap">
                          <div id={PIPELINE_FIELD_DEFS.inferenceTarget.id} data-search-field="" className="flex items-center gap-2 flex-1 min-w-0 scroll-mt-4">
                            <span className="text-sm text-muted-foreground shrink-0 flex items-center gap-1.5">
                              {PIPELINE_FIELD_DEFS.inferenceTarget.label}
                              <HintBubble text="Which frames to run inference on after training completes. Predictions will be merged back into the project." />
                            </span>
                            <Select
                              value={inferenceTarget}
                              onValueChange={onInferenceTargetChange}
                              disabled={modelType === "embedding"}
                            >
                              <SelectTrigger className="h-9 text-sm w-48"><SelectValue /></SelectTrigger>
                              <SelectContent>
                                {POST_TRAINING_TARGET_OPTIONS.map((o) => (
                                  <SelectItem key={o.value} value={o.value} disabled={o.value === "clip" && !clipDescription}>
                                    {o.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          {modelType === "embedding" && (
                            <span className="text-sm text-muted-foreground" data-testid="embedding-inference-note">
                              A re-ID model predicts no poses: it adds appearance vectors to detections for appearance tracking.
                            </span>
                          )}
                          {inferenceTarget === "suggestions" && (
                            <span className="text-sm text-muted-foreground">
                              Frames in the Labeling Suggestions list ({suggestionsCount} frames)
                            </span>
                          )}
                          {inferenceTarget === "frame" && (
                            <span className="text-sm text-muted-foreground">
                              The frame shown when training finishes
                            </span>
                          )}
                          {inferenceTarget === "clip" && (
                            <span className={`text-sm ${clipDescription ? "text-muted-foreground" : "text-destructive"}`}>
                              {clipDescription
                                ? `Selected on the timeline: ${clipDescription}`
                                : "No clip selected — drag on the timeline to select one, or inference will be skipped"}
                            </span>
                          )}
                          {(inferenceTarget === "random_video" || inferenceTarget === "random") && (
                            <div className="flex items-center gap-2">
                              <span className="text-sm text-muted-foreground">Sample count:</span>
                              <NumberInput min={1} integer value={sampleCount}
                                onCommit={(n) => onSampleCountChange(n)}
                                className="h-8 text-sm w-24" />
                            </div>
                          )}
                        </div>
                      </CondensedSlot>
                      <Toggle
                        {...PIPELINE_FIELD_DEFS.skipUserLabeled}
                        checked={skipUserLabeled}
                        onChange={onSkipUserLabeledChange}
                      />
                      <CondensedSlot id="field-existingpredictions">
                        <div id={PIPELINE_FIELD_DEFS.existingPredictions.id} data-search-field="" className="flex items-center gap-4 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            Existing predictions:
                            <HintBubble text="What to do with predicted instances already in the project when this run's post-training inference produces new ones. Clear all removes every existing predicted instance first. Replace overwrites predictions on frames the new inference re-runs. Keep leaves existing predictions untouched and only adds new ones." />
                          </span>
                          {(["clear_all", "replace", "keep"] as const).map((option) => (
                            <label key={option} className="flex items-center gap-1.5 cursor-pointer">
                              <input
                                type="radio"
                                name="existing-predictions"
                                checked={existingPredictions === option}
                                onChange={() => onExistingPredictionsChange(option)}
                                className="accent-primary"
                              />
                              <span className="text-sm">{option === "clear_all" ? "Clear all" : option === "replace" ? "Replace" : "Keep"}</span>
                            </label>
                          ))}
                        </div>
                      </CondensedSlot>
                    </div>
                  </>
                )}

                <Separator className="my-5" />

                {/* 3. Pre-processing / Post-processing */}
                <SectionHeading {...PIPELINE_FIELD_DEFS.secPreproc} />
                {firstHp ? (
                  <div className="space-y-3">
                    <div className="flex items-center gap-6 flex-wrap">
                      <CondensedSlot id="field-ensurechannels">
                        <div id={PIPELINE_FIELD_DEFS.convertColors.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.convertColors.label}
                            <HintBubble text="Convert input images to a specific channel format. Use RGB for pretrained backbones or Grayscale for single-channel videos." />
                          </span>
                          <Select
                            value={firstHp.colorMode}
                            onValueChange={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { colorMode: v as ColorMode }))}
                          >
                            <SelectTrigger className="h-8 text-sm w-32"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="auto">Auto</SelectItem>
                              <SelectItem value="rgb">RGB</SelectItem>
                              <SelectItem value="grayscale">Grayscale</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </CondensedSlot>
                      {/* Max Instances and Filter Overlapping Instances have no sleap-nn
                          training key: like PyQt's training dialog, they apply to the
                          inference run after training. */}
                      <CondensedSlot id="field-maxinstances">
                        <div id={PIPELINE_FIELD_DEFS.maxInstances.id} data-search-field="" className={`flex items-center gap-2 scroll-mt-4 ${post ? "" : "opacity-50"}`}>
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.maxInstances.label}
                            <HintBubble text="Maximum number of animal instances to detect per frame in the inference after training. Check 'No max' for no limit." />
                          </span>
                          <Input
                            type="number"
                            min={1}
                            placeholder="1"
                            disabled={!post || post.maxInstances === null}
                            value={post?.maxInstances ?? ""}
                            onChange={(e) => {
                              const n = Math.floor(Number(e.target.value));
                              if (post && Number.isFinite(n) && n >= 1) setPost({ maxInstances: n });
                            }}
                            className="h-8 text-sm w-16"
                            aria-label="Max instances after training"
                          />
                        </div>
                        <label className={`flex items-center gap-1.5 ${post ? "" : "opacity-50"}`}>
                          <input
                            type="checkbox"
                            checked={!post || post.maxInstances === null}
                            disabled={!post}
                            onChange={(e) => setPost({ maxInstances: e.target.checked ? null : 2 })}
                            className="accent-primary"
                          />
                          <span className="text-sm">No max</span>
                        </label>
                      </CondensedSlot>
                    </div>
                    <CondensedSlot id="field-filteroverlap">
                      <div className="flex items-center gap-4">
                        <label id={PIPELINE_FIELD_DEFS.filterOverlapping.id} data-search-field="" className={`flex items-center gap-1.5 scroll-mt-4 ${post ? "" : "opacity-50"}`}>
                          <input
                            type="checkbox"
                            checked={!!post?.filterOverlapping}
                            disabled={!post}
                            onChange={(e) => setPost({ filterOverlapping: e.target.checked })}
                            className="accent-primary"
                          />
                          <span className="text-sm flex items-center gap-1">
                            {PIPELINE_FIELD_DEFS.filterOverlapping.label}
                            <HintBubble text="In the inference after training, remove duplicate detections of the same animal by bounding-box IOU or pose OKS overlap." />
                          </span>
                        </label>
                        <div className={`flex items-center gap-2 ${post?.filterOverlapping ? "" : "opacity-50"}`}>
                          <span className="text-sm text-muted-foreground">Method:</span>
                          <Select
                            value={post?.filterMethod ?? "iou"}
                            disabled={!post?.filterOverlapping}
                            onValueChange={(v) => setPost({ filterMethod: v as "iou" | "oks" })}
                          >
                            <SelectTrigger className="h-8 text-sm w-36"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="iou">IOU (bounding box)</SelectItem>
                              <SelectItem value="oks">OKS</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className={`flex items-center gap-2 ${post?.filterOverlapping ? "" : "opacity-50"}`}>
                          <span className="text-sm text-muted-foreground">Threshold:</span>
                          <Input
                            type="number"
                            value={post?.filterThreshold ?? 0.8}
                            disabled={!post?.filterOverlapping}
                            step={0.05}
                            min={0}
                            max={1}
                            onChange={(e) => {
                              const n = Number(e.target.value);
                              if (Number.isFinite(n) && n >= 0 && n <= 1) setPost({ filterThreshold: n });
                            }}
                            className="h-8 text-sm w-16"
                            aria-label="Overlap threshold after training"
                          />
                        </div>
                      </div>
                    </CondensedSlot>
                  </div>
                ) : (
                  <CondensedSlot id="preproc-empty">
                    <p className="text-sm text-muted-foreground">Upload config files to configure preprocessing.</p>
                  </CondensedSlot>
                )}

                <Separator className="my-5" />

                {/* 4. Performance */}
                <SectionHeading {...PIPELINE_FIELD_DEFS.secPerformance} />
                <div className="space-y-3">
                  <div className="flex items-center gap-6 flex-wrap">
                    <CondensedSlot id="field-datapipeline">
                      <div id={PIPELINE_FIELD_DEFS.dataPipeline.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.dataPipeline.label}
                          <HintBubble text="How training data is loaded. 'Cache in Memory' is fastest but uses more RAM. 'Stream' reads from disk each epoch. 'Cache to Disk' saves processed data to disk." />
                        </span>
                        <Select value={firstHp?.dataPipeline ?? "memory"} onValueChange={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { dataPipeline: v as DataPipeline }))}>
                          <SelectTrigger className="h-8 text-sm w-40"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="stream">Stream (no caching)</SelectItem>
                            <SelectItem value="memory">Cache in Memory</SelectItem>
                            <SelectItem value="disk">Cache to Disk</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </CondensedSlot>
                    <CondensedSlot id="field-dataloaderworkers">
                      <div id={PIPELINE_FIELD_DEFS.dataloaderWorkers.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.dataloaderWorkers.label}
                          <HintBubble text="Number of parallel workers for loading training data. More workers = faster data loading but more CPU/memory usage. 0 = main thread only. Only takes effect with a caching pipeline (Cache in Memory / Cache to Disk); the Stream pipeline forces 0." />
                        </span>
                        <NumberInput min={0} max={16} integer value={firstHp?.dataloaderWorkers ?? 0} onCommit={(n) => configs.forEach((c) => onUpdateSlot(c.slot, { dataloaderWorkers: n }))} className="h-8 text-sm w-16" />
                      </div>
                    </CondensedSlot>
                  </div>
                  <div className="flex items-center gap-6 flex-wrap">
                    <CondensedSlot id="field-accelerator">
                      <div id={PIPELINE_FIELD_DEFS.accelerator.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.accelerator.label}
                          <HintBubble text="Hardware to use for training. 'Auto' detects available hardware. Use 'cuda' for NVIDIA GPUs, 'mps' for Apple Silicon, or 'cpu' for CPU-only (slow)." />
                        </span>
                        <Select value={firstHp?.accelerator ?? "auto"} onValueChange={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { accelerator: v as "auto" | "cuda" | "mps" | "cpu" }))}>
                          <SelectTrigger className="h-8 text-sm w-28"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="auto">auto</SelectItem>
                            <SelectItem value="cuda">cuda</SelectItem>
                            <SelectItem value="mps">mps</SelectItem>
                            <SelectItem value="cpu">cpu</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </CondensedSlot>
                    <CondensedSlot id="field-numdevices">
                      <div id={PIPELINE_FIELD_DEFS.numDevices.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.numDevices.label}
                          <HintBubble text="Number of GPUs/devices to use for training. Set to 1 for single-GPU training." />
                        </span>
                        <NumberInput min={1} max={8} integer value={firstHp?.numDevices === "auto" ? 1 : (firstHp?.numDevices ?? 1)} disabled={(firstHp?.numDevices ?? "auto") === "auto"} onCommit={(n) => configs.forEach((c) => onUpdateSlot(c.slot, { numDevices: n }))} className="h-8 text-sm w-16" />
                      </div>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input type="checkbox" checked={(firstHp?.numDevices ?? "auto") === "auto"} onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { numDevices: e.target.checked ? "auto" : 1 }))} className="accent-primary" />
                        <span className="text-sm">Auto</span>
                      </label>
                    </CondensedSlot>
                    <CondensedSlot id="field-trainerstrategy">
                      <div id={PIPELINE_FIELD_DEFS.trainerStrategy.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.trainerStrategy.label}
                          <HintBubble text={PIPELINE_FIELD_DEFS.trainerStrategy.hint} />
                        </span>
                        <Select value={firstHp?.trainerStrategy ?? "auto"} onValueChange={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { trainerStrategy: v as "auto" | "ddp" | "fsdp" }))} disabled={firstHp?.numDevices === "auto" || (typeof firstHp?.numDevices === "number" && firstHp.numDevices <= 1)}>
                          <SelectTrigger className="h-8 text-sm w-28"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="auto">auto</SelectItem>
                            <SelectItem value="ddp">ddp</SelectItem>
                            <SelectItem value="fsdp">fsdp</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </CondensedSlot>
                    <CondensedSlot id="field-deviceindices">
                      <div id={PIPELINE_FIELD_DEFS.deviceIndices.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.deviceIndices.label}
                          <HintBubble text={PIPELINE_FIELD_DEFS.deviceIndices.hint} />
                        </span>
                        <DeviceIndicesInput value={firstHp?.deviceIndices ?? null} onCommit={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { deviceIndices: v }))} />
                      </div>
                    </CondensedSlot>
                  </div>
                </div>

                <Separator className="my-5" />

                {/* 5. W&B */}
                <SectionHeading {...PIPELINE_FIELD_DEFS.secWandb} />
                {firstHp ? (
                  <div className="space-y-3">
                    <CondensedSlot id="wandb-status">
                      <div className="flex items-center gap-2">
                        <span className="text-sm text-muted-foreground">Status:</span>
                        {wandbAuth?.authenticated ? (
                          <>
                            <span className="w-1.5 h-1.5 rounded-full bg-green-500" />
                            <span className="text-sm text-green-400">
                              Authenticated{wandbAuth.source ? ` (${wandbAuth.source})` : ""}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="w-1.5 h-1.5 rounded-full bg-red-500" />
                            <span className="text-sm text-red-400">Not logged in</span>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={refreshWandbAuth}
                          title="Re-check W&B login"
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <RefreshCw className="w-3 h-3" />
                        </button>
                        {isTauri && mode !== "worker-file" && (
                          <button
                            type="button"
                            onClick={() => openPreferences({ id: "accounts.wandb" })}
                            className="text-xs text-primary hover:underline"
                          >
                            {wandbAuth?.authenticated ? "Manage in Preferences…" : "Sign in in Preferences…"}
                          </button>
                        )}
                      </div>
                    </CondensedSlot>
                    <div className="flex items-center gap-4 flex-wrap">
                      <Toggle {...PIPELINE_FIELD_DEFS.wandbEnable} checked={firstHp.useWandb} onChange={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { useWandb: v }))} />
                      <Toggle {...PIPELINE_FIELD_DEFS.wandbOffline} checked={firstHp.wandbMode === "offline"} onChange={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { wandbMode: v ? "offline" : "online" }))} disabled={!firstHp.useWandb} />
                      <Toggle {...PIPELINE_FIELD_DEFS.wandbUploadViz} checked={firstHp.wandbUploadViz} onChange={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { wandbUploadViz: v }))} disabled={!firstHp.useWandb || firstHp.wandbMode === "offline"} />
                      <Toggle {...PIPELINE_FIELD_DEFS.wandbOpenBrowser} checked={autoOpenWandb} onChange={onAutoOpenWandbChange} disabled={!firstHp.useWandb || firstHp.wandbMode === "offline"} />
                    </div>
                    <div className="flex items-center gap-6 flex-wrap">
                      <CondensedSlot id="field-wandb-apikey">
                        <div id={PIPELINE_FIELD_DEFS.wandbApiKey.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.wandbApiKey.label}:
                            <HintBubble text="W&B API key from wandb.ai/authorize. Optional — leave blank if you've run 'wandb login' or set the WANDB_API_KEY environment variable." />
                          </span>
                          <Input type="password" autoComplete="off" value={firstHp.wandbApiKey} onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { wandbApiKey: e.target.value }))} placeholder={wandbAuth?.authenticated ? "Detected — leave blank to use it" : ""} className="h-8 text-sm w-56" disabled={!firstHp.useWandb || firstHp.wandbMode === "offline"} />
                        </div>
                      </CondensedSlot>
                      <CondensedSlot id="wandb-offline-note">
                        {firstHp.wandbMode === "offline" && (
                          <span className="text-xs text-muted-foreground">Logged locally — run <span className="font-mono">wandb sync</span> to upload later.</span>
                        )}
                      </CondensedSlot>
                    </div>
                    <div className="flex items-center gap-6 flex-wrap">
                      <CondensedSlot id="field-wandb-entity">
                        <div id={PIPELINE_FIELD_DEFS.wandbEntity.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.wandbEntity.label}:
                            <HintBubble text="Your W&B username or team name that owns the project this run logs to. Leave blank to use your default W&B entity." />
                          </span>
                          <Input type="text" value={firstHp.wandbEntity} onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { wandbEntity: e.target.value }))} placeholder="" className="h-8 text-sm w-40" disabled={!firstHp.useWandb} />
                        </div>
                      </CondensedSlot>
                      <CondensedSlot id="field-wandb-project">
                        <div id={PIPELINE_FIELD_DEFS.wandbProject.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.wandbProject.label}:
                            <HintBubble text="The W&B project this run's metrics and visualizations are logged under. Created automatically if it doesn't already exist." />
                          </span>
                          <Input type="text" value={firstHp.wandbProject} onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { wandbProject: e.target.value }))} placeholder="" className="h-8 text-sm w-40" disabled={!firstHp.useWandb} />
                        </div>
                      </CondensedSlot>
                    </div>
                    <div className="flex items-center gap-6 flex-wrap">
                      <CondensedSlot id="field-wandb-runid">
                        <div id={PIPELINE_FIELD_DEFS.wandbRunId.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.wandbRunId.label}:
                            <HintBubble text="ID of a previous W&B run to resume logging into instead of starting a new one. Pair this with Resume Training so training metrics continue on the same run's timeline." />
                          </span>
                          <Input type="text" value={firstHp.wandbPrevRunId} onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { wandbPrevRunId: e.target.value }))} placeholder="" className="h-8 text-sm w-40" disabled={!firstHp.useWandb} />
                        </div>
                      </CondensedSlot>
                      <CondensedSlot id="field-wandb-group">
                        <div id={PIPELINE_FIELD_DEFS.wandbGroup.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.wandbGroup.label}:
                            <HintBubble text="Optional label to cluster related runs together in the W&B UI, e.g. runs from the same experiment or hyperparameter sweep." />
                          </span>
                          <Input type="text" value={firstHp.wandbGroup} onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { wandbGroup: e.target.value }))} placeholder="" className="h-8 text-sm w-40" disabled={!firstHp.useWandb} />
                        </div>
                      </CondensedSlot>
                    </div>
                  </div>
                ) : (
                  <CondensedSlot id="wandb-empty">
                    <p className="text-sm text-muted-foreground">Upload config files to configure W&B.</p>
                  </CondensedSlot>
                )}

                <Separator className="my-5" />

                {/* 6. Evaluation */}
                <SectionHeading {...PIPELINE_FIELD_DEFS.secEvaluation} />
                <div className="space-y-3">
                  <div className="flex items-center gap-6">
                    <Toggle
                      {...PIPELINE_FIELD_DEFS.evalEnable}
                      checked={firstHp?.evalEnabled ?? false}
                      onChange={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { evalEnabled: v }))}
                    />
                    <CondensedSlot id="field-eval-frequency">
                      <div id={PIPELINE_FIELD_DEFS.evalFrequency.id} data-search-field="" className={`flex items-center gap-2 scroll-mt-4 ${!firstHp?.evalEnabled ? "opacity-50" : ""}`}>
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.evalFrequency.label}:
                          <HintBubble text="How often to run full evaluation. Every 1 epoch is most informative but slower. Every 5–10 epochs is a good balance." />
                        </span>
                        <NumberInput min={1} integer
                          value={firstHp?.evalFrequency ?? 1}

                          disabled={!firstHp?.evalEnabled}
                          onCommit={(n) => configs.forEach((c) => onUpdateSlot(c.slot, { evalFrequency: n }))}
                          className="h-8 text-sm w-16"
                        />
                      </div>
                    </CondensedSlot>
                  </div>
                  <CondensedScope className={`flex items-center gap-4 flex-wrap ${!firstHp?.evalEnabled ? "opacity-50" : ""}`} carry={!firstHp?.evalEnabled ? "opacity-50" : ""}>
                    <CondensedSlot id="field-eval-oksstddev">
                      <div id={PIPELINE_FIELD_DEFS.evalOksStddev.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.evalOksStddev.label}
                          <HintBubble text={PIPELINE_FIELD_DEFS.evalOksStddev.hint} />
                        </span>
                        <NumberInput min={0}
                          value={firstHp?.evalOksStddev ?? 0.025}
                          step={0.001}

                          disabled={!firstHp?.evalEnabled}
                          onCommit={(n) => configs.forEach((c) => onUpdateSlot(c.slot, { evalOksStddev: n }))}
                          className="h-8 text-sm w-20"
                        />
                      </div>
                    </CondensedSlot>
                    <CondensedSlot id="field-eval-oksscale">
                      <div id={PIPELINE_FIELD_DEFS.evalOksScale.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.evalOksScale.label}
                          <HintBubble text={PIPELINE_FIELD_DEFS.evalOksScale.hint} />
                        </span>
                        <NumberInput min={0} nullable
                          value={firstHp?.evalOksScale}
                          step={0.01}

                          placeholder="Auto"
                          disabled={!firstHp?.evalEnabled}
                          onCommit={(n) => configs.forEach((c) => onUpdateSlot(c.slot, { evalOksScale: n }))}
                          className="h-8 text-sm w-20"
                        />
                      </div>
                    </CondensedSlot>
                    <CondensedSlot id="field-eval-matchthreshold">
                      <div id={PIPELINE_FIELD_DEFS.evalMatchThreshold.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.evalMatchThreshold.label}
                          <HintBubble text={PIPELINE_FIELD_DEFS.evalMatchThreshold.hint} />
                        </span>
                        <NumberInput min={0}
                          value={firstHp?.evalMatchThreshold ?? 50.0}
                          step={0.5}

                          disabled={!firstHp?.evalEnabled}
                          onCommit={(n) => configs.forEach((c) => onUpdateSlot(c.slot, { evalMatchThreshold: n }))}
                          className="h-8 text-sm w-20"
                        />
                      </div>
                    </CondensedSlot>
                  </CondensedScope>
                </div>

                <Separator className="my-5" />

                {/* 7. Output */}
                <SectionHeading {...PIPELINE_FIELD_DEFS.secOutput} />
                {firstHp ? (
                  <div className="space-y-3">
                    <Field {...PIPELINE_FIELD_DEFS.runName}>
                      <Input type="text" value={firstHp.runName} onChange={(e) => onUpdateSlot(firstConfig!.slot, { runName: e.target.value })} placeholder="Auto-generated" className="h-9 text-sm" />
                    </Field>
                    <Field {...PIPELINE_FIELD_DEFS.runsFolder}>
                      <Input type="text" value="models" disabled className="h-9 text-sm" />
                    </Field>
                    <CondensedSlot id="field-checkpoint">
                      <div id={PIPELINE_FIELD_DEFS.checkpoint.id} data-search-field="" className="flex items-center gap-6 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.checkpoint.label}:
                          <HintBubble text={PIPELINE_FIELD_DEFS.checkpoint.hint} />
                        </span>
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={firstHp.saveBestModel}
                            onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { saveBestModel: e.target.checked }))}
                            className="accent-primary"
                          />
                          <span className="text-sm">Best Model</span>
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={firstHp.saveLastModel}
                            onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { saveLastModel: e.target.checked }))}
                            className="accent-primary"
                          />
                          <span className="text-sm">Latest Model</span>
                        </label>
                        <CondensedSlot id="field-checkpoint-topk">
                          <div id={PIPELINE_FIELD_DEFS.checkpointTopK.id} data-search-field="" className={`flex items-center gap-2 scroll-mt-4 ${!firstHp.saveBestModel ? "opacity-50" : ""}`}>
                            <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                              {PIPELINE_FIELD_DEFS.checkpointTopK.label}
                              <HintBubble text={PIPELINE_FIELD_DEFS.checkpointTopK.hint} />
                            </span>
                            <NumberInput min={-1} integer
                              value={firstHp.saveTopKCount}

                              disabled={!firstHp.saveBestModel}
                              onCommit={(n) => configs.forEach((c) => onUpdateSlot(c.slot, { saveTopKCount: n }))}
                              className="h-8 text-sm w-16"
                            />
                          </div>
                        </CondensedSlot>
                      </div>
                    </CondensedSlot>
                    <div className="flex items-center gap-6 flex-wrap">
                      <CondensedSlot id="field-checkpoint-monitor">
                        <div id={PIPELINE_FIELD_DEFS.checkpointMonitor.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.checkpointMonitor.label}
                            <HintBubble text={PIPELINE_FIELD_DEFS.checkpointMonitor.hint} />
                          </span>
                          <Input
                            type="text"
                            value={firstHp.checkpointMonitor}
                            onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { checkpointMonitor: e.target.value }))}
                            className="h-8 text-sm w-32"
                          />
                        </div>
                      </CondensedSlot>
                      <CondensedSlot id="field-checkpoint-mode">
                        <div id={PIPELINE_FIELD_DEFS.checkpointMode.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.checkpointMode.label}
                            <HintBubble text={PIPELINE_FIELD_DEFS.checkpointMode.hint} />
                          </span>
                          <Select value={firstHp.checkpointMode} onValueChange={(v) => configs.forEach((c) => onUpdateSlot(c.slot, { checkpointMode: v as "min" | "max" }))}>
                            <SelectTrigger className="h-8 text-sm w-20"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="min">Min</SelectItem>
                              <SelectItem value="max">Max</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </CondensedSlot>
                    </div>
                    <CondensedSlot id="field-visualization">
                      <div id={PIPELINE_FIELD_DEFS.visualization.id} data-search-field="" className="flex items-center gap-6 scroll-mt-4">
                        <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                          {PIPELINE_FIELD_DEFS.visualization.label}:
                          <HintBubble text={PIPELINE_FIELD_DEFS.visualization.hint} />
                        </span>
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={firstHp.visualizePredictions}
                            onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { visualizePredictions: e.target.checked }))}
                            className="accent-primary"
                          />
                          <span className="text-sm">Visualize Predictions</span>
                        </label>
                        <label className={`flex items-center gap-1.5 ${firstHp.visualizePredictions ? "cursor-pointer" : "cursor-not-allowed opacity-50"}`}>
                          <input
                            type="checkbox"
                            checked={firstHp.keepVizImages}
                            disabled={!firstHp.visualizePredictions}
                            onChange={(e) => configs.forEach((c) => onUpdateSlot(c.slot, { keepVizImages: e.target.checked }))}
                            className="accent-primary"
                          />
                          <span className="text-sm">Keep Viz Images</span>
                        </label>
                      </div>
                    </CondensedSlot>
                    <div className="flex items-center gap-6 flex-wrap">
                      <CondensedSlot id="field-export-format">
                        <div id={PIPELINE_FIELD_DEFS.exportFormat.id} data-search-field="" className="flex items-center gap-2 scroll-mt-4">
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.exportFormat.label}
                            <HintBubble text={PIPELINE_FIELD_DEFS.exportFormat.hint} />
                          </span>
                          <Select value={exportFormat} onValueChange={(v) => onExportFormatChange(v as "none" | "onnx" | "tensorrt")}>
                            <SelectTrigger className="h-8 text-sm w-36"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="none">Don't export</SelectItem>
                              <SelectItem value="onnx">ONNX</SelectItem>
                              {/* Shown even off CUDA so users know the format exists; disabled
                                  items get pointer-events-none, so the reason goes in the label
                                  (a hover tooltip wouldn't fire). */}
                              <SelectItem value="tensorrt" disabled={!trtAvailable}>
                                {trtAvailable ? "TensorRT" : "TensorRT (requires NVIDIA GPU)"}
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </CondensedSlot>
                      <CondensedSlot id="field-use-exported-inference">
                        <label id={PIPELINE_FIELD_DEFS.useExportedForInference.id} data-search-field="" className={`flex items-center gap-1.5 scroll-mt-4 ${exportFormat !== "none" ? "cursor-pointer" : "cursor-not-allowed opacity-50"}`}>
                          <input
                            type="checkbox"
                            checked={exportFormat !== "none" && useExportedForInference}
                            disabled={exportFormat === "none"}
                            onChange={(e) => onUseExportedForInferenceChange(e.target.checked)}
                            className="accent-primary"
                          />
                          <span className="text-sm text-muted-foreground flex items-center gap-1.5">
                            {PIPELINE_FIELD_DEFS.useExportedForInference.label}
                            <HintBubble text={PIPELINE_FIELD_DEFS.useExportedForInference.hint} />
                          </span>
                        </label>
                      </CondensedSlot>
                    </div>
                  </div>
                ) : (
                  <CondensedSlot id="output-empty">
                    <p className="text-sm text-muted-foreground">Upload config files to configure output.</p>
                  </CondensedSlot>
                )}

                {mode !== "worker-file" && (
                  <>
                    <Separator className="my-5" />

                    {/* 8. Remote Training */}
                    <CondensedSlot id="pipeline-remote">
                      {/* Condensed: the box's own title says it. */}
                      {!condensed && <SectionHeading {...PIPELINE_FIELD_DEFS.secRemote} />}
                      <div className="max-w-64">
                        <BackendPicker
                          jobLabel="training job"
                          remoteEnabled={remoteEnabled}
                          onRemoteEnabledChange={onRemoteEnabledChange}
                        />
                      </div>
                    </CondensedSlot>
                  </>
                )}
                </CondensedView>
              </div>
            </TabsContent>

            {/* ── Per-head tabs ── */}
            {sortedConfigs.map((cf) => (
              <TabsContent key={cf.slot} value={cf.slot} className="flex-1 min-h-0 mt-0 overflow-hidden h-full">
                <HeadTabContent
                  slot={cf.slot}
                  modelType={modelType}
                  configFile={cf}
                  hp={cf.hyperparams}
                  onUpdate={(updates) => onUpdateSlot(cf.slot, updates)}
                  scrollRefCallback={(el) => { headScrollRefs.current[cf.slot] = el; }}
                  labelsOverride={labelsOverride}
                  remoteFrame={remoteFrame}
                  configActions={configActions}
                  mode={mode}
                  skeletonNodes={skeletonNodes}
                  pairHasDetrDetector={sortedConfigs.some((c) => c.slot === "bbox" && isDetrConfig(c))}
                />
              </TabsContent>
            ))}
          </div>
          {/* Footer: reset (left) · PyQt's Copy / Save / Export package buttons · Done (right) */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-3 border-t shrink-0">
            <div className="flex items-center gap-4">
              <button
                type="button"
                onClick={handleResetDefaults}
                className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset to profile defaults…
              </button>
            </div>
            {mode !== "worker-file" && (
              <div className="flex flex-wrap items-center gap-2 ml-auto">
                <button
                  type="button"
                  disabled={configBusy || sortedConfigs.length === 0}
                  onClick={() => runConfigAction(copyTrainingConfigsToClipboard)}
                  title="Copy every model's sleap-nn configuration (YAML) to the clipboard"
                  className="px-3 h-8 rounded-md border text-sm hover:bg-muted disabled:opacity-50 disabled:pointer-events-none"
                >
                  Copy to clipboard
                </button>
                <button
                  type="button"
                  disabled={configBusy || sortedConfigs.length === 0}
                  onClick={() => runConfigAction(saveTrainingConfigFiles)}
                  title={isTauri
                    ? "Save the configuration files and scripts to run training and inference yourself"
                    : "Download the configuration files and scripts (as a .zip) to run training and inference yourself. Put your saved .slp file in the same folder before running them."}
                  className="px-3 h-8 rounded-md border text-sm hover:bg-muted disabled:opacity-50 disabled:pointer-events-none"
                >
                  Save configuration files…
                </button>
                <button
                  type="button"
                  disabled={configBusy || sortedConfigs.length === 0 || !labels}
                  onClick={() => runConfigAction(exportTrainingJobPackage)}
                  title="Save a .zip with the labeled frames (images included), the configuration files and scripts, to train on another computer"
                  className="px-3 h-8 rounded-md border text-sm hover:bg-muted disabled:opacity-50 disabled:pointer-events-none"
                >
                  Export Training Job Package…
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => { onClose(); setSearchQuery(""); }}
              className="px-4 h-8 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90"
            >
              Done
            </button>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
