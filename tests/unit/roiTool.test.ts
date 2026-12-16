/**
 * Vector ROIs (#155), as in the vibes labelroi app: geometry (building,
 * editing vertices, measuring, hit-testing), the ROI commands (frame ROIs and
 * static whole-video ROIs, each one undo step, with the right autosave class),
 * the autosave journal, and the renderer's pure mapping.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Labels,
  LabeledFrame,
  Instance,
  Video,
  Skeleton,
  Track,
  UserROI,
  PredictedROI,
  UserSegmentationMask,
  type Geometry,
} from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import {
  AcceptRoi,
  AddRoi,
  DeleteRoi,
  RoiToMask,
  STATIC_ROI_STEP,
  SetRoiGeometry,
  SetRoiProps,
  staticRoiList,
  staticRoisFor,
} from "@/commands/roiCommands";
import { useAppStore } from "@/stores/appStore";
import { classifyDirty } from "@/lib/autosaveDirty";
import { applyDeltas, buildBaseIndex, encodeFrameDelta, type FrameDelta } from "@/lib/autosaveJournal";
import { frameHasAdvancedInstanceFields } from "@/lib/incrementalAutosave";
import {
  geometryPerimeter,
  geometryRings,
  isEditableGeometry,
  lineGeometry,
  moveVertex,
  parseRoiKey,
  polygonGeometry,
  removeVertex,
  roiKey,
  roiKeyAt,
  roiVertexAt,
  shapeGeometry,
  shapeLabel,
  vertexCount,
  type HitRoi,
  type Pt,
} from "@/lib/roiGeometry";
import { buildRenderedRois, withDraggedVertex } from "@/canvas/RoiRenderer";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const square = (x0: number, y0: number, x1: number, y1: number): Pt[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

describe("ROI geometry", () => {
  it("keys name an ROI by list and index", () => {
    expect(roiKey({ static: true, index: 3 })).toBe("s3");
    expect(parseRoiKey("f0")).toEqual({ static: false, index: 0 });
    expect(parseRoiKey("x1")).toBeNull();
    expect(parseRoiKey(null)).toBeNull();
  });

  it("a polygon's ring is closed; too few points make no shape", () => {
    expect(polygonGeometry(square(0, 0, 2, 2))).toEqual({
      type: "Polygon",
      coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]],
    });
    expect(shapeGeometry("polygon", [[0, 0], [1, 1]])).toBeNull();
    expect(shapeGeometry("polyline", [[0, 0]])).toBeNull();
    expect(shapeGeometry("polyline", [[0, 0], [3, 4]])).toEqual(lineGeometry([[0, 0], [3, 4]]));
  });

  it("rings drop a closed ring's duplicate vertex and keep holes", () => {
    const donut: Geometry = {
      type: "Polygon",
      coordinates: [
        [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
        [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]],
      ],
    };
    const rings = geometryRings(donut);
    expect(rings).toHaveLength(2);
    expect(rings[0]).toEqual({ points: square(0, 0, 10, 10), closed: true });
    expect(geometryRings({ type: "Point", coordinates: [1, 2] })).toEqual([{ points: [[1, 2]], closed: false }]);
    expect(isEditableGeometry(donut)).toBe(true);
    expect(isEditableGeometry({ type: "Point", coordinates: [1, 2] })).toBe(false);
  });

  it("measures like labelroi: perimeter (closing edge included) and vertex count", () => {
    const rect = polygonGeometry([[100, 200], [300, 200], [300, 400], [100, 400]]);
    expect(geometryPerimeter(rect)).toBe(800);
    expect(vertexCount(rect)).toBe(4);
    expect(new UserROI({ geometry: rect }).area).toBe(40000);
    const line = lineGeometry([[500, 300], [700, 500]]);
    expect(geometryPerimeter(line)).toBeCloseTo(282.84, 1);
    expect(vertexCount(line)).toBe(2);
    expect(shapeLabel(rect)).toBe("polygon");
    expect(shapeLabel(line)).toBe("polyline");
  });

  it("moving a polygon's first vertex keeps the ring closed, in a new geometry", () => {
    const g = polygonGeometry(square(0, 0, 10, 10));
    const moved = moveVertex(g, 0, 0, [-5, -5])!;
    expect(moved).not.toBe(g);
    expect((moved as { coordinates: number[][][] }).coordinates[0]).toEqual([
      [-5, -5], [10, 0], [10, 10], [0, 10], [-5, -5],
    ]);
    expect((g as { coordinates: number[][][] }).coordinates[0][0]).toEqual([0, 0]); // untouched
    expect(moveVertex(lineGeometry([[0, 0], [1, 1]]), 0, 1, [5, 5])).toEqual(lineGeometry([[0, 0], [5, 5]]));
    expect(moveVertex(g, 0, 9, [1, 1])).toBeNull();
  });

  it("removing a vertex stops at 3 for a polygon and 2 for a polyline", () => {
    const g = polygonGeometry(square(0, 0, 10, 10));
    const tri = removeVertex(g, 0, 1)!;
    expect(vertexCount(tri)).toBe(3);
    expect(removeVertex(tri, 0, 0)).toBeNull();
    const line = lineGeometry([[0, 0], [1, 1], [2, 0]]);
    expect(vertexCount(removeVertex(line, 0, 1)!)).toBe(2);
    expect(removeVertex(lineGeometry([[0, 0], [1, 1]]), 0, 0)).toBeNull();
  });

  it("hit-tests: inside a polygon (not its hole), near a polyline, selected ROI first", () => {
    const a: HitRoi = { key: "s0", rings: [{ points: square(0, 0, 10, 10), closed: true }], editable: true };
    const b: HitRoi = { key: "f0", rings: [{ points: square(5, 5, 15, 15), closed: true }], editable: true };
    const line: HitRoi = { key: "f1", rings: [{ points: [[20, 0], [30, 0]], closed: false }], editable: true };
    const rois = [a, b, line];
    expect(roiKeyAt(rois, 7, 7, 1)).toBe("f0"); // topmost
    expect(roiKeyAt(rois, 7, 7, 1, "s0")).toBe("s0"); // selected wins where it covers
    expect(roiKeyAt(rois, 25, 0.5, 1)).toBe("f1");
    expect(roiKeyAt(rois, 25, 5, 1)).toBeNull();
    const donut: HitRoi = {
      key: "s1",
      rings: [{ points: square(0, 0, 10, 10), closed: true }, { points: square(4, 4, 6, 6), closed: true }],
      editable: true,
    };
    expect(roiKeyAt([donut], 5, 5, 0.1)).toBeNull();
    expect(roiVertexAt(rois, 10.5, 0.5, 2)).toEqual({ key: "s0", ring: 0, vertex: 1 });
    expect(roiVertexAt(rois, 15, 15, 2)).toEqual({ key: "f0", ring: 0, vertex: 2 });
    expect(roiVertexAt([{ ...a, editable: false }], 0, 0, 2)).toBeNull();
  });
});

describe("ROI rendering (pure)", () => {
  it("maps geometry to image coordinates, keeping ring indices, with a dragged vertex", () => {
    const video = new Video({ filename: "/v.mp4", openBackend: false });
    const roi = new PredictedROI({ geometry: polygonGeometry(square(100, 100, 110, 110)), score: 0.8, name: "arena" });
    const [r] = buildRenderedRois([{ key: "s0", roi, isStatic: true }], {
      toImage: (x, y) => [x - 100, y - 100],
      colorFor: () => [1, 2, 3],
      selectedKey: "s0",
    });
    expect(r.rings[0].points).toEqual(square(0, 0, 10, 10));
    expect([r.isPredicted, r.score, r.label, r.isSelected, r.isStatic]).toEqual([true, 0.8, "arena", true, true]);
    const [d] = withDraggedVertex([r], { key: "s0", ring: 0, vertex: 2, at: [20, 20] });
    expect(d.rings[0].points[2]).toEqual([20, 20]);
    expect(r.rings[0].points[2]).toEqual([10, 10]);
    void video;
  });
});

describe("ROI commands", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });

  function setup(withFrame = true) {
    const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
    const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, 40, 50, 3] }, openBackend: false });
    const other = new Video({ filename: "/v/other.mp4", backendMetadata: { shape: [10, 40, 50, 3] }, openBackend: false });
    const track = new Track("A");
    const inst = Instance.fromArray([[10, 10], [20, 20]], sk);
    inst.track = track;
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
    const labels = new Labels({
      labeledFrames: withFrame ? [lf] : [],
      skeletons: [sk],
      videos: [video, other],
      tracks: [track],
    });
    const store = useAppStore.getState();
    store.setLabels(labels, "t.slp");
    store.setVideo(video);
    store.setFrameIdx(0);
    store.setLabeledFrame(withFrame ? lf : null);
    return { labels, lf, inst, track, video, other };
  }

  it("AddRoi on the frame: a user ROI named 'ROI 1', linked to the instance and its track; one undo step", async () => {
    const { lf, inst, track } = setup();
    await ctx.execute(AddRoi, { geometry: polygonGeometry(square(5, 5, 25, 25)), instance: inst });
    expect(lf.rois).toHaveLength(1);
    const r = lf.rois[0];
    expect(r).toBeInstanceOf(UserROI);
    expect([r.name, r.instance, r.track, r.video]).toEqual(["ROI 1", inst, track, null]);
    expect(useAppStore.getState().selectedRoiKey).toBeNull();
    expect(useAppStore.getState().hasChanges).toBe(true);
    expect(ctx.undo()).toBe(true);
    expect(lf.rois).toHaveLength(0);
    expect(ctx.redo()).toBe(true);
    expect(lf.rois).toHaveLength(1);
  });

  it("AddRoi creates the frame on an unlabeled frame; undo removes it again", async () => {
    const { labels } = setup(false);
    await ctx.execute(AddRoi, { geometry: lineGeometry([[0, 0], [5, 5]]) });
    expect(labels.labeledFrames).toHaveLength(1);
    expect(labels.labeledFrames[0].rois[0].geometry.type).toBe("LineString");
    expect(ctx.undo()).toBe(true);
    expect(labels.labeledFrames).toHaveLength(0);
  });

  it("a static (whole-video) ROI goes on the current video, shows on every frame of it, and undo/redo restore it", async () => {
    const { labels, lf, video, other } = setup();
    await ctx.execute(AddRoi, { geometry: polygonGeometry(square(0, 0, 30, 30)), static: true, instance: lf.instances[0] });
    expect(labels.staticRois).toHaveLength(1);
    const r = labels.staticRois[0];
    expect([r.video, r.instance, r.name]).toEqual([video, null, "ROI 1"]);
    expect(lf.rois).toHaveLength(0);
    expect(staticRoisFor(labels, video)).toHaveLength(1);
    expect(staticRoisFor(labels, other)).toHaveLength(0);

    // A second (frame) ROI is numbered after the static one shown here.
    await ctx.execute(AddRoi, { geometry: polygonGeometry(square(1, 1, 3, 3)) });
    expect(lf.rois[0].name).toBe("ROI 2");

    expect(ctx.undo()).toBe(true); // the frame ROI
    expect(ctx.undo()).toBe(true); // the static ROI
    expect(labels.staticRois).toHaveLength(0);
    expect(ctx.redo()).toBe(true);
    expect(labels.staticRois).toHaveLength(1);
    expect(labels.staticRois[0].geometry).toEqual(polygonGeometry(square(0, 0, 30, 30)));
  });

  it("frame ROI edits are frame-level for the autosave; static ROI edits are structural", async () => {
    setup();
    for (const name of ["AddRoi", "SetRoiGeometry", "DeleteRoi", "SetRoiProps", "AcceptRoi", "RoiToMask"]) {
      expect(classifyDirty(ctx.takeSnapshot(name)).kind).toBe("frames");
    }
    expect(classifyDirty(ctx.takeSnapshot(STATIC_ROI_STEP)).kind).toBe("structural");
  });

  it("SetRoiGeometry replaces the geometry; a predicted ROI becomes a user ROI", async () => {
    const { lf, track } = setup();
    lf.rois.push(new PredictedROI({ geometry: polygonGeometry(square(0, 0, 10, 10)), score: 0.9, track, name: "p" }));
    const g = moveVertex(lf.rois[0].geometry, 0, 2, [20, 20])!;
    await ctx.execute(SetRoiGeometry, { key: "f0", geometry: g });
    expect(lf.rois[0]).toBeInstanceOf(UserROI);
    expect([lf.rois[0].geometry, lf.rois[0].track, lf.rois[0].name]).toEqual([g, track, "p"]);
    expect(ctx.undo()).toBe(true);
    expect(lf.rois[0]).toBeInstanceOf(PredictedROI);
  });

  it("SetRoiGeometry on a static ROI is undoable", async () => {
    const { labels, video } = setup();
    staticRoiList(labels).push(new UserROI({ geometry: polygonGeometry(square(0, 0, 10, 10)), video }));
    const g = removeVertex(labels.staticRois[0].geometry, 0, 0)!;
    await ctx.execute(SetRoiGeometry, { key: "s0", geometry: g });
    expect(vertexCount(labels.staticRois[0].geometry)).toBe(3);
    expect(ctx.undo()).toBe(true);
    expect(vertexCount(labels.staticRois[0].geometry)).toBe(4);
  });

  it("DeleteRoi removes a frame or static ROI; undo brings it back", async () => {
    const { labels, lf, video } = setup();
    lf.rois.push(new UserROI({ geometry: polygonGeometry(square(0, 0, 10, 10)) }));
    staticRoiList(labels).push(new UserROI({ geometry: polygonGeometry(square(0, 0, 10, 10)), video }));
    useAppStore.getState().set("selectedRoiKey", "s0");
    await ctx.execute(DeleteRoi, { key: "s0" });
    expect(labels.staticRois).toHaveLength(0);
    expect(useAppStore.getState().selectedRoiKey).toBeNull();
    await ctx.execute(DeleteRoi, { key: "f0" });
    expect(lf.rois).toHaveLength(0);
    expect(ctx.undo()).toBe(true);
    expect(lf.rois).toHaveLength(1);
    expect(ctx.undo()).toBe(true);
    expect(labels.staticRois).toHaveLength(1);
  });

  it("SetRoiProps sets name / category / track, and links an instance on frame ROIs only", async () => {
    const { labels, lf, inst, track, video } = setup();
    lf.rois.push(new UserROI({ geometry: polygonGeometry(square(0, 0, 10, 10)) }));
    staticRoiList(labels).push(new UserROI({ geometry: polygonGeometry(square(0, 0, 10, 10)), video }));
    await ctx.execute(SetRoiProps, { key: "f0", name: " feeder ", category: "object", instance: inst });
    expect([lf.rois[0].name, lf.rois[0].category, lf.rois[0].instance, lf.rois[0].track]).toEqual([
      "feeder", "object", inst, track,
    ]);
    await ctx.execute(SetRoiProps, { key: "s0", name: "arena", instance: inst });
    expect([labels.staticRois[0].name, labels.staticRois[0].instance]).toEqual(["arena", null]);
    expect(ctx.undo()).toBe(true);
    expect(labels.staticRois[0].name).toBe("");
  });

  it("AcceptRoi turns a predicted ROI into a user ROI in place", async () => {
    const { lf } = setup();
    lf.rois.push(new PredictedROI({ geometry: polygonGeometry(square(0, 0, 10, 10)), score: 0.5 }));
    await ctx.execute(AcceptRoi, { key: "f0" });
    expect(lf.rois[0]).toBeInstanceOf(UserROI);
  });

  it("RoiToMask fills a frame polygon into a mask on the frame's grid and replaces the ROI", async () => {
    const { lf, inst, track } = setup();
    lf.rois.push(
      new UserROI({ geometry: polygonGeometry(square(5, 5, 15, 15)), name: "m", category: "mouse", instance: inst, track }),
    );
    await ctx.execute(RoiToMask, { key: "f0", height: 40, width: 50 });
    expect(lf.rois).toHaveLength(0);
    expect(lf.masks).toHaveLength(1);
    const m = lf.masks[0];
    expect(m).toBeInstanceOf(UserSegmentationMask);
    expect([m.height, m.width, m.area]).toEqual([40, 50, 100]);
    expect([m.name, m.category, m.instance, m.track, m.source]).toEqual(["m", "mouse", inst, track, "roi"]);
    expect(useAppStore.getState().selectedMaskIdx).toBe(0);
    expect(ctx.undo()).toBe(true);
    expect([lf.rois.length, lf.masks.length]).toEqual([1, 0]);
  });

  it("RoiToMask names the mask as its category's next instance unless the ROI was named by hand", async () => {
    const { lf } = setup();
    lf.masks.push(UserSegmentationMask.fromArray(new Uint8Array(40 * 50).fill(1), 40, 50, { name: "spout 1", category: "spout" }));
    lf.rois.push(
      new UserROI({ geometry: polygonGeometry(square(0, 0, 10, 10)), name: "ROI 3", category: "spout" }),
      new UserROI({ geometry: polygonGeometry(square(0, 0, 10, 10)), name: "arena", category: "spout" }),
      new UserROI({ geometry: polygonGeometry(square(0, 0, 10, 10)), name: "ROI 4" }),
    );
    // The automatic "ROI 3" with category spout becomes the frame's next spout.
    await ctx.execute(RoiToMask, { key: "f0", height: 40, width: 50 });
    // "arena" (typed by hand) stays, category or not.
    await ctx.execute(RoiToMask, { key: "f0", height: 40, width: 50 });
    // With no category there's no instance to number: the ROI's name stays.
    await ctx.execute(RoiToMask, { key: "f0", height: 40, width: 50 });
    expect(lf.masks.map((m) => [m.name, m.category])).toEqual([
      ["spout 1", "spout"],
      ["spout 2", "spout"],
      ["arena", "spout"],
      ["ROI 4", ""],
    ]);
  });

  it("RoiToMask on a static ROI keeps the ROI and adds the mask at a cropped video's offset", async () => {
    const { labels, lf, video } = setup();
    staticRoiList(labels).push(new UserROI({ geometry: polygonGeometry(square(105, 205, 115, 215)), video }));
    await ctx.execute(RoiToMask, { key: "s0", height: 40, width: 50, offset: [100, 200] });
    expect(labels.staticRois).toHaveLength(1);
    expect(lf.masks[0].offset).toEqual([100, 200]);
    expect(lf.masks[0].bbox).toEqual({ x: 105, y: 205, width: 10, height: 10 });
    // A mask on this frame only: a frame-level step.
    expect(classifyDirty(ctx.takeSnapshot("RoiToMask")).kind).toBe("frames");
  });

  it("a polyline can't become a mask; bad params are no-ops", async () => {
    const { lf } = setup();
    lf.rois.push(new UserROI({ geometry: lineGeometry([[0, 0], [10, 10]]) }));
    await ctx.execute(RoiToMask, { key: "f0", height: 40, width: 50 });
    expect([lf.rois.length, lf.masks.length]).toEqual([1, 0]);
    await ctx.execute(AddRoi, { geometry: { type: "Nope" } });
    await ctx.execute(DeleteRoi, { key: "f9" });
    await ctx.execute(SetRoiGeometry, { key: "bad", geometry: polygonGeometry(square(0, 0, 1, 1)) });
    expect(lf.rois).toHaveLength(1);
    expect(ctx.undo()).toBe(false); // nothing recorded
  });
});

describe("autosave journal keeps frame ROIs", () => {
  function setup() {
    const sk = new Skeleton({ nodes: ["a"], name: "s" });
    const video = new Video({ filename: "/v.mp4", openBackend: false });
    const track = new Track("A");
    const inst = Instance.fromArray([[1, 1]], sk);
    const pred = new PredictedROI({ geometry: lineGeometry([[0, 0], [5, 5]]), score: 0.6, name: "path" });
    const user = new UserROI({
      geometry: polygonGeometry(square(0, 0, 4, 4)),
      instance: inst,
      track,
      category: "feeder",
      name: "f",
      source: "polygon tool",
    });
    const lf0 = new LabeledFrame({ video, frameIdx: 0, instances: [inst], rois: [pred, user] });
    const labels = new Labels({ labeledFrames: [lf0], skeletons: [sk], videos: [video], tracks: [track] });
    return { labels, lf0, pred, user };
  }

  it("round-trips geometry, predicted score, links and metadata, re-linked to replayed instances", () => {
    const { labels, lf0 } = setup();
    const delta = JSON.parse(JSON.stringify(encodeFrameDelta(lf0, buildBaseIndex(labels)))) as FrameDelta;
    expect(delta.ro).toHaveLength(2);
    lf0.rois = [];
    applyDeltas(labels, [delta]);
    const lf = labels.labeledFrames[0];
    const [p, u] = lf.rois;
    expect(p).toBeInstanceOf(PredictedROI);
    expect((p as PredictedROI).score).toBe(0.6);
    expect(p.geometry).toEqual(lineGeometry([[0, 0], [5, 5]]));
    expect(u).toBeInstanceOf(UserROI);
    expect(u.geometry).toEqual(polygonGeometry(square(0, 0, 4, 4)));
    expect([u.track, u.instance, u.category, u.name, u.source]).toEqual([
      labels.tracks[0], lf.instances[0], "feeder", "f", "polygon tool",
    ]);
  });

  it("a delta written before ROIs were recorded leaves them alone", () => {
    const { labels, lf0, pred, user } = setup();
    const delta = encodeFrameDelta(lf0, buildBaseIndex(labels));
    delete delta.ro;
    applyDeltas(labels, [delta]);
    expect(labels.labeledFrames[0].rois).toEqual([pred, user]);
  });

  it("escalates to a full snapshot for ROI fields the delta can't hold", () => {
    const { lf0, user } = setup();
    expect(frameHasAdvancedInstanceFields(lf0)).toBe(false);
    user.categoryScore = 0.9;
    expect(frameHasAdvancedInstanceFields(lf0)).toBe(true);
  });
});
