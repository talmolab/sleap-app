/**
 * Masks from Poses: keypoints grown into segmentation masks, as Python
 * sleap-io's `Instance.to_mask` does. The pixels are checked against masks
 * Python made (tests/fixtures/pose_masks_sleap_io.json, written by
 * tests/fixtures/make_pose_mask_fixture.py with sleap-io 0.9.3).
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Instance,
  LabeledFrame,
  Labels,
  PredictedInstance,
  PredictedSegmentationMask,
  Skeleton,
  Track,
  UserSegmentationMask,
  Video,
} from "@talmolab/sleap-io.js";
import fixture from "../fixtures/pose_masks_sleap_io.json";
import {
  DEFAULT_POSE_MASK_SETTINGS,
  bandRing,
  convexHull,
  derivePoseMasks,
  discRing,
  fillRings,
  grownHullRing,
  maskGridFor,
  normalizePoseMaskSettings,
  poseMaskCandidates,
  poseMaskPythonCall,
  poseMaskSettingsProblem,
  poseRings,
  type PoseMaskSettings,
} from "@/lib/poseMasks";
import { CommandContext } from "@/commands/CommandContext";
import { MasksFromPoses } from "@/commands/maskCommands";
import { useAppStore } from "@/stores/appStore";
import { classifyDirty } from "@/lib/autosaveDirty";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const N = Number.NaN;

/** Decode the fixture's run lengths (background first). */
function decodeRuns(runs: number[], n: number): Uint8Array {
  const out = new Uint8Array(n);
  let at = 0;
  runs.forEach((len, k) => {
    if (k % 2) out.fill(1, at, at + len);
    at += len;
  });
  return out;
}

