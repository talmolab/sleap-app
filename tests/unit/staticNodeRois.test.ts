/**
 * Static single-node skeletons → static point ROIs: detection (sampled spread
 * of a 1-node skeleton per video) and the undoable conversion command.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Instance,
  Labels,
  LabeledFrame,
  PredictedInstance,
  Skeleton,
  Track,
  UserROI,
  Video,
} from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import { ConvertStaticNodesToRois } from "@/commands/staticNodeRoiCommands";
import { useAppStore } from "@/stores/appStore";
import {
  defaultTolerance,
  findStaticNodeCandidates,
  quantile,
  sampleEvenly,
} from "@/lib/staticNodeRois";
import { classifyDirty } from "@/lib/autosaveDirty";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

describe("helpers", () => {
  it("quantile interpolates on a sorted copy", () => {
    expect(quantile([3, 1, 2], 0.5)).toBe(2);
    expect(quantile([0, 10], 0.95)).toBeCloseTo(9.5);
    expect(Number.isNaN(quantile([], 0.5))).toBe(true);
  });

  it("sampleEvenly keeps first and last and caps the count", () => {
    const items = Array.from({ length: 101 }, (_, i) => i);
    expect(sampleEvenly(items, 5)).toEqual([0, 25, 50, 75, 100]);
    expect(sampleEvenly([1, 2], 5)).toEqual([1, 2]);
    expect(sampleEvenly(items, 1)).toEqual([0]);
  });

  it("defaultTolerance is 1% of the diagonal, at least 3 px; 5 px with no size", () => {
    const big = new Video({ filename: "a.mp4", backendMetadata: { shape: [10, 1080, 1920, 3] }, openBackend: false });
    expect(defaultTolerance(big)).toBeCloseTo(0.01 * Math.hypot(1920, 1080));
    const tiny = new Video({ filename: "b.mp4", backendMetadata: { shape: [10, 48, 64, 3] }, openBackend: false });
    expect(defaultTolerance(tiny)).toBe(3);
    expect(defaultTolerance(new Video({ filename: "c.mp4", openBackend: false }))).toBe(5);
  });
});

/** Spout (1 node, jitter ±1 px) + mouse (2 nodes) + a lever (1 node) that moves. */
function project() {
  const video = new Video({
    filename: "/v/session1.mp4",
    backendMetadata: { shape: [100, 480, 640, 3] },
    openBackend: false,
  });
  const spout = new Skeleton({ nodes: ["tip"], name: "spout" });
  const lever = new Skeleton({ nodes: ["end"], name: "lever" });
  const mouse = new Skeleton({ nodes: ["nose", "tail"], name: "mouse" });
  const track = new Track("spout");
  const frames: LabeledFrame[] = [];
  for (let f = 0; f < 20; f++) {
    const jitter = (f % 3) - 1;
    const user = f % 4 === 0;
    const s = user
      ? Instance.fromArray([[200 + jitter, 100 - jitter]], spout)
      : PredictedInstance.fromArray([[200 + jitter, 100 + jitter]], spout, 0.9);
    if (f < 10) s.track = track;
    const l = Instance.fromArray([[50 + f * 10, 300]], lever);
    const m = Instance.fromArray([[10 + f, 10], [20 + f, 20]], mouse);
    frames.push(new LabeledFrame({ video, frameIdx: f, instances: f === 19 ? [s] : [s, l, m] }));
  }
  const labels = new Labels({
    labeledFrames: frames,
    videos: [video],
    skeletons: [mouse, spout, lever],
    tracks: [track],
  });
  return { labels, video, spout, lever, mouse, track };
}

