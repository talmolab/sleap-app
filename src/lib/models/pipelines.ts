/**
 * The one table of model pipelines and head names.
 *
 * A pipeline is a task (poses, boxes, ...) done one way (single animal,
 * bottom-up, top-down, ...), run as one or two stages. Each stage is a
 * sleap-nn model whose head is in a "family": a head key from
 * `model_config.head_configs`, or one of the box families that
 * `headTypeMatches` (lib/bboxModels.ts) understands ("bbox" is any detector,
 * "centered_instance_bbox" a centered-instance model that crops to boxes, ...).
 *
 * Training names pipelines by `ModelType` (snake case) and inference by
 * `PipelineType` (kebab case). Both stay as they are, since settings, job
 * specs and analytics store them, but their labels, stages and the mapping
 * between them all come from here.
 */
import type { ModelType } from "@/stores/trainingStore";
import type { PipelineType } from "@/stores/inferenceStore";

/** What a pipeline predicts. */
export type ModelTask = "poses" | "boxes" | "masks" | "embeddings";

/** sleap-nn head keys of the box-detector family. */
export const BBOX_HEAD_KEYS = ["bbox_centernet", "bbox_ssd", "bbox_detr"] as const;

/** One stage of a pipeline. */
export interface PipelineStage {
  /** Training config slot (`getConfigSlots`): "centroid", "centered_instance", "bbox" or "config". */
  slot: string;
  /** Head family the stage's model must have (`headTypeMatches`). */
  family: string;
}

export interface PipelineDef {
  label: string;
  /**
   * How it works, shared by a pipeline and its identity variant (Top-Down and
   * Top-Down + ID are both "top-down"): the Approach the panels offer.
   */
  approach: string;
  task: ModelTask;
  /** Predicts identity (multi-class heads). */
  identity: boolean;
  /** Training's id, or `null` when it can only be run (Poses on Boxes). */
  modelType: ModelType | null;
  /** Inference's id, or `null` when it can't be run on its own (Re-ID Embedding). */
  pipelineType: PipelineType | null;
  /** Stages in run order. */
  stages: PipelineStage[];
  /** One line for the Inference panel's pipeline picker. */
  inferenceDesc: string | null;
}

const config = (family: string): PipelineStage => ({ slot: "config", family });

/** Every pipeline the app knows. */
export const PIPELINES: readonly PipelineDef[] = [
  {
    label: "Single Animal",
    task: "poses",
    identity: false,
    approach: "single",
    modelType: "single_animal",
    pipelineType: "single-animal",
    stages: [config("single_instance")],
    inferenceDesc: "Single confidence map model.",
  },
  {
    label: "Top-Down",
    task: "poses",
    identity: false,
    approach: "top-down",
    modelType: "top_down",
    pipelineType: "top-down",
    stages: [
      { slot: "centroid", family: "centroid" },
      { slot: "centered_instance", family: "centered_instance" },
    ],
    inferenceDesc: "Two models: centroid + centered instance.",
  },
  {
    label: "Bottom-Up",
    task: "poses",
    identity: false,
    approach: "bottom-up",
    modelType: "bottom_up",
    pipelineType: "bottom-up",
    stages: [config("bottomup")],
    inferenceDesc: "Single model with confidence maps + PAFs.",
  },
  {
    label: "Top-Down + ID",
    task: "poses",
    identity: true,
    approach: "top-down",
    modelType: "top_down_id",
    pipelineType: "top-down-id",
    stages: [
      { slot: "centroid", family: "centroid" },
      { slot: "centered_instance", family: "multi_class_topdown" },
    ],
    inferenceDesc: "Top-down with identity classification.",
  },
  {
    label: "Bottom-Up + ID",
    task: "poses",
    identity: true,
    approach: "bottom-up",
    modelType: "bottom_up_id",
    pipelineType: "bottom-up-id",
    stages: [config("multi_class_bottomup")],
    inferenceDesc: "Bottom-up with identity classification.",
  },
  {
    label: "Box Detector",
    task: "boxes",
    identity: false,
    approach: "bbox",
    modelType: "bbox",
    pipelineType: "bbox",
    stages: [{ slot: "bbox", family: "bbox" }],
    inferenceDesc: "One box-detector model: a box around each animal, no poses. Needs sleap-nn 0.3.5+.",
  },
  {
    label: "Top-Down (Box Crops)",
    task: "poses",
    identity: false,
    approach: "top-down-bbox",
    modelType: "top_down_bbox",
    pipelineType: "top-down-bbox",
    stages: [
      { slot: "bbox", family: "bbox" },
      { slot: "centered_instance", family: "centered_instance_bbox" },
    ],
    inferenceDesc: "Two models: box detector + centered instance. Needs sleap-nn 0.3.5+.",
  },
  {
    label: "Top-Down + ID (Box Crops)",
    task: "poses",
    identity: true,
    approach: "top-down-bbox",
    modelType: "top_down_bbox_id",
    pipelineType: "top-down-bbox-id",
    stages: [
      { slot: "bbox", family: "bbox" },
      { slot: "centered_instance", family: "multi_class_topdown_bbox" },
    ],
    inferenceDesc:
      "Two models: box detector + multi-class top-down (poses and identity). Needs sleap-nn 0.3.5+.",
  },
  {
    label: "Poses on Boxes",
    task: "poses",
    identity: false,
    approach: "pose-from-boxes",
    modelType: null,
    pipelineType: "pose-from-boxes",
    stages: [{ slot: "centered_instance", family: "box_crop_model" }],
    inferenceDesc:
      "One box-crop pose model run on boxes you already have (predicted, drawn, or around labeled poses), with no detector. Needs sleap-nn 0.4.",
  },
  {
    label: "Centroid Only",
    task: "poses",
    identity: false,
    approach: "centroid",
    modelType: "centroid",
    pipelineType: "centroid",
    stages: [{ slot: "centroid", family: "centroid" }],
    inferenceDesc:
      "One centroid model: one point per animal. On a 1-node skeleton that's the whole pose; on a larger skeleton the points are shown as centroids. Needs sleap-nn 0.3.5+.",
  },
  {
    label: "Re-ID Embedding",
    task: "embeddings",
    identity: false,
    approach: "embedding",
    modelType: "embedding",
    pipelineType: null,
    stages: [config("embedding")],
    inferenceDesc: null,
  },
];