const round3 = (pts: [number, number][]) => pts.map(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000]);
const sortPts = (pts: number[][]) => [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((p) => p.join(","));

describe("pixels match Python sleap-io's Instance.to_mask", () => {
  const { height: H, width: W, cases } = fixture;
  const ours = (c: (typeof cases)[number]) =>
    fillRings(
      poseRings(
        c.points.map((p) => [p[0] ?? N, p[1] ?? N]),
        c.edges as [number, number][],
        normalizePoseMaskSettings(c.settings as Partial<PoseMaskSettings>),
      ),
      H,
      W,
    );

  it("covers shapes, convex hulls, missing and off-frame nodes, and degenerate hulls", () => {
    expect(cases.length).toBe(72);
    expect(cases.some((c) => c.settings.method === "convex_hull")).toBe(true);
    expect(cases.some((c) => c.points.some((p) => p[0] === null))).toBe(true);
  });

  it("equals Python pixel for pixel wherever the merged shape has no hole", () => {
    let checked = 0;
    for (const c of cases.filter((x) => x.holes === 0)) {
      const want = decodeRuns(c.runsFixed, H * W);
      const got = ours(c);
      let diff = 0;
      for (let i = 0; i < got.length; i++) diff += got[i] ^ want[i];
      expect({ settings: c.settings, diff }).toEqual({ settings: c.settings, diff: 0 });
      checked++;
    }
    expect(checked).toBe(63);
  });

  it("where it has a hole, only adds the hole's border pixels that Python clears (IoU ≥ 0.93)", () => {
    for (const c of cases.filter((x) => x.holes > 0)) {
      const want = decodeRuns(c.runsFixed, H * W);
      const got = ours(c);
      let inter = 0;
      let union = 0;
      let pythonOnly = 0;
      for (let i = 0; i < got.length; i++) {
        inter += got[i] & want[i];
        union += got[i] | want[i];
        pythonOnly += want[i] & (got[i] ^ 1);
      }
      expect(pythonOnly).toBe(0);
      expect(inter / union).toBeGreaterThanOrEqual(0.93);
    }
  });

  it("doesn't copy sleap-io's off-frame bug (a shape left of the frame filling whole rows)", () => {
    // sleap-io 0.9.3's _scanline_fill ends a span at ceil(x), and numpy reads a
    // negative end from the row's end: a node left of the frame fills the row.
    const buggy = cases.filter((c) => c.area !== c.areaFixed);
    expect(buggy.length).toBeGreaterThan(0);
    for (const c of buggy) {
      const got = ours(c);
      let area = 0;
      for (let i = 0; i < got.length; i++) area += got[i];
      expect(area).toBeLessThan(c.area);
    }
    // One disc wholly left of the frame adds nothing.
    const off = fillRings([discRing([-12, 20], 5, 8)], 40, 40);
    expect(off.some((v) => v === 1)).toBe(false);
  });
});

describe("shapes built as shapely builds them", () => {
  // From shapely 2.1.2 (GEOS), quad_segs = 2.
  it("a disc: Point(10.3, 20.7).buffer(5, quad_segs=2)", () => {
    const want = [[15.3, 20.7], [13.836, 17.164], [10.3, 15.7], [6.764, 17.164], [5.3, 20.7], [6.764, 24.236], [10.3, 25.7], [13.836, 24.236]];
    expect(sortPts(round3(discRing([10.3, 20.7], 5, 2)))).toEqual(sortPts(want));
  });

  it("a band: LineString([(0, 0), (10, 5)]).buffer(3, quad_segs=2)", () => {
    const want = [[8.658, 7.683], [10.949, 7.846], [12.683, 6.342], [12.846, 4.051], [11.342, 2.317], [1.342, -2.683], [-0.949, -2.846], [-2.683, -1.342], [-2.846, 0.949], [-1.342, 2.683]];
    expect(sortPts(round3(bandRing([0, 0], [10, 5], 3, 2)))).toEqual(sortPts(want));
  });

  it("a grown hull: MultiPoint([(0,0),(10,0),(5,8)]).convex_hull.buffer(2, quad_segs=2)", () => {
    const want = [[0, -2], [-1.303, -1.517], [-1.977, -0.301], [-1.696, 1.06], [3.304, 9.06], [4.338, 9.887], [5.662, 9.887], [6.696, 9.06], [11.696, 1.06], [11.977, -0.301], [11.303, -1.517], [10, -2]];
    const hull = convexHull([[0, 0], [10, 0], [5, 8]]);
    const got = new Set(sortPts(round3(grownHullRing(hull, 2, 2))).map((s) => s.replace(/-0(?=,|$)/g, "0")));
    expect([...got].sort()).toEqual(sortPts(want).sort());
  });

  it("a zero-length edge is a disc; a hull of points on a line is their two ends", () => {
    expect(bandRing([3, 3], [3, 3], 2, 2)).toHaveLength(8);
    expect(convexHull([[0, 0], [5, 5], [10, 10], [5, 5]])).toEqual([[0, 0], [10, 10]]);
    expect(convexHull([[4, 4], [4, 4]])).toEqual([[4, 4]]);
  });

  it("degenerate hulls make a mask only when grown", () => {
    const s = (hullRadius: number): PoseMaskSettings => ({ ...DEFAULT_POSE_MASK_SETTINGS, method: "convex_hull", hullRadius });
    expect(poseRings([[1, 1], [N, N]], [], s(0))).toEqual([]);
    expect(poseRings([[1, 1], [9, 9]], [], s(0))).toEqual([]);
    expect(poseRings([[1, 1]], [], s(3))).toHaveLength(1);
    expect(poseRings([[1, 1], [9, 9]], [], s(3))).toHaveLength(1);
  });
});

describe("settings", () => {
  it("normalizes radii, method and smoothness", () => {
    expect(normalizePoseMaskSettings({ nodeRadius: -3, edgeRadius: Number.NaN, quadSegs: 0.2, method: "x" as never })).toEqual({
      method: "shapes",
      nodeRadius: 0,
      edgeRadius: DEFAULT_POSE_MASK_SETTINGS.edgeRadius,
      hullRadius: DEFAULT_POSE_MASK_SETTINGS.hullRadius,
      quadSegs: 1,
    });
    expect(normalizePoseMaskSettings({ quadSegs: 500 }).quadSegs).toBe(64);
    expect(normalizePoseMaskSettings(null)).toEqual(DEFAULT_POSE_MASK_SETTINGS);
  });

  it("shapes need a node or edge radius (Python raises without one)", () => {
    expect(poseMaskSettingsProblem({ ...DEFAULT_POSE_MASK_SETTINGS, nodeRadius: 0, edgeRadius: 0 })).not.toBeNull();
    expect(poseMaskSettingsProblem({ ...DEFAULT_POSE_MASK_SETTINGS, nodeRadius: 0, edgeRadius: 2 })).toBeNull();
    expect(poseMaskSettingsProblem({ ...DEFAULT_POSE_MASK_SETTINGS, method: "convex_hull", nodeRadius: 0, edgeRadius: 0 })).toBeNull();
  });

  it("names the Python call that makes the same mask", () => {
    expect(poseMaskPythonCall({ ...DEFAULT_POSE_MASK_SETTINGS, nodeRadius: 4, edgeRadius: 2 })).toBe(
      "instance.to_mask(h, w, node_radius=4, edge_radius=2)",
    );
    expect(poseMaskPythonCall({ ...DEFAULT_POSE_MASK_SETTINGS, method: "convex_hull", hullRadius: 5, quadSegs: 3 })).toBe(
      'instance.to_mask(h, w, method="convex_hull", radius=5, quad_segs=3)',
    );
  });
});

describe("maskGridFor", () => {
  const vid = (cropRect: [number, number, number, number] | null, shape: [number, number, number, number] | null) =>
    ({ cropRect, shape }) as unknown as Video;
  it("uses a cropped video's crop window, else its frame, else the displayed size", () => {
    expect(maskGridFor(vid([10, 20, 110, 70], [5, 480, 640, 1]))).toEqual({ height: 50, width: 100, offset: [10, 20] });
    expect(maskGridFor(vid(null, [5, 480, 640, 1]))).toEqual({ height: 480, width: 640, offset: [0, 0] });
    expect(maskGridFor(vid(null, null), [320, 240])).toEqual({ height: 240, width: 320, offset: [0, 0] });
    expect(maskGridFor(vid(null, null))).toBeNull();
    expect(maskGridFor(null, [0, 0])).toBeNull();
  });
});

describe("derivePoseMasks", () => {
  const sk = new Skeleton({ nodes: ["a", "b", "c"], edges: [["a", "b"], ["b", "c"]], name: "s" });
  const video = new Video({ filename: "/v/m.mp4", backendMetadata: { shape: [5, 60, 80, 1] }, openBackend: false });
  const grid = { height: 60, width: 80, offset: [0, 0] as [number, number] };
  const settings: PoseMaskSettings = { ...DEFAULT_POSE_MASK_SETTINGS, nodeRadius: 3, edgeRadius: 2 };

  it("makes a user mask per user instance, linked, carrying its track", () => {
    const track = new Track("T");
    const inst = Instance.fromArray([[10, 10], [30, 10], [30, 30]], sk);
    inst.track = track;
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
    const [m] = derivePoseMasks(lf, settings, grid);
    expect(m.mask).toBeInstanceOf(UserSegmentationMask);
    expect(m.mask.instance).toBe(inst);
    expect(m.mask.track).toBe(track);
    expect(m.mask.height).toBe(60);
    expect(m.area).toBe(m.mask.area);
    expect(m.area).toBeGreaterThan(0);
  });

  it("predicted instances only on request, as predicted masks with the pose's score", () => {
    const pred = PredictedInstance.fromArray([[10, 10], [30, 10], [30, 30]], sk, 0.6);
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [pred] });
    expect(derivePoseMasks(lf, settings, grid)).toHaveLength(0);
    const [m] = derivePoseMasks(lf, settings, grid, { includePredicted: true });
    expect(m.mask).toBeInstanceOf(PredictedSegmentationMask);
    expect((m.mask as PredictedSegmentationMask).score).toBeCloseTo(0.6);
  });

  it("skips instances that already have a mask, that are empty, or that cover no pixel", () => {
    const a = Instance.fromArray([[10, 10], [20, 10], [N, N]], sk);
    const b = Instance.fromArray([[N, N], [N, N], [N, N]], sk);
    const c = Instance.fromArray([[500, 500], [510, 500], [N, N]], sk);
    const d = Instance.fromArray([[40, 40], [50, 40], [N, N]], sk);
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [a, b, c, d] });
    lf.masks.push(UserSegmentationMask.fromArray(new Uint8Array(60 * 80).fill(1, 0, 10), 60, 80, { instance: a }));
    expect(poseMaskCandidates(lf)).toEqual([c, d]);
    expect(derivePoseMasks(lf, settings, grid).map((m) => m.instance)).toEqual([d]);
  });

  it("places masks on a cropped video's grid (pixels shift by the crop origin)", () => {
    const inst = Instance.fromArray([[110, 70], [N, N], [N, N]], sk);
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
    const plain = derivePoseMasks(lf, { ...settings, edgeRadius: 0 }, { height: 200, width: 200, offset: [0, 0] })[0].mask;
    const crop = derivePoseMasks(lf, { ...settings, edgeRadius: 0 }, { height: 100, width: 100, offset: [100, 60] })[0].mask;
    expect(crop.offset).toEqual([100, 60]);
    expect(crop.area).toBe(plain.area);
    // `bbox` is in source coordinates, so it's the same box either way.
    expect(crop.bbox).toEqual(plain.bbox);
  });
});

