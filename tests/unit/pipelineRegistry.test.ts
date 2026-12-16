/**
 * lib/models/pipelines.ts is the one table of pipelines and head names. These
 * pin what the tables it replaced said, so moving them changed nothing.
 */
import { describe, expect, it } from "../bun-test";
import {
  PIPELINES,
  PIPELINE_HEADS,
  PIPELINE_TYPE_LABELS,
  assignModelsToStages,
  inferenceApproaches,
  pipelineTypeForModels,
  trainingApproaches,
  TRAINING_MODEL_TYPE_LABELS,
  headLabel,
  modelTypeForHeadKeys,
  pipelineTypeFor,
} from "@/lib/models/pipelines";
import { getConfigSlots, type ModelType } from "@/stores/trainingStore";
import type { PipelineType } from "@/stores/inferenceStore";
import { slotToHeadType } from "@/lib/trainingProfiles";
import { inferModelType } from "@/lib/launcherSpec";
import { SKELETON_PIPELINE_LABELS } from "@/lib/multiSkeletonInference";

const MODEL_TYPES: ModelType[] = [
  "single_animal",
  "top_down",
  "bottom_up",
  "top_down_id",
  "bottom_up_id",
  "bbox",
  "top_down_bbox",
  "top_down_bbox_id",
  "embedding",
  "centroid",
];

const PIPELINE_TYPES: PipelineType[] = [
  "top-down",
  "bottom-up",
  "single-animal",
  "top-down-id",
  "bottom-up-id",
  "bbox",
  "top-down-bbox",
  "top-down-bbox-id",
  "pose-from-boxes",
  "centroid",
];

describe("pipeline registry", () => {
  it("names every training model type and every inference pipeline once", () => {
    for (const t of MODEL_TYPES) expect(TRAINING_MODEL_TYPE_LABELS[t]).toBeTruthy();
    for (const p of PIPELINE_TYPES) expect(PIPELINE_TYPE_LABELS[p]).toBeTruthy();
    expect(PIPELINES.filter((p) => p.modelType).length).toBe(MODEL_TYPES.length);
    expect(PIPELINES.filter((p) => p.pipelineType).length).toBe(PIPELINE_TYPES.length);
    // A pipeline both sides know has one name.
    expect(TRAINING_MODEL_TYPE_LABELS.top_down_bbox).toBe(PIPELINE_TYPE_LABELS["top-down-bbox"]);
    expect(TRAINING_MODEL_TYPE_LABELS.centroid).toBe("Centroid Only");
    expect(SKELETON_PIPELINE_LABELS["centroid-only"]).toBe("Centroid Only");
  });

  it("keeps each inference pipeline's head families", () => {
    expect(PIPELINE_HEADS).toEqual({
      "top-down": ["centroid", "centered_instance"],
      "bottom-up": ["bottomup"],
      "single-animal": ["single_instance"],
      "top-down-id": ["centroid", "multi_class_topdown"],
      "bottom-up-id": ["multi_class_bottomup"],
      bbox: ["bbox"],
      "top-down-bbox": ["bbox", "centered_instance_bbox"],
      "top-down-bbox-id": ["bbox", "multi_class_topdown_bbox"],
      "pose-from-boxes": ["box_crop_model"],
      centroid: ["centroid"],
    });
  });

  it("keeps training's config slots and their heads", () => {
    const slots = Object.fromEntries(MODEL_TYPES.map((t) => [t, getConfigSlots(t)]));
    expect(slots).toEqual({
      single_animal: ["config"],
      top_down: ["centroid", "centered_instance"],
      bottom_up: ["config"],
      top_down_id: ["centroid", "centered_instance"],
      bottom_up_id: ["config"],
      bbox: ["bbox"],
      top_down_bbox: ["bbox", "centered_instance"],
      top_down_bbox_id: ["bbox", "centered_instance"],
      embedding: ["config"],
      centroid: ["centroid"],
    });
    const heads = Object.fromEntries(MODEL_TYPES.map((t) => [t, getConfigSlots(t).map((s) => slotToHeadType(t, s))]));
    expect(heads).toEqual({
      single_animal: ["single_instance"],
      top_down: ["centroid", "centered_instance"],
      bottom_up: ["bottomup"],
      top_down_id: ["centroid", "multi_class_topdown"],
      bottom_up_id: ["multi_class_bottomup"],
      bbox: ["bbox"],
      top_down_bbox: ["bbox", "centered_instance_bbox"],
      top_down_bbox_id: ["bbox", "multi_class_topdown_bbox"],
      embedding: ["embedding"],
      centroid: ["centroid"],
    });
    // A slot the pipeline doesn't have names its own head, as before.
    expect(slotToHeadType("single_animal", "centroid")).toBe("centroid");
    expect(slotToHeadType("bbox", "centered_instance")).toBe("centered_instance");
    expect(slotToHeadType("top_down", "config")).toBe("config");
  });

  it("reverses a run's head keys to the model type it trained, as launcherSpec's table did", () => {
    const old: Array<[string[], ModelType]> = [
      [["centroid", "centered_instance"], "top_down"],
      [["single_instance"], "single_animal"],
      [["centroid"], "centroid"],
      [["bottomup"], "bottom_up"],
      [["multi_class_bottomup"], "bottom_up_id"],
      [["centroid", "multi_class_topdown"], "top_down_id"],
      [["bbox_centernet"], "bbox"],
      [["bbox_ssd"], "bbox"],
      [["bbox_detr"], "bbox"],
      [["bbox_centernet", "centered_instance"], "top_down_bbox"],
      [["bbox_ssd", "centered_instance"], "top_down_bbox"],
      [["bbox_detr", "centered_instance"], "top_down_bbox"],
      [["bbox_centernet", "multi_class_topdown"], "top_down_bbox_id"],
      [["bbox_ssd", "multi_class_topdown"], "top_down_bbox_id"],
      [["bbox_detr", "multi_class_topdown"], "top_down_bbox_id"],
      [["embedding"], "embedding"],
    ];
    for (const [heads, type] of old) {
      expect(modelTypeForHeadKeys(heads)).toBe(type);
      expect(inferModelType(heads)).toBe(type);
    }
    expect(inferModelType(["centered_instance"])).toBeNull();
    expect(inferModelType(["centered_instance", "centroid"])).toBeNull();
    expect(inferModelType([])).toBeNull();
  });

  it("maps a trained model type to the pipeline that runs it", () => {
    expect(pipelineTypeFor("single_animal")).toBe("single-animal");
    expect(pipelineTypeFor("top_down_bbox_id")).toBe("top-down-bbox-id");
    expect(pipelineTypeFor("centroid")).toBe("centroid");
    // No inference pipeline of its own: falls back as the old map did.
    expect(pipelineTypeFor("embedding")).toBe("top-down");
  });

  it("names segmentation and embedding heads", () => {
    expect(headLabel("semantic_segmentation")).toBe("Semantic Segmentation");
    expect(headLabel("embedding")).toBe("Re-ID Embedding");
    expect(headLabel("bbox")).toBe("Box Detector");
    expect(headLabel("something_new")).toBe("something_new");
  });
});

