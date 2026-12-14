/**
 * Accepted predictions stay in their frame, hidden behind their labels, as in
 * PyQt SLEAP, so their scores stay on record: the Suggestions table's Mean
 * Score still shows after accepting.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Instance,
  LabeledFrame,
  Labels,
  PredictedBoundingBox,
  PredictedInstance,
  Skeleton,
  Track,
  UserBoundingBox,
  Video,
  loadSlp,
  saveSlpToBytes,
} from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import { AcceptBbox, AcceptFrameBboxes } from "@/commands/bboxCommands";
import { AddInstancesFromAllPredictions, ConvertPredictionToInstance } from "@/commands/editCommands";
import { useAppStore } from "@/stores/appStore";
import { computeFrameScore } from "@/components/panels/SuggestionsPanel";
import { instancesToShow, unusedPredictions, usedPredictedBoxes, usedPredictions } from "@/lib/usedPredictions";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
const video = new Video({ filename: "/v/m.mp4", backendMetadata: { shape: [10, 200, 200, 1] }, openBackend: false });
const pred = (x: number, score: number, track: Track | null = null) => {
  const p = PredictedInstance.fromArray([[x, x], [x + 10, x + 10]], sk, score);
  p.track = track;
  return p;
};

function load(lf: LabeledFrame) {
  const labels = new Labels({ labeledFrames: [lf], skeletons: [sk], videos: [video] });
  const store = useAppStore.getState();
  store.setLabels(labels, "t.slp");
  store.setVideo(video);
  store.setFrameIdx(lf.frameIdx);
  store.setLabeledFrame(lf);
  return labels;
}

describe("used predictions (PyQt's get_unused_predictions)", () => {
  it("untracked: a prediction a user pose was made from", () => {
    const p = pred(10, 0.9);
    const q = pred(50, 0.4);
    const u = new Instance({ skeleton: sk, points: Instance.fromArray([[10, 10], [20, 20]], sk).points, fromPredicted: p });
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [u, p, q] });
    expect([...usedPredictions(lf)]).toEqual([p]);
    expect(unusedPredictions(lf)).toEqual([q]);
    expect(instancesToShow(lf)).toEqual([u, q]);
  });

  it("tracked: a prediction whose track a user pose has; a lone tracked prediction is unused", () => {
    const a = new Track("a");
    const p = pred(10, 0.9, a);
    const q = pred(50, 0.4, new Track("b"));
    const u = Instance.fromArray([[11, 11], [21, 21]], sk);
    u.track = a;
    expect(unusedPredictions(new LabeledFrame({ video, frameIdx: 0, instances: [q] }))).toEqual([q]);
    expect(unusedPredictions(new LabeledFrame({ video, frameIdx: 0, instances: [u, p, q] }))).toEqual([q]);
  });

  it("boxes: one linked to a used pose, or overlapped by a drawn box", () => {
    const p = pred(10, 0.9);
    const u = new Instance({ skeleton: sk, points: Instance.fromArray([[10, 10], [20, 20]], sk).points, fromPredicted: p });
    const ofPose = new PredictedBoundingBox({ x1: 5, y1: 5, x2: 25, y2: 25, score: 0.9, instance: p });
    const covered = new PredictedBoundingBox({ x1: 100, y1: 100, x2: 140, y2: 140, score: 0.7 });
    const drawn = new UserBoundingBox({ x1: 102, y1: 101, x2: 141, y2: 139 });
    const free = new PredictedBoundingBox({ x1: 160, y1: 160, x2: 190, y2: 190, score: 0.3 });
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [u, p], bboxes: [ofPose, covered, drawn, free] });
    expect([...usedPredictedBoxes(lf)]).toEqual([ofPose, covered]);
  });
});

describe("accepting keeps the predictions' scores", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });

  it("poses: the frame's Mean Score is the same after accepting", async () => {
    const lf = new LabeledFrame({ video, frameIdx: 3, instances: [pred(10, 0.9), pred(50, 0.5)] });
    const labels = load(lf);
    const s = { video, frameIdx: 3 } as never;
    expect(computeFrameScore(s, labels as never)?.mean).toBeCloseTo(0.7);
    await ctx.execute(ConvertPredictionToInstance, { instanceIdx: 0 });
    expect(computeFrameScore(s, labels as never)?.mean).toBeCloseTo(0.7);
    await ctx.execute(AddInstancesFromAllPredictions);
    expect(computeFrameScore(s, labels as never)?.mean).toBeCloseTo(0.7);
    expect(instancesToShow(lf).every((i) => !(i instanceof PredictedInstance))).toBe(true);
  });

  it("boxes: the frame's Mean Score is the same after accepting", async () => {
    const box = (x: number, score: number) => new PredictedBoundingBox({ x1: x, y1: x, x2: x + 30, y2: x + 30, score });
    const lf = new LabeledFrame({ video, frameIdx: 4, bboxes: [box(10, 0.8), box(100, 0.6)] });
    const labels = load(lf);
    const s = { video, frameIdx: 4 } as never;
    await ctx.execute(AcceptBbox, { index: 0 });
    await ctx.execute(AcceptFrameBboxes);
    expect(computeFrameScore(s, labels as never)?.mean).toBeCloseTo(0.7);
    // Two user boxes shown, the two predictions kept behind them.
    expect(lf.bboxes.filter((b) => !usedPredictedBoxes(lf).has(b)).every((b) => b instanceof UserBoundingBox)).toBe(true);
    expect(lf.bboxes).toHaveLength(4);
  });

  it("an accepted pose keeps its prediction (and score) through save and reload", async () => {
    const p = pred(10, 0.83);
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [p] });
    const labels = load(lf);
    await ctx.execute(ConvertPredictionToInstance, { instanceIdx: 0 });
    const back = await loadSlp(await saveSlpToBytes(labels), { openVideos: false });
    const user = back.labeledFrames[0].instances.find((i) => !(i instanceof PredictedInstance)) as Instance;
    expect((user.fromPredicted as PredictedInstance | null)?.score).toBeCloseTo(0.83);
    expect(instancesToShow(back.labeledFrames[0])).toEqual([user]);
  });
});
