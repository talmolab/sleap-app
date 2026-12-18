/**
 * Fixes from a walkthrough of the segmentation workflow (#155):
 * - one category for new boxes and masks, whichever picker sets it, and boxes
 *   already queued for SAM with no category take the one picked after them;
 * - Accept / Delete Predicted Masks across all frames;
 * - a box moved or resized after its SAM mask landed (still in review) gets a
 *   fresh mask in place of the old one.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Labels,
  LabeledFrame,
  PredictedSegmentationMask,
  Skeleton,
  UserBoundingBox,
  UserSegmentationMask,
  Video,
  encodeRle,
} from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands/CommandContext";
import { SetBboxGeometry } from "@/commands/bboxCommands";
import { AcceptPredictedMasks, DeletePredictedMasks, ReviewSamMasks } from "@/commands/maskCommands";
import { useAppStore } from "@/stores/appStore";
import { pickNewCategory, setNewCategory } from "@/lib/newCategory";
import { markSamMaskEdited } from "@/lib/sam/samEdits";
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
import { resegmentMovedBox } from "@/lib/sam/segmentBox";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

const H = 40;
const W = 50;

/** A mask filling the request's box. */
function maskFor(req: SamRequest): SamResult {
  const mask = new Uint8Array(H * W);
  const [x1, y1, x2, y2] = req.extent.map(Math.round);
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) mask[y * W + x] = 1;
  return { mask, height: H, width: W, score: 0.9, offset: [0, 0] };
}

/** A backend that reads frames itself (as sleap-nn does) and answers every box at once. */
function autoBackend() {
  const requests: SamRequest[] = [];
  setSamBackend({
    label: "stand-in",
    needsImage: false,
    run: async (reqs, onResult) => {
      requests.push(...reqs);
      reqs.forEach((r, i) => onResult(i, maskFor(r)));
    },
  });
  return requests;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const sk = new Skeleton({ nodes: ["a"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, H, W, 3] }, openBackend: false });
  const boxA = new UserBoundingBox({ x1: 5, y1: 5, x2: 15, y2: 15 });
  const boxB = new UserBoundingBox({ x1: 20, y1: 10, x2: 30, y2: 20, category: "fly" });
  const boxC = new UserBoundingBox({ x1: 2, y1: 2, x2: 12, y2: 12 });
  const f0 = new LabeledFrame({ video, frameIdx: 0 });
  const f1 = new LabeledFrame({ video, frameIdx: 1 });
  f0.bboxes.push(boxA, boxB);
  f1.bboxes.push(boxC);
  const labels = new Labels({ labeledFrames: [f0, f1], skeletons: [sk], videos: [video] });
  const store = useAppStore.getState();
  store.setLabels(labels, "t.slp");
  store.setVideo(video);
  store.setFrameIdx(0);
  store.setLabeledFrame(f0);
  const where = (frameIdx: number) => ({ video, frameIdx, frameKey: `${frameIdx}`, image: null, offset: [0, 0] as [number, number] });
  return { labels, video, f0, f1, boxA, boxB, boxC, where };
}

/** A predicted mask with `score`, filling a 4x4 square. */
function predMask(score: number, extra: Partial<{ category: string; name: string }> = {}) {
  const raster = new Uint8Array(H * W);
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) raster[y * W + x] = 1;
  return new PredictedSegmentationMask({ rleCounts: encodeRle(raster, H, W), height: H, width: W, score, ...extra });
}

beforeEach(() => {
  resetSamQueue();
  useAppStore.setState(useAppStore.getInitialState());
  commandContext.reset();
});

describe("one category for new boxes and masks", () => {
  it("every picker sets both settings, so they never disagree", () => {
    setNewCategory("mouse");
    expect(useAppStore.getState().maskCategory).toBe("mouse");
    expect(useAppStore.getState().defaultBboxCategory).toBe("mouse");
    setNewCategory("");
    expect(useAppStore.getState().maskCategory).toBe("");
    expect(useAppStore.getState().defaultBboxCategory).toBeNull();
  });

  it("boxes queued with no category take the one picked after them, in one undo step", async () => {
    const { boxA, boxB, boxC, where } = setup();
    autoBackend();
    enqueueSamBox(boxA, where(0));
    enqueueSamBox(boxB, where(0));
    enqueueSamBox(boxC, where(1));

    await pickNewCategory("mouse");
    expect(boxA.category).toBe("mouse");
    expect(boxC.category).toBe("mouse"); // on another frame too
    expect(boxB.category).toBe("fly"); // a category already set is kept

    // Their masks come back with it, named as its instances.
    runSamQueue();
    await settle();
    await samQueueIdle();
    const f0 = useAppStore.getState().labels!.labeledFrames[0];
    expect(f0.masks.map((m) => m.name)).toEqual(["mouse 1", "fly 1"]);

    // The category change is undone in one step (after the two mask landings on frame 0 and the one on frame 1).
    commandContext.undo();
    commandContext.undo();
    commandContext.undo();
    commandContext.undo();
    const lfs = useAppStore.getState().labels!.labeledFrames;
    expect(lfs[0].bboxes.map((b) => b.category ?? "")).toEqual(["", "fly"]);
    expect(lfs[1].bboxes[0].category ?? "").toBe("");
  });

  it("boxes already sent to SAM keep their category", async () => {
    const { boxA, where } = setup();
    autoBackend();
    enqueueSamBox(boxA, where(0));
    runSamQueue();
    await pickNewCategory("mouse");
    expect(boxA.category ?? "").toBe("");
    await samQueueIdle();
  });
});

