/**
 * Training queue rows are targets (batch 5): the box row (drawn boxes, a
 * detector of its own), its copy and fixed categories, the box-scoped merge
 * of its predictions, and the Library's Target column.
 */
import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import {
  BoundingBox,
  Category,
  LabeledFrame,
  Labels,
  PredictedBoundingBox,
  PredictedInstance,
  Video,
} from "@talmolab/sleap-io.js";
import { makeMouseSkeleton, makeTwoSkeletonProject, placedInstance } from "./multiSkeletonFixture";
import {
  buildTargetTrainingQueue,
  hasSeveralTargets,
  targetRunsFor,
  skeletonQueueSummary,
  targetPipelineLabel,
} from "@/lib/skeletonTrainingQueue";
import { boxTargetClasses, labelsForBoxTarget, trainingCopyForTarget } from "@/lib/targetTrainingCopy";
import { detectorCategoriesOf, setDetectorCategories } from "@/lib/bboxModels";
import { boxTargetRunConfig, type TrainingConfig } from "@/stores/trainingStore";
import { mergeBoxPredictionsForCategories } from "@/lib/skeletonScopedMerge";
import { modelTargetLabel, modelTargetOf } from "@/lib/models/library";
import { CATEGORY_IGNORE_KEY } from "@/lib/boxCategories";

const box = (x: number, category = "", w = 20) => BoundingBox.fromXywh(x, 10, w, 20, { category });
const predBox = (x: number, category: string, score = 0.9) =>
  new PredictedBoundingBox({ x1: x, y1: 10, x2: x + 20, y2: 30, category, score });

/** One mouse skeleton with poses on frames 0 and 10; pellet boxes on 0 and 20, a cup box on 10. */
function mouseAndBoxes() {
  const mouse = makeMouseSkeleton();
  const video = new Video({ filename: "arena.mp4", backendMetadata: { shape: [100, 480, 640, 3] }, openBackend: false });
  const labels = new Labels({ videos: [video], skeletons: [mouse] });
  const f0 = new LabeledFrame({ video, frameIdx: 0 });
  f0.instances.push(placedInstance(mouse, [100, 100]));
  f0.bboxes.push(box(10, "pellet"));
  const f10 = new LabeledFrame({ video, frameIdx: 10 });
  f10.instances.push(placedInstance(mouse, [110, 110]));
  f10.bboxes.push(box(50, "cup"));
  const f20 = new LabeledFrame({ video, frameIdx: 20 });
  f20.bboxes.push(box(30, "pellet"));
  labels.labeledFrames.push(f0, f10, f20);
  return { labels, mouse, video, f0, f10, f20 };
}

const settings = (types: Record<string, string>, cats: Record<string, string[] | null> = {}) => (tag: string) => ({
  modelType: types[tag] ?? "top_down",
  categories: cats[tag] ?? null,
});

