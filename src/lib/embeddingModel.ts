/**
 * The `embedding` (appearance / re-ID) model type, sleap-nn >= 0.3.4: each
 * instance crop becomes an appearance vector, trained with a contrastive
 * objective. The vectors feed appearance tracking at inference
 * (`--appearance_weight`, the appearance-aware MOT trackers, identity linking).
 *
 * Where it lives in a training config (sleap-nn `sleap_nn/config/`, unchanged
 * from 0.3.4 through 0.4.0a5 and main):
 * - `model_config.head_configs.embedding.embedding`: `EmbeddingHeadConfig`,
 *   with the training `objective` (positives x negatives x loss x sampler)
 *   nested in it;
 * - `data_config.identity`: `IdentityConfig`, what the track labels mean;
 * - `data_config.preprocessing.burn_in` / `background_fill` / `crop_centering`:
 *   how the crop is made (mask data);
 * - `trainer_config.eval.select_metric`: the retrieval metric that picks
 *   `best.ckpt` (sleap-nn monitors `eval/val/<metric>` for an embedding model
 *   whenever `model_ckpt.monitor` is left at `val/loss`).
 *
 * Defaults are sleap-nn's attrs defaults, so a config read and written back
 * keeps what sleap-nn would have trained with.
 */

import { comparePep440Versions } from "@/lib/sleapNnVersion";

/** First sleap-nn with the `embedding` model type. */
export const MIN_SLEAP_NN_EMBEDDING_VERSION = "0.3.4";

/** The head key of an embedding model in `head_configs`. */
export const EMBEDDING_HEAD_KEY = "embedding";

export const EMBEDDING_POSITIVE_SCOPES = ["global_id", "tracklet", "aug_view"] as const;
export type EmbeddingPositiveScope = (typeof EMBEDDING_POSITIVE_SCOPES)[number];
export const EMBEDDING_NEGATIVE_SOURCES = ["same_frame", "in_batch"] as const;
export type EmbeddingNegativeSource = (typeof EMBEDDING_NEGATIVE_SOURCES)[number];
export const EMBEDDING_LOSSES = ["supcon", "infonce", "triplet"] as const;
export type EmbeddingLoss = (typeof EMBEDDING_LOSSES)[number];
export const EMBEDDING_SAMPLERS = ["pk", "within_video", "random"] as const;
export type EmbeddingSampler = (typeof EMBEDDING_SAMPLERS)[number];
export const EMBEDDING_POOLS = ["gem", "max", "avg"] as const;
export type EmbeddingPool = (typeof EMBEDDING_POOLS)[number];
export const EMBEDDING_CENTROID_METHODS = ["center_of_mass", "bbox_center", "geometric_median", "anchor"] as const;
export type EmbeddingCentroidMethod = (typeof EMBEDDING_CENTROID_METHODS)[number];
export const EMBEDDING_CENTROID_FALLBACKS = ["center_of_mass", "bbox_center", "geometric_median"] as const;
export type EmbeddingCentroidFallback = (typeof EMBEDDING_CENTROID_FALLBACKS)[number];
export const EMBEDDING_BACKGROUND_FILLS = ["black", "grey", "mean", "noise"] as const;
export type EmbeddingBackgroundFill = (typeof EMBEDDING_BACKGROUND_FILLS)[number];
export const EMBEDDING_CROP_CENTERINGS = ["auto", "mask_com", "bbox"] as const;
export type EmbeddingCropCentering = (typeof EMBEDDING_CROP_CENTERINGS)[number];
export const EMBEDDING_SELECT_METRICS = ["rank1", "mAP", "auc", "knn_acc", "eer"] as const;
export type EmbeddingSelectMetric = (typeof EMBEDDING_SELECT_METRICS)[number];

