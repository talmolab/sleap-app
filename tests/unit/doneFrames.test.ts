/**
 * Per-target "done" frames (doneFrames.ts): the marks in frame metadata, their
 * SLP 3.0 round trip, the mark command with undo, rename/remove upkeep, the
 * training copies (per skeleton and per detector) with and without marks,
 * Label QC's per-skeleton incomplete check, and the current target.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Category,
  LabeledFrame,
  Labels,
  Skeleton,
  UserBoundingBox,
  loadSlp,
  saveSlpToBytes,
} from "@talmolab/sleap-io.js";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import { useAppStore } from "@/stores/appStore";
import { commandContext, SetFrameDone } from "@/commands";
import { RenameSkeletonCommand, installSkeletonUndoInterceptor } from "@/commands/skeletonCommands";
import { RemoveUnusedSkeletonsCommand } from "@/commands/skeletonCleanupCommands";
import { RemoveBoxCategory, RenameBoxCategory } from "@/commands/bboxCommands";
import {
  DONE_FOR_KEY,
  hasMarksFor,
  isDoneFor,
  labelsForBoxDetector,
  projectTargets,
  pruneDoneMarks,
  readDoneMarks,
  renameDoneTarget,
  setDoneFor,
  targetDoneSummary,
} from "@/lib/doneFrames";
import { labelsForSkeleton } from "@/lib/multiSkeletonInference";
import { trainingLabelsSubset } from "@/lib/doneTrainingCopy";
import { perSkeletonIncomplete } from "@/lib/analyze/labelQcSkeletons";
import { runLabelQc } from "@/lib/analyze/labelQc";
import { currentDoneTarget } from "@/lib/frameDoneUi";
import { buildSkeletonTrainingQueue } from "@/lib/skeletonTrainingQueue";
import { frameHasContent } from "@/lib/frameLabeling";
import { makeTwoSkeletonProject, placedInstance } from "./multiSkeletonFixture";

const MOUSE = { kind: "skeleton", name: "mouse" } as const;
const PELLET = { kind: "skeleton", name: "pellet" } as const;

function box(x: number, category: string) {
  return new UserBoundingBox({ x1: x, y1: 10, x2: x + 40, y2: 50, category });
}

function useProject(labels: Labels, video: LabeledFrame["video"], skeleton: Skeleton, frameIdx = 0) {
  useAppStore.setState(useAppStore.getInitialState());
  commandContext.reset();
  useAppStore.setState({
    labels,
    video,
    skeleton,
    frameIdx,
    labeledFrame: labels.find({ video, frameIdx })[0] ?? null,
  });
}

describe("done-for marks in frame metadata", () => {
  it("reads, sets and clears marks, keeping other metadata and odd names", () => {
    const { f0 } = makeTwoSkeletonProject();
    f0.metadata = { trial: 3 };
    expect(readDoneMarks(f0)).toEqual({ skeletons: [], categories: [] });
    expect(setDoneFor(f0, MOUSE, true)).toBe(true);
    expect(setDoneFor(f0, MOUSE, true)).toBe(false);
    expect(setDoneFor(f0, { kind: "category", name: "cup, small" }, true)).toBe(true);
    expect(isDoneFor(f0, MOUSE)).toBe(true);
    expect(isDoneFor(f0, PELLET)).toBe(false);
    expect(isDoneFor(f0, { kind: "category", name: "cup, small" })).toBe(true);
    // A skeleton and a category may share a name: kept apart.
    expect(isDoneFor(f0, { kind: "category", name: "mouse" })).toBe(false);
    expect(JSON.parse(f0.metadata[DONE_FOR_KEY] as string)).toEqual({
      skeletons: ["mouse"],
      categories: ["cup, small"],
    });
    expect(f0.metadata.trial).toBe(3);
    setDoneFor(f0, MOUSE, false);
    setDoneFor(f0, { kind: "category", name: "cup, small" }, false);
    expect(f0.metadata).toEqual({ trial: 3 });
  });

  it("ignores a value it can't read", () => {
    const { f0 } = makeTwoSkeletonProject();
    f0.metadata = { [DONE_FOR_KEY]: "not json" };
    expect(readDoneMarks(f0)).toEqual({ skeletons: [], categories: [] });
    f0.metadata = { [DONE_FOR_KEY]: JSON.stringify({ skeletons: ["a", 3, "a", ""] }) };
    expect(readDoneMarks(f0)).toEqual({ skeletons: ["a"], categories: [] });
  });

  it("round-trips through an SLP save as format 3.0", async () => {
    const { labels, f0, f10 } = makeTwoSkeletonProject();
    setDoneFor(f0, MOUSE, true);
    setDoneFor(f0, PELLET, true);
    setDoneFor(f10, { kind: "category", name: "cup" }, true);
    const bytes = await saveSlpToBytes(labels, { slpVersion: "auto" });
    const reloaded = await loadSlp(bytes.slice().buffer, { openVideos: false });
    expect(reloaded.sourceFormat?.formatId).toBe(3);
    const [r0, r10] = reloaded.labeledFrames;
    expect(readDoneMarks(r0)).toEqual({ skeletons: ["mouse", "pellet"], categories: [] });
    expect(readDoneMarks(r10)).toEqual({ skeletons: [], categories: ["cup"] });
  });

  it("lists a project's targets: named skeletons, then categories but the ignore one", () => {
    const { labels, f0 } = makeTwoSkeletonProject();
    f0.bboxes.push(box(0, "cup"), box(50, "glare"));
    labels.categories = [new Category({ name: "glare", metadata: { ignore: "true" } })];
    expect(projectTargets(labels)).toEqual([
      { kind: "skeleton", name: "mouse" },
      { kind: "skeleton", name: "pellet" },
      { kind: "category", name: "cup" },
    ]);
  });

  it("summarizes a target's frames: done, done empty, labeled but not done", () => {
    const { labels, video, f0 } = makeTwoSkeletonProject();
    setDoneFor(f0, PELLET, true);
    const empty = new LabeledFrame({ video, frameIdx: 20 });
    setDoneFor(empty, PELLET, true);
    labels.labeledFrames.push(empty);
    expect(targetDoneSummary(labels, PELLET)).toEqual({ done: 2, doneEmpty: 1, labeledNotDone: 1 });
  });
});

describe("SetFrameDone command", () => {
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    commandContext.reset();
  });

  it("marks an empty frame (creating it), unmarks it (pruning it), with undo/redo", async () => {
    const { labels, video, mouse } = makeTwoSkeletonProject();
    useProject(labels, video, mouse, 30);
    await commandContext.execute(SetFrameDone, { kind: "skeleton", name: "pellet" });
    const created = labels.find({ video, frameIdx: 30 })[0];
    expect(isDoneFor(created, PELLET)).toBe(true);
    expect(frameHasContent(created)).toBe(true);
    expect(useAppStore.getState().labeledFrame).toBe(created);

    await commandContext.execute(SetFrameDone, { kind: "skeleton", name: "pellet" });
    expect(labels.find({ video, frameIdx: 30 }).length).toBe(0);

    commandContext.undo();
    expect(isDoneFor(labels.find({ video, frameIdx: 30 })[0], PELLET)).toBe(true);
    commandContext.undo();
    expect(labels.find({ video, frameIdx: 30 }).length).toBe(0);
    commandContext.redo();
    expect(isDoneFor(labels.find({ video, frameIdx: 30 })[0], PELLET)).toBe(true);
  });

  it("sets an explicit value and keeps a labeled frame", async () => {
    const { labels, video, mouse, f0 } = makeTwoSkeletonProject();
    useProject(labels, video, mouse, 0);
    await commandContext.execute(SetFrameDone, { kind: "skeleton", name: "mouse", done: true });
    await commandContext.execute(SetFrameDone, { kind: "skeleton", name: "mouse", done: true });
    expect(isDoneFor(f0, MOUSE)).toBe(true);
    await commandContext.execute(SetFrameDone, { kind: "skeleton", name: "mouse", done: false });
    expect(isDoneFor(f0, MOUSE)).toBe(false);
    expect(labels.labeledFrames).toContain(f0);
  });
});

describe("renaming and removing targets", () => {
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    commandContext.reset();
  });

  it("renaming a skeleton renames its marks; undo puts both back", async () => {
    const { labels, video, mouse, f0, f10 } = makeTwoSkeletonProject();
    setDoneFor(f0, MOUSE, true);
    setDoneFor(f10, MOUSE, true);
    setDoneFor(f10, PELLET, true);
    useProject(labels, video, mouse, 0);
    installSkeletonUndoInterceptor(commandContext);
    await commandContext.execute(RenameSkeletonCommand, { newName: "rat" });
    expect(mouse.name).toBe("rat");
    const frame = (i: number) => labels.find({ video, frameIdx: i })[0];
    expect(readDoneMarks(frame(0)).skeletons).toEqual(["rat"]);
    expect(readDoneMarks(frame(10)).skeletons).toEqual(["rat", "pellet"]);
    commandContext.undo();
    expect(mouse.name).toBe("mouse");
    expect(readDoneMarks(frame(0)).skeletons).toEqual(["mouse"]);
    expect(readDoneMarks(frame(10)).skeletons).toEqual(["mouse", "pellet"]);
  });

  it("renaming onto a name a frame has merges the marks", () => {
    const { labels, f0 } = makeTwoSkeletonProject();
    setDoneFor(f0, { kind: "category", name: "a" }, true);
    setDoneFor(f0, { kind: "category", name: "b" }, true);
    expect(renameDoneTarget(labels, "category", "a", "b")).toBe(1);
    expect(readDoneMarks(f0).categories).toEqual(["b"]);
  });

  it("renaming and removing a box category updates its marks, undoably", async () => {
    const { labels, video, mouse, f0 } = makeTwoSkeletonProject();
    f0.bboxes.push(box(0, "cup"));
    labels.categories = [new Category({ name: "cup" })];
    setDoneFor(f0, { kind: "category", name: "cup" }, true);
    useProject(labels, video, mouse, 0);
    const frame0 = () => labels.find({ video, frameIdx: 0 })[0];

    await commandContext.execute(RenameBoxCategory, { from: "cup", to: "bowl" });
    expect(readDoneMarks(frame0()).categories).toEqual(["bowl"]);
    commandContext.undo();
    expect(readDoneMarks(frame0()).categories).toEqual(["cup"]);

    // Removed, but boxes still name it: still a category, the mark stays.
    await commandContext.execute(RemoveBoxCategory, { name: "cup" });
    expect(readDoneMarks(frame0()).categories).toEqual(["cup"]);
    commandContext.undo();
    // Removed with its boxes cleared: the mark goes.
    await commandContext.execute(RemoveBoxCategory, { name: "cup", clearBoxes: true });
    expect(readDoneMarks(frame0()).categories).toEqual([]);
    commandContext.undo();
    expect(readDoneMarks(frame0()).categories).toEqual(["cup"]);
  });

  it("removing an unused skeleton drops its marks", async () => {
    const { labels, video, mouse, f0 } = makeTwoSkeletonProject();
    labels.skeletons.push(new Skeleton({ nodes: ["x"], name: "cup" }));
    setDoneFor(f0, { kind: "skeleton", name: "cup" }, true);
    setDoneFor(f0, MOUSE, true);
    useProject(labels, video, mouse, 0);
    await commandContext.execute(RemoveUnusedSkeletonsCommand);
    expect(labels.skeletons.map((s) => s.name)).toEqual(["mouse", "pellet"]);
    expect(readDoneMarks(labels.find({ video, frameIdx: 0 })[0]).skeletons).toEqual(["mouse"]);
  });

  it("pruneDoneMarks keeps marks of targets the project has", () => {
    const { labels, f0 } = makeTwoSkeletonProject();
    setDoneFor(f0, MOUSE, true);
    setDoneFor(f0, { kind: "skeleton", name: "gone" }, true);
    setDoneFor(f0, { kind: "category", name: "gone" }, true);
    expect(pruneDoneMarks(labels)).toBe(1);
    expect(readDoneMarks(f0)).toEqual({ skeletons: ["mouse"], categories: [] });
  });
});

describe("training copies", () => {
  it("without marks, a skeleton's copy is today's (frames with one of its instances)", () => {
    const { labels, video, pellet } = makeTwoSkeletonProject();
    const mouseOnly = new LabeledFrame({ video, frameIdx: 20 });
    mouseOnly.instances.push(placedInstance(labels.skeletons[0], [5, 5]));
    labels.labeledFrames.push(mouseOnly);
    const before = labelsForSkeleton(labels, pellet);
    const after = labelsForSkeleton(labels, pellet, { doneOnly: true });
    expect(after.labeledFrames.map((f) => f.frameIdx)).toEqual(before.labeledFrames.map((f) => f.frameIdx));
    expect(after.labeledFrames.map((f) => f.frameIdx)).toEqual([0, 10]);
  });

  it("with marks, keeps only frames done for the skeleton; done and empty becomes negative", () => {
    const { labels, video, mouse, pellet, f0 } = makeTwoSkeletonProject();
    setDoneFor(f0, PELLET, true);
    // A mouse-only frame done for the pellet: no pellet there.
    const noPellet = new LabeledFrame({ video, frameIdx: 20 });
    noPellet.instances.push(placedInstance(mouse, [5, 5]));
    setDoneFor(noPellet, PELLET, true);
    // A frame-wide negative frame stays.
    const neg = new LabeledFrame({ video, frameIdx: 30, isNegative: true });
    labels.labeledFrames.push(noPellet, neg);

    const copy = labelsForSkeleton(labels, pellet, { doneOnly: true });
    // Frame 10 has a pellet but isn't marked done: left out.
    expect(copy.labeledFrames.map((f) => [f.frameIdx, f.instances.length, f.isNegative])).toEqual([
      [0, 1, false],
      [20, 0, true],
      [30, 0, true],
    ]);
    // The mouse has no marks: its copy is today's (negative frames included).
    expect(labelsForSkeleton(labels, mouse, { doneOnly: true }).labeledFrames.map((f) => f.frameIdx)).toEqual([0, 10, 20, 30]);
    // Without doneOnly (inference, export) nothing changes.
    expect(labelsForSkeleton(labels, pellet).labeledFrames.map((f) => f.frameIdx)).toEqual([0, 10, 30]);
  });

  it("a detector's copy keeps frames done for every marked class", () => {
    const { labels, video, f0, f10 } = makeTwoSkeletonProject();
    f0.bboxes.push(box(0, "cup"), box(60, "bowl"));
    f10.bboxes.push(box(0, "cup"));
    const empty = new LabeledFrame({ video, frameIdx: 40 });
    labels.labeledFrames.push(empty);
    expect(labelsForBoxDetector(labels, ["cup", "bowl"])).toBeNull();

    setDoneFor(f0, { kind: "category", name: "cup" }, true);
    setDoneFor(f10, { kind: "category", name: "cup" }, true);
    setDoneFor(empty, { kind: "category", name: "cup" }, true);
    let copy = labelsForBoxDetector(labels, ["cup", "bowl"])!;
    expect(copy.labeledFrames.map((f) => [f.frameIdx, f.isNegative])).toEqual([
      [0, false],
      [10, false],
      [40, true],
    ]);
    // Once bowl has marks too, a frame must be done for both.
    setDoneFor(f0, { kind: "category", name: "bowl" }, true);
    copy = labelsForBoxDetector(labels, ["cup", "bowl"])!;
    expect(copy.labeledFrames.map((f) => f.frameIdx)).toEqual([0]);
    expect(copy.labeledFrames[0].bboxes.length).toBe(2);
  });

  it("trainingLabelsSubset: skeleton runs, detectors, and a one-skeleton project", () => {
    const { labels, pellet, f0 } = makeTwoSkeletonProject();
    const pose = { modelType: "single_animal", configs: [] };
    // A skeleton's run always has its own copy.
    expect(trainingLabelsSubset(labels, pose, pellet)?.labels.labeledFrames.length).toBe(2);
    // A single run of a several-skeleton project: no copy here.
    expect(trainingLabelsSubset(labels, pose)).toBeNull();

    const one = new Labels({ videos: labels.videos, skeletons: [labels.skeletons[0]], labeledFrames: [] });
    const g0 = new LabeledFrame({ video: labels.videos[0], frameIdx: 0 });
    g0.instances.push(placedInstance(labels.skeletons[0], [1, 1]));
    const g1 = new LabeledFrame({ video: labels.videos[0], frameIdx: 1 });
    g1.instances.push(placedInstance(labels.skeletons[0], [1, 1]));
    one.labeledFrames.push(g0, g1);
    expect(trainingLabelsSubset(one, pose)).toBeNull();
    setDoneFor(g1, MOUSE, true);
    const sub = trainingLabelsSubset(one, pose)!;
    expect(sub.labels.labeledFrames.map((f) => f.frameIdx)).toEqual([1]);
    expect(sub.what).toContain("mouse");

    f0.bboxes.push(box(0, "cup"));
    const det = { modelType: "bbox", configs: [{ modelType: "bbox_centernet", content: "model_config: {}" }] };
    expect(trainingLabelsSubset(labels, det)).toBeNull();
    setDoneFor(f0, { kind: "category", name: "cup" }, true);
    expect(trainingLabelsSubset(labels, det)?.labels.labeledFrames.map((f) => f.frameIdx)).toEqual([0]);
  });

  it("the skeleton queue counts done frames and the labeled ones left out", () => {
    const { labels, f0 } = makeTwoSkeletonProject();
    let entries = buildSkeletonTrainingQueue(labels, "single_animal");
    expect(entries.map((e) => e.done)).toEqual([null, null]);
    setDoneFor(f0, PELLET, true);
    entries = buildSkeletonTrainingQueue(labels, "single_animal");
    const pellet = entries.find((e) => e.name === "pellet")!;
    expect(pellet.done).toEqual({ frames: 1, labeledNotDone: 1 });
    expect(pellet.userFrames).toBe(1);
    expect(hasMarksFor(labels, MOUSE)).toBe(false);
  });
});

describe("Label QC incomplete check with marks", () => {
  /** Two mice on frames 0..9, each marked done for the mouse. */
  function project() {
    const { labels, video, mouse, pellet } = makeTwoSkeletonProject();
    labels.labeledFrames.length = 0;
    for (let f = 0; f < 10; f++) {
      const lf = new LabeledFrame({ video, frameIdx: f });
      lf.instances.push(placedInstance(mouse, [100, 100]), placedInstance(mouse, [300, 100]), placedInstance(pellet, [5, 5]));
      setDoneFor(lf, MOUSE, true);
      labels.labeledFrames.push(lf);
    }
    return { labels, video, mouse, pellet };
  }

  it("checks only frames done for the skeleton", () => {
    const { labels, video, mouse } = project();
    const doneShort = new LabeledFrame({ video, frameIdx: 50 });
    doneShort.instances.push(placedInstance(mouse, [1, 1]));
    setDoneFor(doneShort, MOUSE, true);
    const notDoneShort = new LabeledFrame({ video, frameIdx: 51 });
    notDoneShort.instances.push(placedInstance(mouse, [1, 1]));
    labels.labeledFrames.push(doneShort, notDoneShort);
    const check = perSkeletonIncomplete(labels.labeledFrames, new Set(["mouse"]))!;
    expect(check(doneShort)).toBe("1 mouse instance(s); expected ~2 for this video");
    // Still being labeled: not flagged.
    expect(check(notDoneShort)).toBeNull();
    // Without marks it would be.
    expect(perSkeletonIncomplete(labels.labeledFrames)!(notDoneShort)).toBe(
      "1 mouse instance(s); expected ~2 for this video",
    );
  });

  it("runLabelQc uses the marks, also for a one-skeleton project", () => {
    const { labels, video, mouse } = project();
    for (const lf of labels.labeledFrames) lf.instances.splice(2, 1); // drop the pellets
    labels.skeletons = [mouse];
    const notDone = new LabeledFrame({ video, frameIdx: 60 });
    notDone.instances.push(placedInstance(mouse, [1, 1]));
    const done = new LabeledFrame({ video, frameIdx: 61 });
    done.instances.push(placedInstance(mouse, [1, 1]));
    setDoneFor(done, MOUSE, true);
    labels.labeledFrames.push(notDone, done);
    const incomplete = runLabelQc(labels)
      .filter((f) => f.kind === "incomplete_frame")
      .map((f) => f.frameIdx);
    expect(incomplete).toEqual([61]);
  });
});

describe("the current target", () => {
  it("is the active skeleton, or the Box tool's category; none with one target", () => {
    const { labels, mouse, pellet, f0 } = makeTwoSkeletonProject();
    const base = { labels, editSeq: 1, skeleton: mouse, bboxDrawMode: false, defaultBboxCategory: null };
    expect(currentDoneTarget(base)).toEqual(MOUSE);
    expect(currentDoneTarget({ ...base, skeleton: pellet })).toEqual(PELLET);
    f0.bboxes.push(box(0, "cup"));
    expect(currentDoneTarget({ ...base, editSeq: 2, bboxDrawMode: true, defaultBboxCategory: "cup" })).toEqual({
      kind: "category",
      name: "cup",
    });
    const one = new Labels({ videos: labels.videos, skeletons: [mouse] });
    expect(currentDoneTarget({ ...base, labels: one })).toBeNull();
  });
});