const byModelType = new Map(PIPELINES.filter((p) => p.modelType).map((p) => [p.modelType!, p]));
const byPipelineType = new Map(PIPELINES.filter((p) => p.pipelineType).map((p) => [p.pipelineType!, p]));

/** The pipeline training calls `modelType`. */
export function pipelineForModelType(modelType: ModelType): PipelineDef | undefined {
  return byModelType.get(modelType);
}

/** The pipeline inference calls `pipeline`. */
export function pipelineForPipelineType(pipeline: PipelineType): PipelineDef | undefined {
  return byPipelineType.get(pipeline);
}

/** Training's model type names, as the Training panel lists them. */
export const TRAINING_MODEL_TYPE_LABELS = Object.fromEntries(
  PIPELINES.filter((p) => p.modelType).map((p) => [p.modelType!, p.label]),
) as Record<ModelType, string>;

/** Inference's pipeline names. */
export const PIPELINE_TYPE_LABELS = Object.fromEntries(
  PIPELINES.filter((p) => p.pipelineType).map((p) => [p.pipelineType!, p.label]),
) as Record<PipelineType, string>;

/** The head families each inference pipeline needs, in run order. */
export const PIPELINE_HEADS = Object.fromEntries(
  PIPELINES.filter((p) => p.pipelineType).map((p) => [p.pipelineType!, p.stages.map((s) => s.family)]),
) as Record<PipelineType, string[]>;

/** The inference pipeline that runs what `modelType` trains (Top-Down for a model type inference can't run). */
export function pipelineTypeFor(modelType: ModelType): PipelineType {
  return pipelineForModelType(modelType)?.pipelineType ?? "top-down";
}

/** Training config slots for a model type, in stage order. */
export function configSlotsFor(modelType: ModelType): string[] {
  return pipelineForModelType(modelType)?.stages.map((s) => s.slot) ?? ["config"];
}

/** The head family a model type's config slot trains, or `undefined` for a slot it doesn't have. */
export function slotFamilyFor(modelType: ModelType, slot: string): string | undefined {
  return pipelineForModelType(modelType)?.stages.find((s) => s.slot === slot)?.family;
}

/** The sleap-nn head keys a head family stands for. */
export function headKeysOfFamily(family: string): readonly string[] {
  switch (family) {
    case "bbox":
      return BBOX_HEAD_KEYS;
    case "centered_instance_bbox":
      return ["centered_instance"];
    case "multi_class_topdown_bbox":
      return ["multi_class_topdown"];
    case "box_crop_model":
      return ["centered_instance", "multi_class_topdown"];
    default:
      return [family];
  }
}

/**
 * The model type a training run's ordered head keys (one per stage) trained,
 * or `null` when no pipeline has those stages.
 */