describe("approaches and stage matching", () => {
  it("lists each approach once, with its identity variant", () => {
    const poses = inferenceApproaches("poses");
    expect(poses.map((a) => a.label)).toEqual([
      "Single Animal",
      "Top-Down",
      "Bottom-Up",
      "Top-Down (Box Crops)",
      "Poses on Boxes",
      "Centroid Only",
    ]);
    expect(poses.find((a) => a.approach === "top-down")?.identityPipelineType).toBe("top-down-id");
    expect(poses.find((a) => a.approach === "single")?.identityPipelineType).toBeNull();
    expect(inferenceApproaches("boxes").map((a) => a.pipelineType)).toEqual(["bbox"]);
  });

  it("finds the pipeline a set of models makes up, in any order", () => {
    const heads = ["centered_instance", "centroid"];
    const fits = (i: number, family: string) => family === heads[i];
    expect(pipelineTypeForModels(2, fits)).toBe("top-down");
    expect(assignModelsToStages("top-down", fits, 2)).toEqual([1, 0]);
    expect(pipelineTypeForModels(1, (_i, f) => f === "centroid")).toBe("centroid");
    expect(pipelineTypeForModels(1, () => false)).toBeNull();
    expect(pipelineTypeForModels(0, () => true)).toBeNull();
  });
});

describe("training approaches", () => {
  it("lists each approach once, with its identity variant", () => {
    const poses = trainingApproaches("poses");
    expect(poses.map((a) => a.modelType)).toEqual(["single_animal", "top_down", "bottom_up", "top_down_bbox", "centroid"]);
    expect(poses.find((a) => a.approach === "top-down-bbox")?.identityModelType).toBe("top_down_bbox_id");
    expect(trainingApproaches("boxes").map((a) => a.modelType)).toEqual(["bbox"]);
    expect(trainingApproaches("embeddings").map((a) => a.modelType)).toEqual(["embedding"]);
  });
});