export interface EmbeddingSettings {
  // EmbeddingHeadConfig
  embeddingDim: number;
  numFcLayers: number;
  numFcUnits: number;
  /** `pool`: `null` = sleap-nn picks (avg for a frozen pretrained encoder, else gem). */
  pool: EmbeddingPool | null;
  normalize: boolean;
  freezeBackbone: boolean;
  anchorPart: string | null;
  centroidMethod: EmbeddingCentroidMethod | null;
  centroidFallback: EmbeddingCentroidFallback | null;
  /** `detection_mode`: `null` = chosen at training (masks under burn-in, else the carrier with more samples). */
  detectionMode: "pose" | "mask" | null;
  // objective
  positivesScope: EmbeddingPositiveScope;
  negativeSources: EmbeddingNegativeSource[];
  excludeSameTrack: boolean;
  restrictSameVideo: boolean;
  loss: EmbeddingLoss;
  temperature: number;
  margin: number;
  sampler: EmbeddingSampler;
  groupsPerBatch: number;
  samplesPerGroup: number;
  useProjection: boolean;
  projectionDim: number;
  // data_config.identity (IdentityConfig)
  tracksAreProofread: boolean;
  trackNamesAreGlobal: boolean;
  detectionsDeduplicated: boolean;
  // data_config.preprocessing
  burnIn: boolean;
  backgroundFill: EmbeddingBackgroundFill;
  cropCentering: EmbeddingCropCentering;
  // trainer_config.eval
  selectMetric: EmbeddingSelectMetric;
}

/** sleap-nn's attrs defaults (EmbeddingHeadConfig, ObjectiveConfig, IdentityConfig, PreprocessingConfig, EvalConfig). */
export const DEFAULT_EMBEDDING_SETTINGS: EmbeddingSettings = {
  embeddingDim: 128,
  numFcLayers: 1,
  numFcUnits: 256,
  pool: null,
  normalize: true,
  freezeBackbone: false,
  anchorPart: null,
  centroidMethod: null,
  centroidFallback: null,
  detectionMode: null,
  positivesScope: "global_id",
  negativeSources: ["same_frame", "in_batch"],
  excludeSameTrack: true,
  restrictSameVideo: false,
  loss: "supcon",
  temperature: 0.1,
  margin: 0.2,
  sampler: "pk",
  groupsPerBatch: 8,
  samplesPerGroup: 16,
  useProjection: true,
  projectionDim: 128,
  tracksAreProofread: false,
  trackNamesAreGlobal: false,
  detectionsDeduplicated: true,
  burnIn: false,
  backgroundFill: "black",
  cropCentering: "auto",
  selectMetric: "rank1",
};

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
function oneOf<T extends string>(options: readonly T[], v: unknown, fallback: T): T {
  return typeof v === "string" && (options as readonly string[]).includes(v) ? (v as T) : fallback;
}
function oneOfOrNull<T extends string>(options: readonly T[], v: unknown): T | null {
  return typeof v === "string" && (options as readonly string[]).includes(v) ? (v as T) : null;
}

/** The `embedding.embedding` block of `head_configs`, or null when the config isn't an embedding model. */
export function embeddingHeadBlock(headConfigs: Obj | null | undefined): Obj | null {
  const wrapper = obj(headConfigs?.[EMBEDDING_HEAD_KEY]);
  return wrapper ? obj(wrapper.embedding) : null;
}

/** Whether a config's `head_configs` makes it an embedding model. */
export function isEmbeddingHeads(headConfigs: Obj | null | undefined): boolean {
  return obj(headConfigs?.[EMBEDDING_HEAD_KEY]) !== null;
}

/**
 * Read the embedding settings from a parsed config. Absent keys take
 * sleap-nn's defaults. A config that isn't an embedding model gets the
 * defaults (and they are never written to it).
 */