export function modelTypeForHeadKeys(headKeys: readonly string[]): ModelType | null {
  for (const p of PIPELINES) {
    if (!p.modelType || p.stages.length !== headKeys.length) continue;
    if (p.stages.every((s, i) => headKeysOfFamily(s.family).includes(headKeys[i]))) return p.modelType;
  }
  return null;
}

/** Names of sleap-nn head keys and of the box head families. */
export const HEAD_LABELS: Record<string, string> = {
  single_instance: "Single Instance",
  centroid: "Centroid",
  centered_instance: "Centered Instance",
  bottomup: "Bottom-Up",
  multi_class_bottomup: "Multi-Class Bottom-Up",
  multi_class_topdown: "Multi-Class Top-Down",
  bbox_centernet: "Box Detector (CenterNet)",
  bbox_ssd: "Box Detector (SSD)",
  bbox_detr: "Box Detector (DETR)",
  embedding: "Re-ID Embedding",
  bottomup_segmentation: "Bottom-Up Segmentation",
  semantic_segmentation: "Semantic Segmentation",
  centered_instance_segmentation: "Centered Instance Segmentation",
  bbox: "Box Detector",
  centered_instance_bbox: "Centered Instance (box crops)",
  multi_class_topdown_bbox: "Multi-Class Top-Down (box crops)",
  box_crop_model: "Box-crop pose model (centered instance or multi-class top-down)",
};

/** A head key's or head family's name; unknown ones are returned as they are. */
export function headLabel(head: string): string {
  return HEAD_LABELS[head] ?? head;
}

/** Short names for a stage's head family, for its slot ("Stage 2 · Centered Instance"). */
export function stageLabel(family: string): string {
  if (family === "box_crop_model") return "Box-Crop Pose Model";
  if (family === "centered_instance_bbox") return "Centered Instance (Box Crops)";
  if (family === "multi_class_topdown_bbox") return "Multi-Class Top-Down (Box Crops)";
  return headLabel(family);
}

/** An inference approach: its name and whether it has an identity variant. */
export interface InferenceApproach {
  approach: string;
  label: string;
  /** The pipeline without identity. */
  pipelineType: PipelineType;
  /** The identity variant, when there is one. */
  identityPipelineType: PipelineType | null;
}

/** The approaches inference can run for `task`, in registry order. */
export function inferenceApproaches(task: ModelTask): InferenceApproach[] {
  const out: InferenceApproach[] = [];
  for (const p of PIPELINES) {
    if (p.task !== task || !p.pipelineType || p.identity) continue;
    const id = PIPELINES.find((q) => q.identity && q.approach === p.approach && q.pipelineType);
    out.push({ approach: p.approach, label: p.label, pipelineType: p.pipelineType, identityPipelineType: id?.pipelineType ?? null });
  }
  return out;
}

/** Which models fill which stage of `pipeline`: model indexes in stage order, or `null` when they don't fit it. */
export function assignModelsToStages(
  pipeline: PipelineType,
  fits: (modelIndex: number, family: string) => boolean,
  modelCount: number,
): number[] | null {
  const families = PIPELINE_HEADS[pipeline];
  if (families.length !== modelCount) return null;
  const used = new Set<number>();
  const out: number[] = [];
  for (const family of families) {
    let found = -1;
    for (let i = 0; i < modelCount; i++) {
      if (!used.has(i) && fits(i, family)) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    used.add(found);
    out.push(found);
  }
  return out;
}

/**
 * The inference pipeline a set of models makes up, or `null` when none fits.
 * `fits(i, family)` says whether model `i` can be a stage of that family.
 */
export function pipelineTypeForModels(
  modelCount: number,
  fits: (modelIndex: number, family: string) => boolean,
): PipelineType | null {
  if (modelCount === 0) return null;
  for (const p of PIPELINES) {
    if (!p.pipelineType) continue;
    if (assignModelsToStages(p.pipelineType, fits, modelCount)) return p.pipelineType;
  }
  return null;
}

/** A training approach: its name, model type, and identity variant. */
export interface TrainingApproach {
  approach: string;
  label: string;
  /** The model type without identity. */
  modelType: ModelType;
  /** The identity variant, when there is one. */
  identityModelType: ModelType | null;
}

/** The approaches training offers for `task`, in registry order. */
export function trainingApproaches(task: ModelTask): TrainingApproach[] {
  const out: TrainingApproach[] = [];
  for (const p of PIPELINES) {
    if (p.task !== task || !p.modelType || p.identity) continue;
    const id = PIPELINES.find((q) => q.identity && q.approach === p.approach && q.modelType);
    out.push({ approach: p.approach, label: p.label, modelType: p.modelType, identityModelType: id?.modelType ?? null });
  }
  return out;
}
