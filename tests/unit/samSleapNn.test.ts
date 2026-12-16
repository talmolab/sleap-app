/**
 * SAM through sleap-nn: the batch's job file (just the frames with boxes, each
 * box named after its place in the batch), the command line, reading the masks
 * back by those names, the failure messages, and one whole run with stand-ins
 * for the desktop (the job file and sleap-nn's output go through real SLP bytes).
 */
import { describe, it, expect, vi } from "../bun-test";
import {
  Labels,
  LabeledFrame,
  PredictedSegmentationMask,
  Video,
  encodeRle,
  loadSlp,
  saveSlpToBytes,
} from "@talmolab/sleap-io.js";
import { buildSamArgs } from "@/platform/samArgs";
import {
  SAM_JOB_NAME,
  buildSamJobLabels,
  samJobFailure,
  samResultsFromOutput,
  sleapNnSamBackend,
  type SleapNnSamDeps,
} from "@/lib/sam/sleapNnSamBackend";
import type { SamRequest, SamResult } from "@/lib/sam/samQueue";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

const H = 40;
const W = 50;

function requests(): { video: Video; other: Video; reqs: SamRequest[] } {
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [20, H, W, 3] }, openBackend: false });
  const other = new Video({ filename: "/v/other.mp4", backendMetadata: { shape: [20, H, W, 3] }, openBackend: false });
  const req = (v: Video, frameIdx: number, extent: [number, number, number, number], category = ""): SamRequest => ({
    video: v,
    frameIdx,
    extent,
    frameKey: `${frameIdx}`,
    image: null,
    offset: [0, 0],
    category,
  });
  return {
    video,
    other,
    reqs: [req(video, 3, [5, 5, 15, 15], "mouse"), req(other, 0, [1, 2, 11, 12]), req(video, 3, [20, 10, 30, 20], "mouse")],
  };
}

/** A full-frame predicted mask filling `extent`, named for request `i`. */
function samMask(i: number, extent: number[], score = 0.9): PredictedSegmentationMask {
  const raster = new Uint8Array(H * W);
  const [x1, y1, x2, y2] = extent;
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) raster[y * W + x] = 1;
  return new PredictedSegmentationMask({ rleCounts: encodeRle(raster, H, W), height: H, width: W, score, name: `${SAM_JOB_NAME}${i}`, source: "sam3" });
}