describe("findStaticNodeCandidates", () => {
  it("finds 1-node skeletons only, and tells the still one from the moving one", () => {
    const { labels, spout, lever } = project();
    const found = findStaticNodeCandidates(labels);
    expect(found.map((c) => c.skeleton)).toEqual([spout, lever]);
    const s = found[0];
    expect(s.frames).toBe(20);
    expect(s.instances).toBe(20);
    expect(s.samples).toBe(20);
    expect(s.median).toEqual([200, 100]);
    expect(s.spread).toBeLessThan(2);
    expect(s.isStatic).toBe(true);
    const l = found[1];
    expect(l.isStatic).toBe(false);
    expect(l.spread).toBeGreaterThan(50);
  });

  it("samples at most maxFrames frames and skips unplaced or hidden points", () => {
    const { labels, spout } = project();
    const lf = labels.labeledFrames[1];
    const inst = lf.instances.find((i) => i.skeleton === spout)!;
    inst.points[0].xy = [Number.NaN, Number.NaN];
    const c = findStaticNodeCandidates(labels, { maxFrames: 5 })[0];
    expect(c.frames).toBe(20);
    expect(c.samples).toBeLessThanOrEqual(5);
    const all = findStaticNodeCandidates(labels)[0];
    expect(all.samples).toBe(19);
  });

  it("needs at least 3 placed points to call a node static", () => {
    const { labels } = project();
    labels.labeledFrames = labels.labeledFrames.slice(0, 2);
    labels.reindex();
    expect(findStaticNodeCandidates(labels)[0].isStatic).toBe(false);
  });

  it("a custom tolerance changes the verdict", () => {
    const { labels } = project();
    expect(findStaticNodeCandidates(labels, { tolerance: 1000 })[1].isStatic).toBe(true);
  });
});

describe("ConvertStaticNodesToRois", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });

  function setup() {
    const p = project();
    const store = useAppStore.getState();
    store.setLabels(p.labels, "t.slp");
    store.setVideo(p.video);
    store.setFrameIdx(19);
    store.setLabeledFrame(p.labels.labeledFrames[19]);
    return p;
  }

  it("adds a static point ROI at the median and keeps the instances by default", async () => {
    const { labels, video, spout } = setup();
    await ctx.execute(ConvertStaticNodesToRois, { targets: [{ skeleton: spout, video }] });
    expect(labels.staticRois).toHaveLength(1);
    const roi = labels.staticRois[0];
    expect(roi).toBeInstanceOf(UserROI);
    expect(roi.geometry).toEqual({ type: "Point", coordinates: [200, 100] });
    expect(roi.name).toBe("spout");
    expect(roi.video).toBe(video);
    expect(labels.labeledFrames.flatMap((lf) => lf.instances).filter((i) => i.skeleton === spout)).toHaveLength(20);
    expect(useAppStore.getState().hasChanges).toBe(true);
  });

  it("with removeInstances: removes that skeleton's user and predicted instances, drops emptied frames and unused tracks; one undo restores everything", async () => {
    const { labels, video, spout, lever, track } = setup();
    await ctx.execute(ConvertStaticNodesToRois, { targets: [{ skeleton: spout, video }], removeInstances: true });
    const remaining = labels.labeledFrames.flatMap((lf) => lf.instances);
    expect(remaining.some((i) => i.skeleton === spout)).toBe(false);
    expect(remaining.filter((i) => i.skeleton === lever)).toHaveLength(19);
    // Frame 19 held only the spout: dropped.
    expect(labels.find({ video, frameIdx: 19 })).toHaveLength(0);
    expect(labels.labeledFrames).toHaveLength(19);
    expect(labels.tracks).not.toContain(track);
    expect(useAppStore.getState().labeledFrame).toBeNull();

    expect(ctx.undo()).toBe(true);
    expect(labels.staticRois).toHaveLength(0);
    expect(labels.labeledFrames).toHaveLength(20);
    expect(labels.labeledFrames.flatMap((lf) => lf.instances).filter((i) => i.skeleton === spout)).toHaveLength(20);
    expect(labels.tracks).toContain(track);

    expect(ctx.redo()).toBe(true);
    expect(labels.staticRois).toHaveLength(1);
    expect(labels.labeledFrames).toHaveLength(19);
  });

  it("only touches the targeted skeleton and video", async () => {
    const { labels, video, spout } = setup();
    const other = new Video({ filename: "/v/other.mp4", openBackend: false });
    labels.videos.push(other);
    const keep = Instance.fromArray([[5, 5]], spout);
    labels.append(new LabeledFrame({ video: other, frameIdx: 0, instances: [keep] }));
    await ctx.execute(ConvertStaticNodesToRois, { targets: [{ skeleton: spout, video }], removeInstances: true });
    expect(labels.find({ video: other, frameIdx: 0 })[0].instances).toEqual([keep]);
    expect(labels.staticRois.map((r) => r.video)).toEqual([video]);
  });

  it("is a no-op with no targets, and a full (structural) autosave edit", async () => {
    const { labels } = setup();
    await ctx.execute(ConvertStaticNodesToRois, { targets: [] });
    expect(labels.staticRois).toHaveLength(0);
    expect(ctx.undo()).toBe(false);
    expect(classifyDirty(ctx.takeAllFramesSnapshot("ConvertStaticNodesToRois")).kind).toBe("structural");
  });
});