export function readEmbeddingSettings(doc: { model?: Obj; data?: Obj; trainer?: Obj }): EmbeddingSettings {
  const D = DEFAULT_EMBEDDING_SETTINGS;
  const head = embeddingHeadBlock(obj(doc.model?.head_configs));
  if (!head) return D;
  const objective = obj(head.objective) ?? {};
  const positives = obj(objective.positives) ?? {};
  const negatives = obj(objective.negatives) ?? {};
  const loss = obj(objective.loss) ?? {};
  const sampler = obj(objective.sampler) ?? {};
  const identity = obj(doc.data?.identity) ?? {};
  const pre = obj(doc.data?.preprocessing) ?? {};
  const evalCfg = obj(doc.trainer?.eval) ?? {};
  const sources = Array.isArray(negatives.sources)
    ? negatives.sources.filter((s): s is EmbeddingNegativeSource =>
        (EMBEDDING_NEGATIVE_SOURCES as readonly unknown[]).includes(s),
      )
    : D.negativeSources;
  return {
    embeddingDim: num(head.embedding_dim, D.embeddingDim),
    numFcLayers: num(head.num_fc_layers, D.numFcLayers),
    numFcUnits: num(head.num_fc_units, D.numFcUnits),
    pool: oneOfOrNull(EMBEDDING_POOLS, head.pool),
    normalize: bool(head.normalize, D.normalize),
    freezeBackbone: bool(head.freeze_backbone, D.freezeBackbone),
    anchorPart: typeof head.anchor_part === "string" && head.anchor_part ? head.anchor_part : null,
    centroidMethod: oneOfOrNull(EMBEDDING_CENTROID_METHODS, head.centroid_method),
    centroidFallback: oneOfOrNull(EMBEDDING_CENTROID_FALLBACKS, head.centroid_fallback),
    detectionMode: head.detection_mode === "pose" || head.detection_mode === "mask" ? head.detection_mode : null,
    positivesScope: oneOf(EMBEDDING_POSITIVE_SCOPES, positives.scope, D.positivesScope),
    negativeSources: sources,
    excludeSameTrack: bool(negatives.exclude_same_track, D.excludeSameTrack),
    restrictSameVideo: bool(negatives.restrict_same_video, D.restrictSameVideo),
    loss: oneOf(EMBEDDING_LOSSES, loss.name, D.loss),
    temperature: num(loss.temperature, D.temperature),
    margin: num(loss.margin, D.margin),
    sampler: oneOf(EMBEDDING_SAMPLERS, sampler.kind, D.sampler),
    groupsPerBatch: num(sampler.groups_per_batch, D.groupsPerBatch),
    samplesPerGroup: num(sampler.samples_per_group, D.samplesPerGroup),
    useProjection: bool(objective.use_projection, D.useProjection),
    projectionDim: num(objective.projection_dim, D.projectionDim),
    tracksAreProofread: bool(identity.tracks_are_proofread, D.tracksAreProofread),
    trackNamesAreGlobal: bool(identity.track_names_are_global, D.trackNamesAreGlobal),
    detectionsDeduplicated: bool(identity.detections_deduplicated, D.detectionsDeduplicated),
    burnIn: bool(pre.burn_in, D.burnIn),
    backgroundFill: oneOf(EMBEDDING_BACKGROUND_FILLS, pre.background_fill, D.backgroundFill),
    cropCentering: oneOf(EMBEDDING_CROP_CENTERINGS, pre.crop_centering, D.cropCentering),
    selectMetric: oneOf(EMBEDDING_SELECT_METRICS, evalCfg.select_metric, D.selectMetric),
  };
}

/**
 * Write the embedding settings into a parsed config (in place). Does nothing
 * unless `head_configs.embedding` is the active head, so pose configs never
 * gain these keys. Keys the app doesn't edit (and keys a newer sleap-nn adds)
 * are kept as they are.
 *
 * `backboneMaxStride`: the pooled head should tap the backbone's bottleneck,
 * so `embedding.output_stride` is written equal to it (sleap-nn would
 * otherwise raise a smaller backbone `max_stride` to the head's default 32).
 */
export function writeEmbeddingSettings(
  doc: { model: Obj; data: Obj; trainer: Obj },
  s: EmbeddingSettings,
  backboneMaxStride: number | null,
): void {
  const headConfigs = obj(doc.model.head_configs);
  if (!headConfigs) return;
  const wrapper = obj(headConfigs[EMBEDDING_HEAD_KEY]);
  if (!wrapper) return;
  const head = obj(wrapper.embedding) ?? {};
  wrapper.embedding = head;

  head.embedding_dim = Math.max(1, Math.round(s.embeddingDim));
  head.num_fc_layers = Math.max(0, Math.round(s.numFcLayers));
  head.num_fc_units = Math.max(1, Math.round(s.numFcUnits));
  head.pool = s.pool;
  head.normalize = s.normalize;
  if (backboneMaxStride != null) head.output_stride = backboneMaxStride;
  head.freeze_backbone = s.freezeBackbone;
  head.anchor_part = s.anchorPart;
  // sleap-nn refuses an anchor part with a non-anchor method; "anchor" without a part has nothing to center on.
  head.centroid_method =
    s.centroidMethod === "anchor" && !s.anchorPart
      ? null
      : s.anchorPart && s.centroidMethod && s.centroidMethod !== "anchor"
        ? null
        : s.centroidMethod;
  head.centroid_fallback = s.centroidFallback;
  head.detection_mode = s.detectionMode;

  const objective = obj(head.objective) ?? {};
  head.objective = objective;
  objective.positives = { ...(obj(objective.positives) ?? {}), scope: s.positivesScope, aug_views: 2 };
  objective.negatives = {
    ...(obj(objective.negatives) ?? {}),
    sources: [...s.negativeSources],
    exclude_same_track: s.excludeSameTrack,
    restrict_same_video: s.restrictSameVideo,
  };
  objective.loss = { ...(obj(objective.loss) ?? {}), name: s.loss, temperature: s.temperature, margin: s.margin };
  objective.sampler = {
    ...(obj(objective.sampler) ?? {}),
    kind: s.sampler,
    groups_per_batch: Math.max(1, Math.round(s.groupsPerBatch)),
    samples_per_group: Math.max(1, Math.round(s.samplesPerGroup)),
  };
  objective.use_projection = s.useProjection;
  objective.projection_dim = Math.max(1, Math.round(s.projectionDim));

  doc.data.identity = {
    ...(obj(doc.data.identity) ?? {}),
    tracks_are_proofread: s.tracksAreProofread,
    track_names_are_global: s.trackNamesAreGlobal,
    detections_deduplicated: s.detectionsDeduplicated,
  };
  const pre = obj(doc.data.preprocessing) ?? {};
  doc.data.preprocessing = pre;
  pre.burn_in = s.burnIn;
  pre.background_fill = s.backgroundFill;
  pre.crop_centering = s.cropCentering;

  const evalCfg = obj(doc.trainer.eval) ?? {};
  doc.trainer.eval = evalCfg;
  evalCfg.select_metric = s.selectMetric;
}

