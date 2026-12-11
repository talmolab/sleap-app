/**
 * Box tools hand the open project to sleap-nn through the job copy
 * (lib/jobLabelsFile.ts): sleap-nn < 0.4.0a5 can't read the app's SLP 3.0
 * files, so it gets the job's 2.x copy instead, deleted when the job ends.
 * Here: nvfp4 export calibration files (picked in the dialog; the open
 * project is one of them). Detect Boxes and Evaluate Box Predictions
 * make the same `jobLabelsPath` call; their dialogs need the desktop runtime.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";

const exported: { quant?: { calibration?: string[] } }[] = [];
const released: string[] = [];

vi.mock("@/lib/jobLabelsFile", () => ({
  createJobLabelsCopy: () => ({
    path: async () => "/cache/job-copies/sleap-job-inference.slp",
    release: async () => void released.push("released"),
  }),
  // As the real one: the copy only for the project file (here, with an old sleap-nn).
  jobLabelsPath: async (p: string, copy: { path(): Promise<string> }) => (p === "/p/project.slp" ? copy.path() : p),
}));
vi.mock("@/platform/backend", () => ({
  runExport: async (job: { quant?: { calibration?: string[] } }) => {
    exported.push(job);
    return { success: true };
  },
}));

describe("export calibration and the SLP 3.0 job copy", () => {
  beforeEach(() => {
    exported.length = 0;
    released.length = 0;
  });

  it("nvfp4 calibrates on the job's copy of the project, then deletes it", async () => {
    const { useExportStore } = await import("@/stores/exportStore");
    useExportStore.getState().openExport(["/m/run.centered_instance"]);
    useExportStore.getState().setHead("/m/run.centered_instance", "centered_instance");
    await useExportStore.getState().startExport({ format: "tensorrt", precision: "nvfp4", quant: { calibration: ["/p/project.slp", "/p/heldout.slp"] } });
    expect(exported).toHaveLength(1);
    // Only the open project is swapped for the copy; other picked files pass through.
    expect(exported[0].quant?.calibration).toEqual(["/cache/job-copies/sleap-job-inference.slp", "/p/heldout.slp"]);
    expect(released).toEqual(["released"]);
    expect(useExportStore.getState().status).toBe("done");
  });

  it("without calibration, no copy is made", async () => {
    const { useExportStore } = await import("@/stores/exportStore");
    useExportStore.getState().openExport(["/m/run.centered_instance"]);
    useExportStore.getState().setHead("/m/run.centered_instance", "centered_instance");
    await useExportStore.getState().startExport({ format: "onnx", precision: "fp16" });
    expect(exported).toHaveLength(1);
    expect(exported[0].quant?.calibration ?? []).toEqual([]);
    expect(released).toEqual([]);
  });
});