describe("box row", () => {
  it("a one-skeleton project with drawn boxes gets a skeleton row and a box row", () => {
    const { labels } = mouseAndBoxes();
    const entries = buildTargetTrainingQueue(labels, settings({ boxes: "bbox" }));
    expect(entries.map((e) => [e.kind, e.name, e.tag])).toEqual([
      ["skeleton", "mouse", "mouse"],
      ["boxes", "Boxes", "boxes"],
    ]);
    const boxes = entries[1];
    expect(boxes.classes).toEqual(["pellet", "cup"]);
    expect(boxes.categories).toBeNull();
    expect([boxes.userInstances, boxes.userFrames]).toEqual([3, 3]);
    expect(boxes.problem).toBeNull();
    expect(boxes.pipelineLabel).toBe("Boxes · Box Detector");
    expect(entries[0].pipelineLabel).toBe("Poses · Top-Down");
    expect(hasSeveralTargets(entries)).toBe(true);
  });

  it("a picked subset of categories counts only those boxes; all picked is null", () => {
    const { labels } = mouseAndBoxes();
    const [, sub] = buildTargetTrainingQueue(labels, settings({ boxes: "bbox" }, { boxes: ["pellet"] }));
    expect(sub.categories).toEqual(["pellet"]);
    expect([sub.userInstances, sub.userFrames]).toEqual([2, 2]);
    const [, all] = buildTargetTrainingQueue(labels, settings({ boxes: "bbox" }, { boxes: ["cup", "pellet"] }));
    expect(all.categories).toBeNull();
    // A picked class no box has any more drops out.
    const [, gone] = buildTargetTrainingQueue(labels, settings({ boxes: "bbox" }, { boxes: ["mug"] }));
    expect(gone.categories).toBeNull();
  });

  it("the box row trains a detector only", () => {
    const { labels } = mouseAndBoxes();
    const [, row] = buildTargetTrainingQueue(labels, settings({ boxes: "top_down" }));
    expect(row.problem).toMatch(/box detector/);
  });

  it("with one skeleton, its box-crop model may read the drawn boxes; with several it may not", () => {
    const { labels } = mouseAndBoxes();
    const one = buildTargetTrainingQueue(labels, () => ({ modelType: "top_down_bbox", drawnBoxes: true }));
    expect(one[0].problem).toBeNull();
    const two = makeTwoSkeletonProject().labels;
    two.labeledFrames[0].bboxes.push(box(10, "pellet"));
    const several = buildTargetTrainingQueue(two, () => ({ modelType: "top_down_bbox", drawnBoxes: true }));
    expect(several.map((e) => e.kind)).toEqual(["skeleton", "skeleton", "boxes"]);
    expect(several[0].problem).toMatch(/Drawn boxes belong to no skeleton/);
  });

  it("no drawn boxes: no box row; a boxes-only project has no rows", () => {
    const { labels } = makeTwoSkeletonProject();
    expect(buildTargetTrainingQueue(labels, settings({})).map((e) => e.kind)).toEqual(["skeleton", "skeleton"]);
    const { labels: boxesOnly } = mouseAndBoxes();
    for (const lf of boxesOnly.labeledFrames) lf.instances = [];
    expect(hasSeveralTargets(buildTargetTrainingQueue(boxesOnly, settings({ boxes: "bbox" })))).toBe(false);
  });

  it("a skeleton named \"boxes\" keeps its tag; the box row takes boxes_2", () => {
    const { labels, mouse } = mouseAndBoxes();
    mouse.name = "boxes";
    const entries = buildTargetTrainingQueue(labels, settings({ boxes_2: "bbox" }));
    expect(entries.map((e) => e.tag)).toEqual(["boxes", "boxes_2"]);
    expect(entries[1].problem).toBeNull();
  });

  it("runs carry the row's kind and categories", () => {
    const { labels } = mouseAndBoxes();
    const runs = targetRunsFor(buildTargetTrainingQueue(labels, settings({ boxes: "bbox" }, { boxes: ["cup"] })));
    expect(runs.map((r) => [r.kind, r.name, r.categories, r.skeleton?.name ?? null])).toEqual([
      ["skeleton", "mouse", null, "mouse"],
      ["boxes", "Boxes", ["cup"], null],
    ]);
  });

  it("the summary counts targets once a box row ran", () => {
    const run = (name: string, kind?: "boxes") => ({ name, tag: name, kind, status: "completed" as const, modelDirs: [], pipelineDirs: [], models: [] });
    expect(skeletonQueueSummary({ runs: [run("mouse"), run("Boxes", "boxes")], current: 1 }, [])).toBe("0 models for 2 targets trained.");
    expect(targetPipelineLabel("top_down_id")).toBe("Poses · Top-Down + ID");
  });
});

