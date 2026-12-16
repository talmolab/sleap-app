/**
 * "Run with" ONNX / TensorRT on checkpoints: where the export goes, when a run
 * must export first, and when an earlier export can be reused.
 */
import { describe, expect, it } from "../bun-test";
import {
  exportIsFresh,
  needsOnDemandExport,
  onDemandExportDir,
  planOnDemandExport,
} from "@/lib/exportOnDemand";

describe("onDemandExportDir", () => {
  it("names the folder after the models and engine, under exported/ next to them", () => {
    expect(onDemandExportDir(["/p/models/a.centroid", "/p/models/b.ci"], "onnx", "fp16")).toBe(
      "/p/models/exported/a.centroid+b.ci.onnx",
    );
    expect(onDemandExportDir(["/p/models/a.centroid"], "tensorrt", "fp16")).toBe(
      "/p/models/exported/a.centroid.tensorrt.fp16",
    );
  });

  it("ignores precision for ONNX and keeps Windows separators", () => {
    expect(onDemandExportDir(["C:\\p\\models\\run1"], "onnx", "fp32")).toBe("C:\\p\\models\\exported\\run1.onnx");
  });
});

describe("needsOnDemandExport", () => {
  it("only for ONNX / TensorRT with a checkpoint among the models", () => {
    expect(needsOnDemandExport("auto", [false])).toBe(false);
    expect(needsOnDemandExport("onnx", [true, true])).toBe(false);
    expect(needsOnDemandExport("onnx", [true, false])).toBe(true);
    expect(needsOnDemandExport("tensorrt", [null])).toBe(true);
  });
});

describe("planOnDemandExport", () => {
  it("exports a top-down pair as one bundle", () => {
    const plan = planOnDemandExport(
      [
        { path: "/p/models/c", headKey: "centroid" },
        { path: "/p/models/ci", headKey: "centered_instance" },
      ],
      "onnx",
      "fp16",
    );
    if ("problem" in plan) throw new Error(plan.problem);
    expect(plan.jobs.map((j) => j.outputDir)).toEqual(["/p/models/exported/c+ci.onnx"]);
    expect(plan.jobs[0].modelPaths).toEqual(["/p/models/c", "/p/models/ci"]);
  });

  it("exports a detector and its crop model separately", () => {
    const plan = planOnDemandExport(
      [
        { path: "/p/models/det", headKey: "bbox_detr" },
        { path: "/p/models/ci", headKey: "centered_instance" },
      ],
      "tensorrt",
      "fp16",
    );
    if ("problem" in plan) throw new Error(plan.problem);
    expect(plan.jobs.length).toBe(2);
  });

  it("says why a detector + identity crop model can't be exported", () => {
    const plan = planOnDemandExport(
      [
        { path: "/p/models/det", headKey: "bbox_centernet" },
        { path: "/p/models/mc", headKey: "multi_class_topdown" },
      ],
      "onnx",
      "fp16",
    );
    expect("problem" in plan).toBe(true);
  });
});

describe("exportIsFresh", () => {
  it("reuses an export with metadata that is newer than every checkpoint", () => {
    expect(exportIsFresh([{ hasMetadata: true, mtimeMs: 200 }], 100)).toBe(true);
  });
  it("exports again when a checkpoint is newer, or the metadata is missing", () => {
    expect(exportIsFresh([{ hasMetadata: true, mtimeMs: 50 }], 100)).toBe(false);
    expect(exportIsFresh([{ hasMetadata: false, mtimeMs: 200 }], 100)).toBe(false);
    expect(exportIsFresh([], 0)).toBe(false);
  });
});
