/**
 * Box tools (#659): exporting box detectors (and refusing pairs sleap-nn can't
 * export), Evaluate Box Predictions (`sleap-nn eval --match_method bbox`) and
 * Detect Boxes (`sleap-nn detect-boxes`, merged back into the project).
 */
import { describe, it, expect } from "../bun-test";
import {
  Instance,
  LabeledFrame,
  Labels,
  PredictedBoundingBox,
  Skeleton,
  Video,
} from "@talmolab/sleap-io.js";
import { buildExportArgs } from "@/platform/exportArgs";
import { planModelExports } from "@/lib/exportPlan";
import {
  boxEvalMetricsPath,
  boxEvalRow,
  buildBoxEvalArgs,
  buildDetectBoxesArgs,
  detectBoxesOutputPath,
  detectBoxesStatsPath,
  metricsJsonPath,
  parseDetectBoxesStats,
  detectTileStride,
} from "@/lib/boxTools";
import { detectorCategoriesOf } from "@/lib/bboxModels";
import { isDetectBoxesBox, mergeDetectedBboxes } from "@/commands/bboxCommands";
import { useExportStore } from "@/stores/exportStore";

describe("export args for box detectors", () => {
  it("emits detector and DETR options, but not for a weights-only export", () => {
    const a = buildExportArgs({
      modelPaths: ["/m/det"], outputDir: "/o", format: "onnx",
      peakThreshold: 0.3, maxInstances: 50, inputDtype: "float32", inputHeight: 640, inputWidth: 640, exportQueryFeatures: true,
    });
    expect(a).toEqual([
      "export", "/m/det", "--output", "/o", "--format", "onnx",
      "--peak-threshold", "0.3", "--max-instances", "50", "--input-dtype", "float32",
      "--input-height", "640", "--input-width", "640", "--export-query-features",
    ]);
    const st = buildExportArgs({ modelPaths: ["/m/det"], outputDir: "/o", format: "safetensors", peakThreshold: 0.3, precision: "bf16" });
    expect(st).toEqual(["export", "/m/det", "--output", "/o", "--format", "safetensors"]);
  });

});

