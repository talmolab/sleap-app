/**
 * SAM box → mask: the pure helpers that turn SAM's output into a raster
 * (coordinate scaling, best-mask choice, tensor slicing) and the
 * SegmentBoxWithSAM command that adds the mask, paired with its box. The model
 * itself (Transformers.js in a worker) is not run here.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Labels,
  LabeledFrame,
  Instance,
  Video,
  Skeleton,
  Track,
  UserBoundingBox,
  PredictedSegmentationMask,
} from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import { SegmentBoxWithSAM } from "@/commands/maskCommands";
import { useAppStore } from "@/stores/appStore";
import { classifyDirty } from "@/lib/autosaveDirty";
import {
  bestMaskIndex,
  boxToModel,
  clampBox,
  extractMask,
  maskArea,
  SAM_NO_WEBGPU,
  samFailureMessage,
  unpackSize,
} from "@/lib/sam/samMask";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

describe("SAM output helpers", () => {
  it("unpackSize reads [h, w] from a nested, flat or tensor-like size", () => {
    expect(unpackSize([[480, 640]])).toEqual([480, 640]);
    expect(unpackSize([480, 640])).toEqual([480, 640]);
    expect(unpackSize({ data: new BigInt64Array([480n, 640n]) })).toEqual([480, 640]);
    expect(unpackSize({ tolist: () => [[480, 640]] })).toEqual([480, 640]);
    expect(() => unpackSize("nope")).toThrow();
    expect(() => unpackSize([0, 640])).toThrow();
  });

  it("boxToModel scales each axis by its own resize factor", () => {
    // A 480x640 frame resized to 768x1024.
    expect(boxToModel([10, 20, 110, 220], [480, 640], [768, 1024])).toEqual([16, 32, 176, 352]);
  });

  it("clampBox orders corners, clips to the frame, and drops boxes off it", () => {
    expect(clampBox([60, 50, -5, 10], 50, 40)).toEqual([0, 10, 50, 40]);
    expect(clampBox([60, 50, 70, 55], 50, 40)).toBeNull();
    expect(clampBox([10, 10, 10.5, 20], 50, 40)).toBeNull();
  });

  it("bestMaskIndex picks the highest predicted IoU", () => {
    expect(bestMaskIndex([0.2, 0.9, 0.5])).toBe(1);
    expect(bestMaskIndex(new Float32Array([0.7]))).toBe(0);
    expect(bestMaskIndex(null)).toBe(0);
  });

  it("extractMask slices the chosen mask out of [1, 1, n, h, w] and [n, h, w]", () => {
    // Three 2x3 masks; mask 1 has its middle column set.
    const h = 2;
    const w = 3;
    const data = new Uint8Array(3 * h * w);
    data[h * w + 1] = 1;
    data[h * w + 4] = 1;
    for (const dims of [[1, 1, 3, h, w], [1, 3, h, w], [3, h, w]]) {
      const r = extractMask(data, dims, 1);
      expect([r.height, r.width]).toEqual([h, w]);
      expect(Array.from(r.mask)).toEqual([0, 1, 0, 0, 1, 0]);
    }
    // Booleans, as post_process_masks gives them.
    const bools = Array.from(data, (v) => v === 1);
    expect(maskArea(extractMask(bools, [3, h, w], 1).mask)).toBe(2);
    expect(() => extractMask(data, [3, h, w], 3)).toThrow();
    expect(() => extractMask(data, [h, w], 0)).toThrow();
  });
});

describe("SegmentBoxWithSAM", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });

  function setup() {
    const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
    const video = new Video({
      filename: "/v/main.mp4",
      backendMetadata: { shape: [10, 40, 50, 3] },
      openBackend: false,
    });
    const track = new Track("A");
    const inst = Instance.fromArray([[10, 10], [20, 20]], sk);
    const box = new UserBoundingBox({ x1: 5, y1: 5, x2: 25, y2: 25, instance: inst, track, category: "mouse", name: "m1" });
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
    lf.bboxes.push(box);
    const labels = new Labels({ labeledFrames: [lf], skeletons: [sk], videos: [video], tracks: [track] });
    const store = useAppStore.getState();
    store.setLabels(labels, "t.slp");
    store.setVideo(video);
    store.setFrameIdx(0);
    store.setLabeledFrame(lf);
    return { lf, inst, track, box };
  }

  /** A 40x50 raster with a filled rectangle. */
  function raster(x0: number, y0: number, x1: number, y1: number): Uint8Array {
    const r = new Uint8Array(40 * 50);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) r[y * 50 + x] = 1;
    return r;
  }

  it("adds a predicted mask with SAM's score, paired with the box through its links", async () => {
    const { lf, inst, track, box } = setup();
    await ctx.execute(SegmentBoxWithSAM, { box, raster: raster(5, 5, 25, 25), height: 40, width: 50, offset: [0, 0], score: 0.93 });
    expect(lf.masks).toHaveLength(1);
    const m = lf.masks[0];
    expect(m).toBeInstanceOf(PredictedSegmentationMask);
    expect((m as PredictedSegmentationMask).score).toBeCloseTo(0.93);
    expect(m.area).toBe(400);
    expect(m.instance).toBe(inst);
    expect(m.track).toBe(track);
    expect([m.category, m.name, m.source]).toEqual(["mouse", "m1", "sam3"]);
    expect(useAppStore.getState().selectedMaskIdx).toBe(0);
  });

  it("keeps the crop offset, and is one undo step", async () => {
    const { lf, box } = setup();
    await ctx.execute(SegmentBoxWithSAM, { box, raster: raster(0, 0, 4, 4), height: 40, width: 50, offset: [100, 200], score: 0.5 });
    expect(lf.masks[0].offset).toEqual([100, 200]);
    expect(ctx.undo()).toBe(true);
    expect(lf.masks).toHaveLength(0);
    expect(lf.bboxes).toHaveLength(1);
  });

  it("does nothing for a box no longer on the frame, a wrong-sized raster, or an empty mask", async () => {
    const { lf, box } = setup();
    const other = new UserBoundingBox({ x1: 0, y1: 0, x2: 5, y2: 5 });
    await ctx.execute(SegmentBoxWithSAM, { box: other, raster: raster(0, 0, 4, 4), height: 40, width: 50, score: 0.5 });
    await ctx.execute(SegmentBoxWithSAM, { box, raster: new Uint8Array(10), height: 40, width: 50, score: 0.5 });
    await ctx.execute(SegmentBoxWithSAM, { box, raster: new Uint8Array(40 * 50), height: 40, width: 50, score: 0.5 });
    expect(lf.masks).toHaveLength(0);
  });

  it("is a frame-level edit for the incremental autosave", () => {
    setup();
    expect(classifyDirty(ctx.takeSnapshot("SegmentBoxWithSAM")).kind).toBe("frames");
  });
});

describe("SAM failure messages", () => {
  it("say whether loading or running (on the GPU) failed, keeping the cause", () => {
    expect(samFailureMessage("load", new Error("Could not locate file"))).toBe(
      "SAM couldn't load its model: Could not locate file",
    );
    expect(samFailureMessage("run", new Error("failed to call OrtRun()"))).toBe(
      "SAM couldn't run on the GPU here: failed to call OrtRun()",
    );
    expect(samFailureMessage("run", "plain string")).toBe("SAM couldn't run on the GPU here: plain string");
  });

  it("pass SAM's own messages through, and shorten long causes", () => {
    expect(samFailureMessage("load", new Error(SAM_NO_WEBGPU))).toBe(SAM_NO_WEBGPU);
    const long = samFailureMessage("run", new Error("x".repeat(500)));
    expect(long.length).toBeLessThan(260);
    expect(long.endsWith("…")).toBe(true);
  });
});