describe("MasksFromPoses command", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });

  function setup() {
    const sk = new Skeleton({ nodes: ["a", "b"], edges: [["a", "b"]], name: "s" });
    const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, 40, 50, 3] }, openBackend: false });
    const i0 = Instance.fromArray([[10, 10], [20, 20]], sk);
    const i1 = Instance.fromArray([[30, 10], [40, 20]], sk);
    const lf0 = new LabeledFrame({ video, frameIdx: 0, instances: [i0] });
    const lf1 = new LabeledFrame({ video, frameIdx: 1, instances: [i1] });
    const labels = new Labels({ labeledFrames: [lf0, lf1], skeletons: [sk], videos: [video] });
    const store = useAppStore.getState();
    store.setLabels(labels, "t.slp");
    store.setVideo(video);
    store.setFrameIdx(0);
    store.setLabeledFrame(lf0);
    return { lf0, lf1, i0, labels };
  }
  const settings = { method: "shapes", nodeRadius: 3, edgeRadius: 2 };

  it("adds a mask on this frame in one undo step", async () => {
    const { lf0, lf1, i0 } = setup();
    await ctx.execute(MasksFromPoses, { settings, scope: "frame" });
    expect(lf0.masks).toHaveLength(1);
    expect(lf0.masks[0].instance).toBe(i0);
    expect(lf1.masks).toHaveLength(0);
    expect(ctx.undo()).toBe(true);
    expect(lf0.masks).toHaveLength(0);
  });

  it("adds masks on every frame, and running it again adds none", async () => {
    const { labels } = setup();
    // An all-frames undo restores copies of the frames, so always read them fresh.
    const counts = () => labels.labeledFrames.map((f) => f.masks.length);
    await ctx.execute(MasksFromPoses, { settings, scope: "project" });
    expect(counts()).toEqual([1, 1]);
    await ctx.execute(MasksFromPoses, { settings, scope: "project" });
    expect(counts()).toEqual([1, 1]);
    expect(ctx.undo()).toBe(true);
    expect(counts()).toEqual([0, 0]);
  });

  it("does nothing with settings that make no mask", async () => {
    const { lf0 } = setup();
    await ctx.execute(MasksFromPoses, { settings: { method: "shapes", nodeRadius: 0, edgeRadius: 0 } });
    expect(lf0.masks).toHaveLength(0);
    expect(ctx.undo()).toBe(false);
  });

  it("is a frame-level autosave edit on one frame, structural on the whole project", () => {
    setup();
    expect(classifyDirty(ctx.takeSnapshot("MasksFromPoses")).kind).toBe("frames");
    expect(classifyDirty(ctx.takeAllFramesSnapshot("MasksFromPoses")).kind).toBe("structural");
  });
});