describe("SAM batch job for sleap-nn", () => {
  it("builds a job file with just the frames that have boxes, each box named after its request", () => {
    const { video, other, reqs } = requests();
    const job = buildSamJobLabels(reqs);
    expect(job.videos).toEqual([video, other]);
    expect(job.labeledFrames.map((lf) => [job.videos.indexOf(lf.video), lf.frameIdx, lf.bboxes.length])).toEqual([
      [0, 3, 2],
      [1, 0, 1],
    ]);
    const boxes = job.labeledFrames.flatMap((lf) => lf.bboxes);
    expect(boxes.map((b) => b.name)).toEqual([`${SAM_JOB_NAME}0`, `${SAM_JOB_NAME}2`, `${SAM_JOB_NAME}1`]);
    expect(boxes.map((b) => [b.x1, b.y1, b.x2, b.y2])).toEqual([
      [5, 5, 15, 15],
      [20, 10, 30, 20],
      [1, 2, 11, 12],
    ]);
    expect(boxes[0].category).toBe("mouse");
  });

  it("runs sleap-nn predict with the SAM3 ONNX backend and the boxes prompt mode", () => {
    expect(buildSamArgs({ inputPath: "/t/in.slp", outputPath: "/t/out.slp" })).toEqual([
      "predict",
      "--data_path",
      "/t/in.slp",
      "--mask_backend",
      "sam3-onnx",
      "--sam_prompt_mode",
      "boxes",
      "--slp_version",
      "v3",
      "--output_path",
      "/t/out.slp",
    ]);
  });

  it("reads masks back by their names, skipping masks that aren't the job's", () => {
    const { video } = requests();
    const lf = new LabeledFrame({ video, frameIdx: 3 });
    const foreign = samMask(0, [0, 0, 5, 5]);
    foreign.name = "something else";
    lf.masks.push(samMask(2, [20, 10, 30, 20], 0.7), samMask(0, [5, 5, 15, 15]), foreign);
    const results = samResultsFromOutput(new Labels({ videos: [video], skeletons: [], labeledFrames: [lf] }));
    expect([...results.keys()].sort()).toEqual([0, 2]);
    const r0 = results.get(0)!;
    expect([r0.height, r0.width, r0.offset]).toEqual([H, W, [0, 0]]);
    expect(r0.mask.reduce((a, b) => a + b, 0)).toBe(100);
    expect(results.get(2)!.score).toBeCloseTo(0.7);
  });

  it("explains a failed run", () => {
    expect(samJobFailure(["Error: Invalid value for '--mask_backend': 'sam3-onnx' is not one of 'sam', 'sam3'."])).toContain("newer sleap-nn");
    expect(samJobFailure(["ModuleNotFoundError: No module named 'onnxruntime'"])).toContain("sam3-onnx extra");
    expect(samJobFailure(["  10%|█", "RuntimeError: out of memory"])).toBe("sleap-nn couldn't segment the boxes: RuntimeError: out of memory");
    expect(samJobFailure([])).toBe("sleap-nn couldn't segment the boxes.");
  });

  it("runs one batch end to end: writes the job, runs sleap-nn, hands each mask to its request", async () => {
    const { video, reqs } = requests();
    const files = new Map<string, Uint8Array>();
    const removed: string[] = [];
    let args: string[] = [];
    const deps: SleapNnSamDeps = {
      tempPath: async (name) => `/tmp/${name}`,
      writeFile: async (p, b) => void files.set(p, b),
      readFile: async (p) => files.get(p)!,
      remove: async (p) => void removed.push(p),
      busy: () => null,
      async run(a, onLine) {
        args = a;
        onLine("sleap-nn: segmenting");
        // Play sleap-nn: read the job, write a mask for each box but the second.
        const input = await loadSlp(files.get(a[2])!, { openVideos: false, format3: "edit" });
        const out = new LabeledFrame({ video, frameIdx: 3 });
        for (const b of input.labeledFrames.flatMap((lf) => lf.bboxes)) {
          const i = Number(b.name.slice(SAM_JOB_NAME.length));
          if (i !== 1) out.masks.push(samMask(i, [b.x1, b.y1, b.x2, b.y2]));
        }
        files.set(a[a.length - 1], await saveSlpToBytes(new Labels({ videos: [video], skeletons: [], labeledFrames: [out] })));
        return true;
      },
    };
    const got: [number, SamResult | null][] = [];
    await sleapNnSamBackend(deps).run(reqs, (i, r) => got.push([i, r]));

    expect(args[0]).toBe("predict");
    expect(args).toContain("sam3-onnx");
    expect(got.map(([i, r]) => [i, r ? r.mask.reduce((a, b) => a + b, 0) : null])).toEqual([
      [0, 100],
      [1, null],
      [2, 100],
    ]);
    // The temp files are removed.
    expect(removed.sort()).toEqual([args[2], args[args.length - 1]].sort());
  });

  it("refuses to start while sleap-nn is busy, and reports a failed run", async () => {
    const { reqs } = requests();
    const deps: SleapNnSamDeps = {
      tempPath: async (name) => `/tmp/${name}`,
      writeFile: async () => {},
      readFile: async () => new Uint8Array(),
      remove: async () => {},
      busy: () => "SAM waits for training to finish",
      run: async () => true,
    };
    await expect(sleapNnSamBackend(deps).run(reqs, () => {})).rejects.toThrow("SAM waits for training to finish");
    deps.busy = () => null;
    deps.run = async (_a, onLine) => {
      onLine("No module named 'onnxruntime'");
      return false;
    };
    await expect(sleapNnSamBackend(deps).run(reqs, () => {})).rejects.toThrow(/sam3-onnx extra/);
  });
});