describe("export planning", () => {
  const det = { path: "/m/det", headKey: "bbox_detr" };
  const ci = { path: "/m/ci", headKey: "centered_instance" };

  it("splits a detector + centered-instance pair, the pose model network-only", () => {
    const plan = planModelExports([det, ci], "/o", { format: "onnx", detector: { peakThreshold: 0.4, inputHeight: 512, exportQueryFeatures: true } });
    if ("problem" in plan) throw new Error(plan.problem);
    expect(plan.jobs.map((j) => [j.modelPaths, j.outputDir, !!j.networkOnly])).toEqual([
      [["/m/det"], "/o/detector", false],
      [["/m/ci"], "/o/pose", true],
    ]);
    expect(plan.jobs[0].peakThreshold).toBe(0.4);
    expect(plan.jobs[0].inputHeight).toBe(512);
    // Query features are for a DETR exported on its own.
    expect(plan.jobs[0].exportQueryFeatures).toBe(false);
    expect(plan.jobs[1].peakThreshold).toBeUndefined();
    expect(plan.note).toMatch(/two models/);
  });

  it("refuses what sleap-nn can't export, and keeps other bundles as one call", () => {
    const id = { path: "/m/id", headKey: "multi_class_topdown" };
    const p1 = planModelExports([det, id], "/o", { format: "onnx" });
    expect("problem" in p1 && p1.problem).toMatch(/multi_class_topdown/);
    const p2 = planModelExports([det, { path: "/m/d2", headKey: "bbox_ssd" }], "/o", { format: "onnx" });
    expect("problem" in p2 && p2.problem).toMatch(/Two box detectors/);
    expect("problem" in planModelExports([], "/o", { format: "onnx" })).toBe(true);
    const td = planModelExports([{ path: "/m/c", headKey: "centroid" }, ci], "/o", { format: "tensorrt", precision: "bf16" });
    expect("jobs" in td && td.jobs).toEqual([
      { format: "tensorrt", precision: "bf16", modelPaths: ["/m/c", "/m/ci"], outputDir: "/o" },
    ]);
  });

  it("applies DETR-only options only to DETR, and query features to a lone DETR", () => {
    const cn = planModelExports([{ path: "/m/cn", headKey: "bbox_centernet" }], "/o", { format: "onnx", detector: { inputHeight: 512, exportQueryFeatures: true } });
    expect("jobs" in cn && [cn.jobs[0].inputHeight, cn.jobs[0].exportQueryFeatures]).toEqual([null, false]);
    const lone = planModelExports([det], "/o", { format: "onnx", detector: { exportQueryFeatures: true } });
    expect("jobs" in lone && lone.jobs[0].exportQueryFeatures).toBe(true);
  });

  it("exports weights only folder by folder, with no bundle rules", () => {
    const plan = planModelExports([det, { path: "/m/id", headKey: "multi_class_topdown" }], "/o", { format: "safetensors" });
    expect("jobs" in plan && plan.jobs).toHaveLength(1);
  });

  it("the export store refuses a plan problem without running sleap-nn", async () => {
    useExportStore.setState({ modelPaths: ["/m/det", "/m/id"], heads: { "/m/det": "bbox_ssd", "/m/id": "multi_class_topdown" }, outputDirOverride: "/o" });
    await useExportStore.getState().startExport({ format: "onnx", precision: "fp16" });
    expect(useExportStore.getState().status).toBe("error");
    expect(useExportStore.getState().log[0]).toMatch(/can't export/);
  });
});

describe("evaluate box predictions", () => {
  it("builds sleap-nn eval for boxes and reads its JSON into a metrics row", () => {
    const metricsPath = boxEvalMetricsPath("/p/run.predictions.slp");
    expect(metricsPath).toBe("/p/run.predictions.box_eval.npz");
    expect(metricsJsonPath(metricsPath)).toBe("/p/run.predictions.box_eval.json");
    expect(buildBoxEvalArgs({ groundTruthPath: "/g.slp", predictedPath: "/p.slp", metricsPath: "/m.npz", bboxSource: "instances", bboxPadding: -3 })).toEqual([
      "eval", "--ground_truth_path", "/g.slp", "--predicted_path", "/p.slp", "--match_method", "bbox",
      "--bbox_source", "instances", "--bbox_padding", "0", "--save_metrics", "/m.npz",
    ]);
    const row = boxEvalRow("/p.slp", { bbox_mAP: 0.5, bbox_AP50: 0.9, bbox_AP75: 0.4, bbox_mean_iou: 0.7, n_gt: 4, n_pred: 5 });
    expect(row.metrics?.mode).toBe("bbox");
    expect(row.summary?.bboxMAP).toBe(0.5);
    expect(row.error).toBeUndefined();
    expect(boxEvalRow("/p.slp", { voc_metrics: {} }).error).toMatch(/no box metrics/);
  });
});

describe("detect boxes", () => {
  it("builds sleap-nn detect-boxes and parses its stats", () => {
    const out = detectBoxesOutputPath("/proj/flies.slp", "/proj/models/2612.bbox.n=40");
    expect(out).toBe("/proj/flies.2612.bbox.n=40.boxes.slp");
    expect(detectBoxesStatsPath(out)).toBe("/proj/flies.2612.bbox.n=40.boxes.json");
    expect(
      buildDetectBoxesArgs({ labelsPath: "/p.slp", modelPath: "/m", outputPath: "/o.slp", scoreThreshold: 0.4, minIou: 0.2, category: " mouse ", replacePredicted: true, tileWidth: 512, device: "auto" }),
    ).toEqual([
      "detect-boxes", "--data_path", "/p.slp", "--model_path", "/m", "--output_path", "/o.slp",
      "--score_threshold", "0.4", "--min_iou", "0.2", "--category", "mouse", "--replace_predicted", "--tile_width", "512", "--tile_stride", "312", "--overwrite",
    ]);
    const stats = parseDetectBoxesStats({ people: 10, matched: 9, unmatched: 1, recall_iou50: 0.9, recall_iou75: 0.6, mean_iou_matched: 0.8, boxes_added: 12, boxes_linked: 9, detector: "det" });
    expect([stats.matched, stats.recallIou50, stats.boxesLinked, stats.detector, stats.medianIou]).toEqual([9, 0.9, 9, "det", null]);
  });

  it("reads a detector's classes from its saved config", () => {
    expect(detectorCategoriesOf({ model_config: { head_configs: { bbox_ssd: { ssd: { categories: ["object"] } } } } })).toEqual(["object"]);
    expect(detectorCategoriesOf({ model_config: { head_configs: { bbox_detr: { detr: { categories: ["mouse", "pup"] } } } } })).toEqual(["mouse", "pup"]);
    expect(detectorCategoriesOf({ model_config: { head_configs: { centroid: {} } } })).toEqual([]);
  });

  /** A project with one labeled frame (two user poses), and detect-boxes' copy of it. */
  function pair() {
    const make = () => {
      const skeleton = new Skeleton({ nodes: ["a", "b"], name: "s" });
      const video = new Video({ filename: "/v/mice.mp4", backendMetadata: { shape: [10, 100, 100, 1] }, openBackend: false });
      const lf = new LabeledFrame({ video, frameIdx: 3 });
      for (const x of [10, 60]) {
        const inst = Instance.empty({ skeleton });
        inst.points[0].xy = [x, 10];
        inst.points[0].visible = true;
        inst.points[1].xy = [x + 20, 30];
        inst.points[1].visible = true;
        lf.instances.push(inst);
      }
      return new Labels({ videos: [video], skeletons: [skeleton], labeledFrames: [lf] });
    };
    const project = make();
    const detected = make();
    const dlf = detected.labeledFrames[0];
    // An earlier inference box (no source), then two detect-boxes boxes.
    dlf.bboxes.push(new PredictedBoundingBox({ x1: 0, y1: 0, x2: 5, y2: 5, score: 0.9 }));
    dlf.bboxes.push(new PredictedBoundingBox({ x1: 8, y1: 8, x2: 32, y2: 32, score: 0.8, category: "mouse", source: "det", metadata: { match_iou: 0.7 }, instance: dlf.instances[1] }));
    dlf.bboxes.push(new PredictedBoundingBox({ x1: 80, y1: 80, x2: 90, y2: 90, score: 0.5, category: "mouse", source: "det", metadata: { match_iou: 0.05 } }));
    return { project, detected };
  }

  it("steps tiles so neighbors overlap at any tile width", () => {
    expect(detectTileStride(640)).toBe(390);
    for (const w of [64, 200, 512, 1024]) expect(detectTileStride(w)).toBeLessThan(w);
  });

  it("adds only the new boxes, linked to the same pose in the project", () => {
    const { project, detected } = pair();
    expect(detected.labeledFrames[0].bboxes.map(isDetectBoxesBox)).toEqual([false, true, true]);
    const r = mergeDetectedBboxes(project, detected);
    expect(r).toEqual({ added: 2, linked: 1, removed: 0 });
    const boxes = project.labeledFrames[0].bboxes;
    expect(boxes.map((b) => [b.source, b.category, (b as PredictedBoundingBox).score])).toEqual([["det", "mouse", 0.8], ["det", "mouse", 0.5]]);
    expect(boxes[0].instance).toBe(project.labeledFrames[0].instances[1]);
    expect(boxes[0].metadata).toEqual({ match_iou: 0.7 });
    // The detector's class joins the project's categories, once.
    expect(project.categories.map((c) => c.name)).toEqual(["mouse"]);
    mergeDetectedBboxes(project, detected);
    expect(project.categories.map((c) => c.name)).toEqual(["mouse"]);
  });

  // sleap-nn leaves match_iou empty for a detection it matched to no pose (every
  // box, in a boxes-only project), and the empty value doesn't survive the file.
  it("adds the run's unmatched boxes too, by the detector's name, without re-adding old ones", () => {
    const { project, detected } = pair();
    const dlf = detected.labeledFrames[0];
    // The project already holds an earlier run's box from this detector.
    const old = { x1: 40, y1: 40, x2: 50, y2: 50, score: 0.6, source: "det" };
    project.labeledFrames[0].bboxes.push(new PredictedBoundingBox(old));
    dlf.bboxes.push(new PredictedBoundingBox(old));
    // This run's unmatched detection.
    dlf.bboxes.push(new PredictedBoundingBox({ x1: 70, y1: 5, x2: 95, y2: 25, score: 0.4, category: "mouse", source: "det", metadata: {} }));
    const r = mergeDetectedBboxes(project, detected, { detectorId: "det" });
    // The two matched boxes, the unmatched one; the old box is replaced, not doubled.
    expect(r).toEqual({ added: 3, linked: 1, removed: 1 });
    expect(project.labeledFrames[0].bboxes.map((b) => b.x1)).toEqual([8, 80, 70]);
    // Without the detector's name only the match_iou boxes count (the old rule).
    const again = pair();
    again.detected.labeledFrames[0].bboxes.push(new PredictedBoundingBox({ x1: 70, y1: 5, x2: 95, y2: 25, score: 0.4, source: "det" }));
    expect(mergeDetectedBboxes(again.project, again.detected).added).toBe(2);
  });

  it("replaces an earlier run of the same detector, and every predicted box when asked", () => {
    const { project, detected } = pair();
    project.labeledFrames[0].bboxes.push(new PredictedBoundingBox({ x1: 1, y1: 1, x2: 4, y2: 4, score: 0.3 }));
    mergeDetectedBboxes(project, detected);
    // A saved project keeps `source` but not `metadata` (SLP 2.x): still replaced.
    for (const b of project.labeledFrames[0].bboxes) b.metadata = {};
    const again = mergeDetectedBboxes(project, detected);
    expect(again.removed).toBe(2);
    expect(project.labeledFrames[0].bboxes).toHaveLength(3);
    const replaced = mergeDetectedBboxes(project, detected, { replacePredicted: true });
    expect(replaced.removed).toBe(3);
    expect(project.labeledFrames[0].bboxes).toHaveLength(2);
  });
});

describe("Evaluate Box Predictions: newest predictions file", () => {
  it("picks by the run timestamp in the name, not by the name's start", async () => {
    const { newestPredictionsName } = await import("@/components/dialogs/BoxEvaluationDialog");
    const names = [
      "video0_boxes.pkg.slp.261211_141933.predictions.slp",
      "bbox_test.slp.261211_142842.predictions.slp",
      "boxes.pkg.slp.det.261211_142404.predictions.slp",
      "notes.txt",
    ];
    expect(newestPredictionsName(names)).toBe("bbox_test.slp.261211_142842.predictions.slp");
    expect(newestPredictionsName(["notes.txt"])).toBeNull();
  });
});
