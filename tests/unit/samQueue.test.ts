/**
 * The SAM mask queue, micro-sam style: boxes wait until Segment sends them as
 * a batch, batches run one after another while the user keeps drawing, and
 * each mask lands on its own box's frame whenever the backend answers. A
 * stand-in backend, answered by hand, plays SAM.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import { Labels, LabeledFrame, Skeleton, Video, UserBoundingBox, PredictedSegmentationMask } from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands/CommandContext";
import { useAppStore } from "@/stores/appStore";
import { classifyDirty } from "@/lib/autosaveDirty";
import { bboxCaption, type RenderedBbox } from "@/canvas/BboxRenderer";
import { SAM_NO_WEBGPU } from "@/lib/sam/samMask";
import {
  enqueueSamBox,
  resetSamQueue,
  runSamQueue,
  samQueueIdle,
  setSamBackend,
  useSamQueueStore,
  type SamRequest,
  type SamResult,
} from "@/lib/sam/samQueue";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

const H = 40;
const W = 50;

/** A frame image stand-in (the queue only reads its size). */
const image = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) } as unknown as ImageData;

/** A mask filling the request's box (source grid, offset 0). */
function maskFor(req: SamRequest): SamResult {
  const mask = new Uint8Array(H * W);
  const [x1, y1, x2, y2] = req.extent.map(Math.round);
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) mask[y * W + x] = 1;
  return { mask, height: H, width: W, score: 0.9, offset: [0, 0] };
}

/** A backend whose batches the test answers by hand. */
function manualBackend(needsImage = true) {
  const batches: {
    requests: readonly SamRequest[];
    answer: (i: number, r: SamResult | null) => void;
    done: () => void;
    fail: (e: Error) => void;
  }[] = [];
  setSamBackend({
    label: "stand-in",
    needsImage,
    run: (requests, onResult) =>
      new Promise<void>((resolve, reject) => {
        batches.push({ requests, answer: onResult, done: resolve, fail: reject });
      }),
  });
  /** Let the queue reach the backend. */
  const settle = () => new Promise((r) => setTimeout(r, 0));
  /** Answer every request of batch `b` with a mask filling its box, and finish it. */
  const answerAll = (b: number) => {
    batches[b].requests.forEach((req, i) => batches[b].answer(i, maskFor(req)));
    batches[b].done();
  };
  return { batches, settle, answerAll };
}