/** Shown when an embedding model that learns from tracks has none to learn from. */
export const EMBEDDING_NO_TRACKS_MESSAGE =
  "A re-ID model learns which detections are the same animal from tracks: assign tracks to the labeled animals, " +
  "or set Positives to \"Augmented views (self-supervised)\" in the model's configuration.";

/** Whether training needs track (or identity) labels: every scope but self-supervised `aug_view`. */
export function embeddingNeedsTracks(s: EmbeddingSettings): boolean {
  return s.positivesScope !== "aug_view";
}

/**
 * What sleap-nn refuses (or what can't train), as messages; empty when fine.
 * `dataPipeline` is the app's pipeline choice ("disk" is sleap-nn's lossy
 * JPEG disk cache, which it refuses for embedding models).
 */
export function embeddingProblems(s: EmbeddingSettings, ctx: { dataPipeline?: string } = {}): string[] {
  const problems: string[] = [];
  if (ctx.dataPipeline === "disk") {
    problems.push("Re-ID models can't use the disk cache (it stores frames as JPEG): pick In memory or Stream under Performance.");
  }
  if (s.negativeSources.length === 0) problems.push("Pick at least one negative source.");
  if (s.positivesScope === "tracklet" && !s.restrictSameVideo) {
    problems.push("Positives \"Same track in a video\" needs \"Negatives from the same video only\": across videos, tracks aren't known to be different animals.");
  }
  if (s.centroidMethod === "anchor" && !s.anchorPart) problems.push("Centering on the anchor needs an anchor part.");
  if (s.anchorPart && s.centroidMethod && s.centroidMethod !== "anchor") {
    problems.push("An anchor part and a different centering method name two centers: clear one (use the fallback for an occluded anchor).");
  }
  return problems;
}

/** Advice that doesn't block training: settings that work but train badly or warn. */
export function embeddingNotes(s: EmbeddingSettings): string[] {
  const notes: string[] = [];
  if (s.positivesScope === "global_id" && !s.trackNamesAreGlobal) {
    notes.push("\"Same animal across videos\" uses each animal's identity; without identities in the labels it needs \"Track names are global\", or training stops.");
  }
  if (s.positivesScope === "tracklet" && s.sampler !== "within_video") {
    notes.push("With \"Same track in a video\", sleap-nn recommends the One video per batch sampler.");
  }
  if (s.positivesScope === "tracklet" && !s.tracksAreProofread) {
    notes.push("\"Same track in a video\" assumes swap-free tracks: turn on \"Tracks are proofread\" once they are (sleap-nn warns otherwise).");
  }
  if (s.positivesScope === "aug_view" && s.sampler !== "random") {
    notes.push("Self-supervised (augmented views) pairs best with the Random sampler, and needs some augmentation turned on.");
  }
  return notes;
}

/** Why a sleap-nn of `version` can't train an embedding model, or null. An unknown version passes. */
export function embeddingVersionProblem(version: string | null | undefined): string | null {
  const cmp = comparePep440Versions(version, MIN_SLEAP_NN_EMBEDDING_VERSION);
  if (cmp === null || cmp >= 0) return null;
  return `Re-ID embedding models need sleap-nn ${MIN_SLEAP_NN_EMBEDDING_VERSION} or newer (this one has ${version}).`;
}