describe("box row copy", () => {
  it("keeps frames with boxes of its classes, only those boxes, and no poses", () => {
    const { labels } = mouseAndBoxes();
    const copy = labelsForBoxTarget(labels, ["pellet"]);
    expect(copy.labeledFrames.map((lf) => lf.frameIdx)).toEqual([0, 20]);
    expect(copy.labeledFrames.flatMap((lf) => lf.bboxes.map((b) => b.category))).toEqual(["pellet", "pellet"]);
    expect(copy.labeledFrames.every((lf) => lf.instances.length === 0)).toBe(true);
    // The project is untouched.
    expect(labels.labeledFrames[0].instances).toHaveLength(1);
    expect(labels.labeledFrames[0].bboxes).toHaveLength(1);
    // Every class: all three frames.
    expect(trainingCopyForTarget(labels, { kind: "boxes", skeleton: null, categories: null }).labeledFrames).toHaveLength(3);
  });

  it("keeps negative frames and the ignore category's regions; skips predicted boxes", () => {
    const { labels, video, f0 } = mouseAndBoxes();
    labels.categories.push(new Category({ name: "skip", metadata: { [CATEGORY_IGNORE_KEY]: "true" } }));
    f0.bboxes.push(box(200, "skip"), predBox(300, "pellet"));
    const neg = new LabeledFrame({ video, frameIdx: 50 });
    neg.isNegative = true;
    labels.labeledFrames.push(neg);
    expect(boxTargetClasses(labels)).toEqual(["pellet", "cup"]);
    const copy = labelsForBoxTarget(labels, ["pellet"]);
    expect(copy.labeledFrames.map((lf) => lf.frameIdx)).toEqual([0, 20, 50]);
    expect(copy.labeledFrames[0].bboxes.map((b) => [b.category, b.isPredicted])).toEqual([
      ["pellet", false],
      ["skip", false],
    ]);
    expect(copy.labeledFrames[2].isNegative).toBe(true);
  });

  it("boxes with no category are the \"object\" class", () => {
    const { labels, f0 } = mouseAndBoxes();
    f0.bboxes.push(box(200));
    expect(boxTargetClasses(labels)).toEqual(["pellet", "object", "cup"]);
    expect(labelsForBoxTarget(labels, ["object"]).labeledFrames.map((lf) => lf.frameIdx)).toEqual([0]);
  });

  it("a skeleton row's copy is its own instances", () => {
    const { labels, mouse } = mouseAndBoxes();
    const copy = trainingCopyForTarget(labels, { kind: "skeleton", skeleton: mouse, categories: null });
    expect(copy.labeledFrames.map((lf) => lf.frameIdx)).toEqual([0, 10]);
  });
});

describe("detector categories (sleap-nn's fixed classes)", () => {
  const profile = readFileSync(join(import.meta.dir, "../../src/assets/training_profiles/baseline.bbox_centernet.yaml"), "utf8");

  it("writes the picked classes on the detector head, or null for all", () => {
    const doc = yaml.load(profile);
    expect(setDetectorCategories(doc, ["pellet", "cup"])).toBe(true);
    expect(detectorCategoriesOf(doc)).toEqual(["pellet", "cup"]);
    expect(setDetectorCategories(doc, null)).toBe(true);
    expect(detectorCategoriesOf(doc)).toEqual([]);
    expect(setDetectorCategories({ model_config: { head_configs: { centroid: {} } } }, ["x"])).toBe(false);
  });

  it("a box row's run config reads drawn boxes and learns its classes", () => {
    const hyperparams = { bboxSource: "instances" } as TrainingConfig["configs"][number]["hyperparams"];
    const config = {
      modelType: "bbox",
      configs: [{ slot: "bbox", modelType: "bbox_centernet", content: profile, hyperparams }],
    } as unknown as TrainingConfig;
    const run = boxTargetRunConfig(config, ["pellet"]);
    expect(run.configs[0].hyperparams.bboxSource).toBe("bboxes");
    expect(detectorCategoriesOf(yaml.load(run.configs[0].content))).toEqual(["pellet"]);
    // The settings it came from are untouched.
    expect(config.configs[0].hyperparams.bboxSource).toBe("instances");
  });
});