function setup() {
  const sk = new Skeleton({ nodes: ["a"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, H, W, 3] }, openBackend: false });
  const boxA = new UserBoundingBox({ x1: 5, y1: 5, x2: 15, y2: 15, name: "a" });
  const boxB = new UserBoundingBox({ x1: 20, y1: 10, x2: 30, y2: 20, category: "mouse" });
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
    resetSamQueue();
    useAppStore.setState(useAppStore.getInitialState());
    commandContext.reset();
  });

  it("holds boxes until Segment, sends them as one batch, and lands each mask on its own frame", async () => {
    const { video, f0, f1, boxA, boxB, where } = setup();
    const { batches, settle, answerAll } = manualBackend();
    expect(enqueueSamBox(boxA, where(0))).toBe(true);
    expect(enqueueSamBox(boxB, where(1))).toBe(true);
    await settle();
    expect(batches).toHaveLength(0); // nothing sent yet
    expect([...useSamQueueStore.getState().queued]).toEqual([boxA, boxB]);
    expect([...useSamQueueStore.getState().pending]).toEqual([boxA, boxB]);

    expect(runSamQueue()).toBe(2);
    await settle();
    expect(batches).toHaveLength(1);
    expect(batches[0].requests.map((r) => r.extent)).toEqual([[5, 5, 15, 15], [20, 10, 30, 20]]);
    expect(batches[0].requests[1].category).toBe("mouse");
    expect(useSamQueueStore.getState().queued.size).toBe(0);
    expect([...useSamQueueStore.getState().running]).toEqual([boxA, boxB]);
    expect(useSamQueueStore.getState().batch).toMatchObject({ boxes: 2, frames: 2, backend: "stand-in" });

    // The user moves on to another frame while SAM works.
    useAppStore.getState().setFrameIdx(7);
    useAppStore.getState().setLabeledFrame(null);
    answerAll(0);
    await samQueueIdle();

    expect(f0.masks).toHaveLength(1);
    expect(f1.masks).toHaveLength(1);
    expect(f0.masks[0]).toBeInstanceOf(PredictedSegmentationMask);
    expect(f0.masks[0].area).toBe(100);
    expect(f0.masks[0].name).toBe("a"); // the box's name
    expect(f1.masks[0].name).toBe("mouse 1"); // no box name: the category's next instance
    expect(useSamQueueStore.getState().pending.size).toBe(0);
    expect(useSamQueueStore.getState().batch).toBeNull();
    expect(useAppStore.getState().frameIdx).toBe(7); // the view didn't move

    // Each landing is its own undo step, on its own frame: undo goes there.
    expect(commandContext.undo()).toBe(true);
    expect(f1.masks).toHaveLength(0);
    expect(useAppStore.getState().frameIdx).toBe(1);
    expect(useAppStore.getState().video).toBe(video);
    expect(f0.masks).toHaveLength(1);
  });

  it("boxes drawn while a batch runs queue for the next batch, which waits its turn", async () => {
    const { f0, f1, boxA, boxB, where } = setup();
    const { batches, settle, answerAll } = manualBackend();
    enqueueSamBox(boxA, where(0));
    runSamQueue();
    await settle();
    enqueueSamBox(boxB, where(1));
    expect([...useSamQueueStore.getState().queued]).toEqual([boxB]);
    runSamQueue();
    await settle();
    expect(batches).toHaveLength(1); // one batch at a time
    expect(useSamQueueStore.getState().waitingBatches).toBe(1);
    answerAll(0);
    await settle();
    expect(batches).toHaveLength(2);
    answerAll(1);
    await samQueueIdle();
    expect([f0.masks.length, f1.masks.length]).toEqual([1, 1]);
  });

  it("Segment as I draw sends each box right away", async () => {
    const { boxA, where } = setup();
    const { batches, settle } = manualBackend();
    useAppStore.getState().set("samAutoRun", true);
    enqueueSamBox(boxA, where(0));
    await settle();
    expect(batches).toHaveLength(1);
    expect(batches[0].requests).toHaveLength(1);
  });

  it("drops a box deleted before Segment, and sends a moved one with its new extent", async () => {
    const { f0, f1, boxA, boxB, where } = setup();
    const { batches, settle } = manualBackend();
    enqueueSamBox(boxA, where(0));
    enqueueSamBox(boxB, where(1));
    f1.bboxes.splice(0, 1);
    boxA.x2 = 25;
    runSamQueue();
    await settle();
    expect(batches[0].requests.map((r) => r.extent)).toEqual([[5, 5, 25, 15]]);
    expect(f0.bboxes).toHaveLength(1);
  });

  it("marks the box's frame dirty for the incremental autosave, not the one on screen", () => {
    const { video } = setup();
    useAppStore.getState().setFrameIdx(7);
    const snap = commandContext.takeFrameSnapshot("SegmentBoxWithSAM", video, 1);
    expect(classifyDirty(snap)).toEqual({ kind: "frames", frames: [{ video, frameIdx: 1 }] });
  });

  it("drops the result for a box deleted while SAM worked", async () => {
    const { f0, boxA, where } = setup();
    const { settle, answerAll } = manualBackend();
    enqueueSamBox(boxA, where(0));
    runSamQueue();
    await settle();
    f0.bboxes.splice(0, 1);
    answerAll(0);
    await samQueueIdle();
    expect(f0.masks).toHaveLength(0);
    expect(useSamQueueStore.getState().pending.size).toBe(0);
  });

  it("queues again a box resized while SAM worked, with its new extent", async () => {
    const { f0, boxA, where } = setup();
    const { batches, settle, answerAll } = manualBackend();
    enqueueSamBox(boxA, where(0));
    runSamQueue();
    await settle();
    boxA.x2 = 25;
    answerAll(0);
    await samQueueIdle();
    expect(f0.masks).toHaveLength(0);
    expect(useSamQueueStore.getState().queued.has(boxA)).toBe(true);
    runSamQueue();
    await settle();
    expect(batches[1].requests[0].extent).toEqual([5, 5, 25, 15]);
    answerAll(1);
    await samQueueIdle();
    expect(f0.masks).toHaveLength(1);
    expect(f0.masks[0].area).toBe(200);
  });

  it("finds the box again by its extent after an undo replaced it with a copy", async () => {
    const { f0, boxA, where } = setup();
    const { settle, answerAll } = manualBackend();
    enqueueSamBox(boxA, where(0));
    runSamQueue();
    await settle();
    f0.bboxes[0] = new UserBoundingBox({ x1: 5, y1: 5, x2: 15, y2: 15, name: "a" });
    answerAll(0);
    await samQueueIdle();
    expect(f0.masks).toHaveLength(1);
  });

  it("a batch that can't run reports why; the queue goes on", async () => {
    const { f0, boxA, where } = setup();
    const { batches, settle } = manualBackend();
    enqueueSamBox(boxA, where(0));
    runSamQueue();
    await settle();
    batches[0].fail(new Error("SAM waits for inference to finish"));
    await samQueueIdle();
    expect(useSamQueueStore.getState().lastError).toBe("SAM waits for inference to finish");
    expect(useSamQueueStore.getState().pending.size).toBe(0);
    expect(f0.masks).toHaveLength(0);
  });

  it("without WebGPU, stops: clears the queue and turns off SAM for new boxes", async () => {
    const { f0, f1, boxA, boxB, where } = setup();
    const { batches, settle } = manualBackend();
    useAppStore.getState().set("samForBoxes", true);
    enqueueSamBox(boxA, where(0));
    runSamQueue();
    await settle();
    enqueueSamBox(boxB, where(1));
    batches[0].fail(new Error(SAM_NO_WEBGPU));
    await samQueueIdle();
    expect(f0.masks).toHaveLength(0);
    expect(f1.masks).toHaveLength(0);
    expect(useSamQueueStore.getState().pending.size).toBe(0);
    expect(useAppStore.getState().samForBoxes).toBe(false);
  });

  it("refuses a box outside the frame image (for a backend that needs the pixels)", () => {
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
  it("tags a waiting box queued, then segmenting…, shown even with labels off", () => {
    expect(bboxCaption({ ...base, isPending: true })).toBe("fly · queued");
    expect(bboxCaption({ ...base, isPending: true, isSegmenting: true })).toBe("fly · segmenting…");
    expect(bboxCaption({ ...base, isPending: true }, false)).toBe("queued");
    expect(bboxCaption({ ...base }, false)).toBeNull();
    expect(bboxCaption({ ...base })).toBe("fly");
  });
});
