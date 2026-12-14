/**
 * The SAM mask queue: boxes wait for masks without blocking, and each mask
 * lands on its own box's frame whenever the backend answers. A stand-in
 * backend, resolved by hand, plays SAM.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import { Labels, LabeledFrame, Skeleton, Video, UserBoundingBox, PredictedSegmentationMask } from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands/CommandContext";
import { useAppStore } from "@/stores/appStore";
import { classifyDirty } from "@/lib/autosaveDirty";
import { bboxCaption, type RenderedBbox } from "@/canvas/BboxRenderer";
import { SAM_NO_WEBGPU, type SamMaskResult } from "@/lib/sam/samMask";
import {
  clearSamQueue,
  enqueueSamBox,
  samQueueIdle,
  setSamBackend,
  useSamQueueStore,
  type SamRequest,
} from "@/lib/sam/samQueue";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

const H = 40;
const W = 50;

/** A frame image stand-in (the queue only reads its size; the backend gets it as is). */
const image = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) } as unknown as ImageData;

/** A mask filling the request's box. */
function maskFor(req: SamRequest): SamMaskResult {
  const mask = new Uint8Array(H * W);
  const [x1, y1, x2, y2] = req.box.map(Math.round);
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) mask[y * W + x] = 1;
  return { mask, height: H, width: W, score: 0.9 };
}

/** A backend whose answers the test releases one at a time. */
function manualBackend() {
  const calls: { req: SamRequest; resolve: (r: SamMaskResult) => void; reject: (e: Error) => void }[] = [];
  setSamBackend(
    (req) =>
      new Promise<SamMaskResult>((resolve, reject) => {
        calls.push({ req, resolve, reject });
      }),
  );
  /** Let the queue reach the backend. */
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { calls, settle };
}

function setup() {
  const sk = new Skeleton({ nodes: ["a"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, H, W, 3] }, openBackend: false });
  const boxA = new UserBoundingBox({ x1: 5, y1: 5, x2: 15, y2: 15, name: "a" });
  const boxB = new UserBoundingBox({ x1: 20, y1: 10, x2: 30, y2: 20, name: "b" });
  const f0 = new LabeledFrame({ video, frameIdx: 0 });
  const f1 = new LabeledFrame({ video, frameIdx: 1 });
  f0.bboxes.push(boxA);
  f1.bboxes.push(boxB);
  const labels = new Labels({ labeledFrames: [f0, f1], skeletons: [sk], videos: [video] });
  const store = useAppStore.getState();
  store.setLabels(labels, "t.slp");
  store.setVideo(video);
  store.setFrameIdx(0);
  store.setLabeledFrame(f0);
  const where = (frameIdx: number) => ({ video, frameIdx, frameKey: `v:${frameIdx}`, image, offset: [0, 0] as [number, number] });
  return { video, f0, f1, boxA, boxB, where };
}

