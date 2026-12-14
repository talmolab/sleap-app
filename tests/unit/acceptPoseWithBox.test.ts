/**
 * A predicted pose and the predicted box linked to it are one detection:
 * accepting either accepts both, in one undo step. A predicted box linked to a
 * pose that is already a user pose (Detect Boxes' boxes) stays predicted when
 * poses are accepted.
 *
 * The accepted predictions stay in the frame, hidden behind their labels (as
 * in PyQt SLEAP), so most checks look at what is shown: `shown(lf)`.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Instance,
  LabeledFrame,
  Labels,
  PredictedBoundingBox,
  PredictedInstance,
  Skeleton,
  UserBoundingBox,
  Video,
} from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import { AcceptAllBboxes, AcceptBbox, AcceptFrameBboxes } from "@/commands/bboxCommands";
import {
  AddInstancesFromAllPredictions,
  AddInstancesFromAllPredictionsInProject,
  ConvertPredictionToInstance,
} from "@/commands/editCommands";
import { useAppStore } from "@/stores/appStore";
import { instancesToShow, usedPredictedBoxes } from "@/lib/usedPredictions";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

/**
 * Frame 0: a user pose with a detector's predicted box (Detect Boxes), and
 * two predictions, each with its predicted box.
 */
function setup() {
  const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, 480, 640, 3] }, openBackend: false });
  const user = Instance.fromArray([[10, 10], [30, 30]], sk);
  const p1 = PredictedInstance.fromArray([[100, 100], [120, 130]], sk, 0.9);
  const p2 = PredictedInstance.fromArray([[200, 200], [220, 230]], sk, 0.4);
  const box = (x: number, score: number, instance: Instance) =>
    new PredictedBoundingBox({ x1: x - 5, y1: x - 5, x2: x + 35, y2: x + 35, score, instance, category: "mouse", source: "det" });
  const lf = new LabeledFrame({
    video,
    frameIdx: 0,
    instances: [user, p1, p2],
    bboxes: [box(10, 0.8, user), box(100, 0.9, p1), box(200, 0.4, p2)],
  });
  const labels = new Labels({ labeledFrames: [lf], skeletons: [sk], videos: [video] });
  const store = useAppStore.getState();
  store.setLabels(labels, "t.slp");
  store.setVideo(video);
  store.setFrameIdx(0);
  store.setLabeledFrame(lf);
  return { lf, user, p1, p2 };
}

const isUserBox = (b: unknown) => b instanceof UserBoundingBox;
/** What the canvas and panels show: accepted predictions hidden. */
const shown = (lf: LabeledFrame) => {
  const taken = usedPredictedBoxes(lf);
  return { instances: instancesToShow(lf), bboxes: lf.bboxes.filter((b) => !taken.has(b)) };
};
const isUserPose = (i: unknown) => i instanceof Instance && !(i instanceof PredictedInstance);

describe("accepting a pose accepts its box", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });

  it("one pose: its box gets a user copy linked to the new pose; the predictions stay; undo reverts both", async () => {
    const { lf, p1 } = setup();
    const predBox = lf.bboxes[1];
    await ctx.execute(ConvertPredictionToInstance, { instanceIdx: 1 });
    const v = shown(lf);
    expect(isUserPose(v.instances[1])).toBe(true);
    expect(v.bboxes.map(isUserBox)).toEqual([false, true, false]);
    expect(v.bboxes[1].instance).toBe(v.instances[1]);
    expect([v.bboxes[1].category, v.bboxes[1].source]).toEqual(["mouse", "det"]);
    // The prediction and its box stay on the frame, with their scores.
    expect(lf.instances).toContain(p1);
    expect(lf.bboxes).toContain(predBox);
    expect(predBox.instance).toBe(p1);
    expect(ctx.undo()).toBe(true);
    const back = useAppStore.getState().labels!.labeledFrames[0];
    expect(back.bboxes.map(isUserBox)).toEqual([false, false, false]);
    expect(back.instances).toHaveLength(3);
    expect(back.instances[1]).toBeInstanceOf(PredictedInstance);
  });

  it("all on the frame: every prediction's box, but not the box on the user pose", async () => {
    const { lf } = setup();
    await ctx.execute(AddInstancesFromAllPredictions);
    const v = shown(lf);
    expect(v.instances.every(isUserPose)).toBe(true);
    expect(v.bboxes.map(isUserBox)).toEqual([false, true, true]);
    for (const b of v.bboxes) expect(v.instances).toContain(b.instance!);
    expect(lf.instances.filter((i) => i instanceof PredictedInstance)).toHaveLength(2);
  });

  it("all in the project: the same", async () => {
    const { lf } = setup();
    await ctx.execute(AddInstancesFromAllPredictionsInProject);
    expect(shown(lf).bboxes.map(isUserBox)).toEqual([false, true, true]);
  });
});

describe("accepting a box accepts its pose", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });

  it("one box: the prediction it's linked to gets a user pose, and the box's copy links to it", async () => {
    const { lf, user, p1 } = setup();
    await ctx.execute(AcceptBbox, { index: 1 });
    let v = shown(lf);
    expect(v.bboxes.map(isUserBox)).toEqual([false, true, false]);
    expect(isUserPose(v.instances[1])).toBe(true);
    expect(v.bboxes[1].instance).toBe(v.instances[1]);
    expect(v.instances[2]).toBeInstanceOf(PredictedInstance);
    expect(lf.instances).toContain(p1);
    // A box on a user pose: only the box changes.
    await ctx.execute(AcceptBbox, { index: 0 });
    v = shown(lf);
    expect(v.bboxes[0].instance).toBe(user);
    expect(isUserBox(v.bboxes[0])).toBe(true);
  });

  it("by score: only the accepted boxes' poses", async () => {
    const { lf } = setup();
    await ctx.execute(AcceptFrameBboxes, { minScore: 0.5 });
    let v = shown(lf);
    expect(v.bboxes.map(isUserBox)).toEqual([true, true, false]);
    expect(v.instances.map(isUserPose)).toEqual([true, true, false]);
    await ctx.execute(AcceptAllBboxes, { minScore: 0 });
    v = shown(lf);
    expect(v.instances.every(isUserPose)).toBe(true);
    for (const b of v.bboxes) expect(v.instances).toContain(b.instance!);
    // Nothing left to accept: a second pass adds nothing.
    const n = lf.bboxes.length;
    await ctx.execute(AcceptAllBboxes, { minScore: 0 });
    expect(lf.bboxes).toHaveLength(n);
  });
});