describe("box predictions merged by category (one combined predictions set)", () => {
  async function setup() {
    const { labels, mouse, video, f0, f10 } = mouseAndBoxes();
    // Old predictions: a mouse pose and pellet + cup boxes on frame 0, a pellet box on 10.
    f0.instances.push(PredictedInstance.fromNumpy({ pointsData: [[1, 1], [2, 2], [3, 3]], skeleton: mouse, score: 0.5 }));
    f0.bboxes.push(predBox(400, "pellet", 0.1), predBox(420, "cup", 0.2));
    f10.bboxes.push(predBox(400, "pellet", 0.3));
    // The detector's run: a new pellet box on frame 0 only.
    const predVideo = new Video({ filename: "arena.mp4", backendMetadata: { shape: [100, 480, 640, 3] }, openBackend: false });
    const predictions = new Labels({ videos: [predVideo], skeletons: [makeMouseSkeleton()] });
    const p0 = new LabeledFrame({ video: predVideo, frameIdx: 0 });
    p0.bboxes.push(predBox(410, "pellet", 0.95));
    predictions.labeledFrames.push(p0);
    return { labels, predictions, video };
  }
  const predicted = (labels: Labels, frameIdx: number) =>
    labels.labeledFrames
      .find((lf) => lf.frameIdx === frameIdx)!
      .bboxes.filter((b) => b.isPredicted)
      .map((b) => `${b.category}:${(b as PredictedBoundingBox).score}`)
      .sort();

  it("replace: only its categories' predicted boxes on the frames it covered", async () => {
    const { labels, predictions } = await setup();
    const skeletons = labels.skeletons.length;
    await mergeBoxPredictionsForCategories(labels, predictions, ["pellet"], "replace");
    expect(predicted(labels, 0)).toEqual(["cup:0.2", "pellet:0.95"]);
    expect(predicted(labels, 10)).toEqual(["pellet:0.3"]);
    // Poses, user boxes and the skeleton list stay.
    const f0 = labels.labeledFrames.find((lf) => lf.frameIdx === 0)!;
    expect(f0.instances.filter((i) => i instanceof PredictedInstance)).toHaveLength(1);
    expect(f0.bboxes.filter((b) => !b.isPredicted)).toHaveLength(1);
    expect(labels.skeletons).toHaveLength(skeletons);
  });

  it("clear_all: its categories' predicted boxes everywhere; keep: appends", async () => {
    const a = await setup();
    await mergeBoxPredictionsForCategories(a.labels, a.predictions, ["pellet"], "clear_all");
    expect(predicted(a.labels, 0)).toEqual(["cup:0.2", "pellet:0.95"]);
    expect(predicted(a.labels, 10)).toEqual([]);
    const b = await setup();
    await mergeBoxPredictionsForCategories(b.labels, b.predictions, ["pellet"], "keep");
    expect(predicted(b.labels, 0)).toEqual(["cup:0.2", "pellet:0.1", "pellet:0.95"]);
  });
});

describe("Library Target column", () => {
  it("names a detector's classes and a pose model's skeleton", () => {
    const det = { model_config: { head_configs: { bbox_centernet: { center: { categories: ["pellet", "cup"] } } } } };
    expect(modelTargetLabel({ target: modelTargetOf(det, "bbox_centernet") })).toBe("Boxes: pellet, cup");
    const obj = { model_config: { head_configs: { bbox_ssd: { ssd: { categories: ["object"] } } } } };
    expect(modelTargetLabel({ target: modelTargetOf(obj, "bbox_ssd") })).toBe("Boxes");
    const pose = { data_config: { skeletons: [{ name: "mouse", nodes: [{ name: "head" }, { name: "tail" }] }] } };
    expect(modelTargetLabel({ target: modelTargetOf(pose, "centroid") })).toBe("mouse");
  });

  it("an unnamed skeleton is matched to the project's by node names, else its node count", () => {
    const pose = { data_config: { skeletons: [{ nodes: [{ name: "centroid" }] }] } };
    const t = modelTargetOf(pose, "centroid");
    expect(modelTargetLabel({ target: t }, [{ name: "pellet", nodeNames: ["centroid"] }])).toBe("pellet");
    expect(modelTargetLabel({ target: t })).toBe("1 node");
    expect(modelTargetLabel({ target: null })).toBe("—");
    expect(modelTargetOf({}, "centroid")).toBeNull();
  });
});