describe("SAM mask queue", () => {
  beforeEach(() => {
    clearSamQueue();
    useAppStore.setState(useAppStore.getInitialState());
    commandContext.reset();
  });

  it("queues without waiting, shows boxes pending, and lands each mask on its own frame", async () => {
    const { video, f0, f1, boxA, boxB, where } = setup();
    const { calls, settle } = manualBackend();
    expect(enqueueSamBox(boxA, where(0))).toBe(true);
    expect(enqueueSamBox(boxB, where(1))).toBe(true);
    expect([...useSamQueueStore.getState().pending]).toEqual([boxA, boxB]);

    // The user moves on to another frame while SAM works.
    useAppStore.getState().setFrameIdx(7);
    useAppStore.getState().setLabeledFrame(null);
    await settle();
    expect(calls).toHaveLength(1); // one at a time
    calls[0].resolve(maskFor(calls[0].req));
    await settle();
    calls[1].resolve(maskFor(calls[1].req));
    await samQueueIdle();

    expect(f0.masks).toHaveLength(1);
    expect(f1.masks).toHaveLength(1);
    expect(f0.masks[0]).toBeInstanceOf(PredictedSegmentationMask);
    expect(f0.masks[0].area).toBe(100);
    expect(f1.masks[0].name).toBe("b");
    expect(useSamQueueStore.getState().pending.size).toBe(0);
    expect(useAppStore.getState().frameIdx).toBe(7); // the view didn't move

    // Each landing is its own undo step, on its own frame: undo goes there.
    expect(commandContext.undo()).toBe(true);
    expect(f1.masks).toHaveLength(0);
    expect(useAppStore.getState().frameIdx).toBe(1);
    expect(useAppStore.getState().video).toBe(video);
    expect(f0.masks).toHaveLength(1);
  });

  it("marks the box's frame dirty for the incremental autosave, not the one on screen", () => {
    const { video } = setup();
    useAppStore.getState().setFrameIdx(7);
    const snap = commandContext.takeFrameSnapshot("SegmentBoxWithSAM", video, 1);
    expect(classifyDirty(snap)).toEqual({ kind: "frames", frames: [{ video, frameIdx: 1 }] });
  });

  it("drops the result for a box deleted while SAM worked", async () => {
    const { f0, boxA, where } = setup();
    const { calls, settle } = manualBackend();
    enqueueSamBox(boxA, where(0));
    await settle();
    f0.bboxes.splice(0, 1);
    calls[0].resolve(maskFor(calls[0].req));
    await samQueueIdle();
    expect(f0.masks).toHaveLength(0);
    expect(useSamQueueStore.getState().pending.size).toBe(0);
  });

  it("asks again with the new extent for a box resized while SAM worked", async () => {
    const { f0, boxA, where } = setup();
    const { calls, settle } = manualBackend();
    enqueueSamBox(boxA, where(0));
    await settle();
    expect(calls[0].req.box).toEqual([5, 5, 15, 15]);
    boxA.x2 = 25;
    calls[0].resolve(maskFor(calls[0].req));
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1].req.box).toEqual([5, 5, 25, 15]);
    expect(useSamQueueStore.getState().pending.has(boxA)).toBe(true);
    calls[1].resolve(maskFor(calls[1].req));
    await samQueueIdle();
    expect(f0.masks).toHaveLength(1);
    expect(f0.masks[0].area).toBe(200);
  });

  it("finds the box again by its extent after an undo replaced it with a copy", async () => {
    const { f0, boxA, where } = setup();
    const { calls, settle } = manualBackend();
    enqueueSamBox(boxA, where(0));
    await settle();
    f0.bboxes[0] = new UserBoundingBox({ x1: 5, y1: 5, x2: 15, y2: 15, name: "a" });
    calls[0].resolve(maskFor(calls[0].req));
    await samQueueIdle();
    expect(f0.masks).toHaveLength(1);
  });

  it("without WebGPU, stops: clears the queue and turns off SAM for new boxes", async () => {
    const { f0, f1, boxA, boxB, where } = setup();
    const { calls, settle } = manualBackend();
    useAppStore.getState().set("samForBoxes", true);
    enqueueSamBox(boxA, where(0));
    enqueueSamBox(boxB, where(1));
    await settle();
    calls[0].reject(new Error(SAM_NO_WEBGPU));
    await samQueueIdle();
    expect(calls).toHaveLength(1);
    expect(f0.masks).toHaveLength(0);
    expect(f1.masks).toHaveLength(0);
    expect(useSamQueueStore.getState().pending.size).toBe(0);
    expect(useAppStore.getState().samForBoxes).toBe(false);
  });

  it("refuses a box outside the frame image", () => {
    const { where } = setup();
    manualBackend();
    const off = new UserBoundingBox({ x1: 100, y1: 100, x2: 120, y2: 120 });
    expect(enqueueSamBox(off, where(0))).toBe(false);
    expect(useSamQueueStore.getState().pending.size).toBe(0);
  });
});

describe("pending box caption", () => {
  const base: RenderedBbox = {
    index: 0,
    corners: [[0, 0], [1, 0], [1, 1], [0, 1]],
    color: [0, 0, 255],
    isPredicted: false,
    isRotated: false,
    label: "fly",
    isSelected: false,
  };
  it("adds a mask… tag while waiting, shown even with labels off", () => {
    expect(bboxCaption({ ...base, isPending: true })).toBe("fly · mask…");
    expect(bboxCaption({ ...base, isPending: true }, false)).toBe("mask…");
    expect(bboxCaption({ ...base }, false)).toBeNull();
    expect(bboxCaption({ ...base })).toBe("fly");
  });
});