describe("Accept / Delete Predicted Masks", () => {
  function withMasks() {
    const s = setup();
    s.f0.masks.push(predMask(0.9, { category: "mouse" }), predMask(0.2));
    s.f1.masks.push(predMask(0.6), new UserSegmentationMask({ rleCounts: predMask(1).rleCounts, height: H, width: W }));
    return s;
  }

  it("accepts predicted masks at or above the score on every frame, naming them, in one undo step", async () => {
    const { f0, f1 } = withMasks();
    await commandContext.execute(AcceptPredictedMasks, { minScore: 0.5 });
    expect(f0.masks.map((m) => m instanceof PredictedSegmentationMask)).toEqual([false, true]);
    expect(f0.masks[0].name).toBe("mouse 1");
    expect(f1.masks.every((m) => !(m instanceof PredictedSegmentationMask))).toBe(true);

    commandContext.undo();
    const lfs = useAppStore.getState().labels!.labeledFrames;
    expect(lfs[0].masks.filter((m) => m instanceof PredictedSegmentationMask)).toHaveLength(2);
    expect(lfs[1].masks.filter((m) => m instanceof PredictedSegmentationMask)).toHaveLength(1);
  });

  it("deletes predicted masks below the score, or all of them, keeping user masks", async () => {
    const { f0, f1 } = withMasks();
    await commandContext.execute(DeletePredictedMasks, { maxScore: 0.5 });
    expect(f0.masks.map((m) => (m as PredictedSegmentationMask).score)).toEqual([0.9]);
    expect(f1.masks).toHaveLength(2);

    await commandContext.execute(DeletePredictedMasks, {});
    expect(f0.masks).toHaveLength(0);
    expect(f1.masks).toHaveLength(1);
    expect(f1.masks[0]).toBeInstanceOf(UserSegmentationMask);
  });
});

describe("a box changed after its SAM mask landed", () => {
  /** Segment boxA on frame 0 and return its mask. */
  async function segmentA(s: ReturnType<typeof setup>) {
    enqueueSamBox(s.boxA, s.where(0));
    runSamQueue();
    await settle();
    await samQueueIdle();
    return s.f0.masks[0];
  }

  /** Move boxA to x 25..35 the way the canvas does, then react as the canvas does. */
  async function moveA(s: ReturnType<typeof setup>) {
    await commandContext.execute(SetBboxGeometry, { index: 0, x1: 25, y1: 5, x2: 35, y2: 15 });
    return resegmentMovedBox(s.boxA);
  }

  it("is queued again, and the new mask replaces the old one, keeping a name given in review", async () => {
    const s = setup();
    const requests = autoBackend();
    const first = await segmentA(s);
    expect(first.area).toBe(100);
    first.name = "left mouse";

    expect(await moveA(s)).toBe(true);
    expect(useSamQueueStore.getState().queued.has(s.boxA)).toBe(true); // waits for Segment
    runSamQueue();
    await settle();
    await samQueueIdle();

    expect(requests.at(-1)?.extent).toEqual([25, 5, 35, 15]);
    expect(s.f0.masks).toHaveLength(1);
    expect(s.f0.masks[0]).not.toBe(first);
    expect(s.f0.masks[0].name).toBe("left mouse");
    expect(s.f0.masks[0].bbox?.x).toBe(25);

    // One undo brings the old mask back.
    commandContext.undo();
    const lf = useAppStore.getState().labels!.labeledFrames[0];
    expect(lf.masks).toHaveLength(1);
    expect(lf.masks[0].bbox?.x).toBe(5);
  });

  it("leaves a mask that was accepted or corrected alone", async () => {
    const s = setup();
    autoBackend();
    const first = await segmentA(s);
    markSamMaskEdited(first);
    expect(await moveA(s)).toBe(false);

    const s2 = setup();
    resetSamQueue();
    autoBackend();
    await segmentA(s2);
    await commandContext.execute(ReviewSamMasks, { accept: [0] });
    expect(await moveA(s2)).toBe(false);
    expect(useSamQueueStore.getState().pending.size).toBe(0);
  });
});
