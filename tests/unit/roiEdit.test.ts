/**
 * Regions of interest: geometry helpers, overlay building and hit-testing,
 * and the ROI commands (each one undo step; frame ROIs are frame-level
 * autosave edits, static ROIs structural), plus a save round-trip through
 * sleap-io.js's own writer.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Labels,
  LabeledFrame,
  Instance,
  PredictedROI,
  Video,
  Skeleton,
  Track,
  UserROI,
  loadSlp,
  saveSlpToBytes,
  type Geometry,
} from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import {
  AcceptRoi,
  AddRoi,
  DeleteRoi,
  SetRoiGeometry,
  SetRoiProps,
  SetRoiScope,
  STATIC_ROI_SNAPSHOT,
  staticRoisFor,
} from "@/commands/roiCommands";
import { useAppStore } from "@/stores/appStore";
import { classifyDirty } from "@/lib/autosaveDirty";
import {
  dropRepeatedVertices,
  geometryKind,
  geometryParts,
  hitGeometry,
  pointGeometry,
  pointInPolygon,
  polygonClickAction,
  polygonFromVertices,
  translateGeometry,
} from "@/lib/roiGeometry";
import { buildRenderedRois, hitTestRoi, roiCaption, STATIC_ROI_COLOR } from "@/canvas/RoiRenderer";
import { listedRois } from "@/components/panels/RoiList";
import { DEFAULT_SHORTCUTS } from "@/lib/shortcuts";
import { PERSISTED_KEYS } from "@/stores/appStore";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const square: Geometry = polygonFromVertices([[10, 10], [50, 10], [50, 50], [10, 50]]);

describe("roi geometry", () => {
  it("polygonFromVertices closes the ring", () => {
    expect(square).toEqual({ type: "Polygon", coordinates: [[[10, 10], [50, 10], [50, 50], [10, 50], [10, 10]]] });
  });

  it("translateGeometry returns a new, moved geometry and leaves the original alone", () => {
    const moved = translateGeometry(square, 5, -2);
    expect(moved).not.toBe(square);
    expect((moved as { coordinates: number[][][] }).coordinates[0][0]).toEqual([15, 8]);
    expect((square as { coordinates: number[][][] }).coordinates[0][0]).toEqual([10, 10]);
    expect(translateGeometry(pointGeometry(1, 2), 1, 1)).toEqual({ type: "Point", coordinates: [2, 3] });
    const coll: Geometry = { type: "GeometryCollection", geometries: [pointGeometry(0, 0), { type: "LineString", coordinates: [[0, 0], [1, 1]] }] };
    expect(translateGeometry(coll, 1, 0)).toEqual({
      type: "GeometryCollection",
      geometries: [pointGeometry(1, 0), { type: "LineString", coordinates: [[1, 0], [2, 1]] }],
    });
  });

  it("geometryParts flattens every geometry type", () => {
    const multi: Geometry = { type: "MultiPolygon", coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]], [[[5, 5], [6, 5], [6, 6], [5, 5]]]] };
    expect(geometryParts(multi).polygons).toHaveLength(2);
    expect(geometryParts({ type: "MultiPoint", coordinates: [[1, 1], [2, 2]] }).points).toHaveLength(2);
    expect(geometryParts(pointGeometry(3, 4), (x, y) => [x - 1, y - 1]).points).toEqual([[2, 3]]);
    expect(geometryKind(square)).toBe("polygon");
    expect(geometryKind(pointGeometry(0, 0))).toBe("point");
  });

  it("pointInPolygon honors holes", () => {
    const rings: [number, number][][] = [
      [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]],
      [[40, 40], [60, 40], [60, 60], [40, 60], [40, 40]],
    ];
    expect(pointInPolygon(10, 10, rings)).toBe(true);
    expect(pointInPolygon(50, 50, rings)).toBe(false);
    expect(pointInPolygon(150, 50, rings)).toBe(false);
  });

  it("hitGeometry: outline and points always, inside only with fillHit", () => {
    const parts = geometryParts(square);
    expect(hitGeometry(parts, 10, 30, 2, false)).toBe(true);
    expect(hitGeometry(parts, 30, 30, 2, false)).toBe(false);
    expect(hitGeometry(parts, 30, 30, 2, true)).toBe(true);
    expect(hitGeometry(geometryParts(pointGeometry(5, 5)), 6, 6, 2, false)).toBe(true);
    expect(hitGeometry(geometryParts(pointGeometry(5, 5)), 9, 9, 2, false)).toBe(false);
  });

  it("polygonClickAction closes on the first vertex once there are 3", () => {
    expect(polygonClickAction([[0, 0], [10, 0]], 0, 0, 2)).toBe("add");
    expect(polygonClickAction([[0, 0], [10, 0], [10, 10]], 1, 1, 2)).toBe("close");
    expect(polygonClickAction([[0, 0], [10, 0], [10, 10]], 5, 5, 2)).toBe("add");
  });

  it("dropRepeatedVertices removes a double-click's duplicate vertex", () => {
    expect(dropRepeatedVertices([[0, 0], [10, 0], [10, 10], [10.5, 10]], 2)).toEqual([[0, 0], [10, 0], [10, 10]]);
  });
});

describe("roi overlay", () => {
  const video = new Video({ filename: "/v/a.mp4", openBackend: false });
  const other = new Video({ filename: "/v/b.mp4", openBackend: false });

  it("staticRoisFor keeps this video's static ROIs and video-less ones", () => {
    const mine = new UserROI({ geometry: square, video });
    const theirs = new UserROI({ geometry: square, video: other });
    const all = new UserROI({ geometry: square });
    expect(staticRoisFor([mine, theirs, all], video).map((r) => r.index)).toEqual([0, 2]);
  });

  it("builds image-space parts, labels and selection; hit-test prefers the selected ROI", () => {
    const a = new UserROI({ geometry: square, name: "nest", video });
    const p = new PredictedROI({ geometry: pointGeometry(30, 30), category: "spout", video, score: 0.876 });
    const rendered = buildRenderedRois(
      [
        { roi: a, ref: { scope: "static", index: 0 } },
        { roi: p, ref: { scope: "frame", index: 0 } },
      ],
      { toImage: (x, y) => [x - 10, y - 10], colorFor: () => STATIC_ROI_COLOR, selected: { scope: "static", index: 0 } },
    );
    expect(rendered[0].parts.polygons[0][0][0]).toEqual([0, 0]);
    expect(rendered[0].isSelected).toBe(true);
    expect(rendered[0].isStatic).toBe(true);
    expect(rendered[1].isPredicted).toBe(true);
    expect(roiCaption(rendered[0])).toBe("nest");
    expect(roiCaption(rendered[1])).toBe("spout 0.88");
    // The point (20, 20 in image space) sits inside the selected square, which
    // is grabbed anywhere inside: the selected ROI wins.
    expect(hitTestRoi(rendered, 20, 20, 2)).toEqual({ scope: "static", index: 0 });
    // Unselected: the point is hit by its marker.
    rendered[0].isSelected = false;
    expect(hitTestRoi(rendered, 20, 20, 2)).toEqual({ scope: "frame", index: 0 });
    expect(hitTestRoi(rendered, 15, 25, 2)).toBeNull();
  });
});

describe("roi commands", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });

  function setup(withFrame = true) {
    const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
    const video = new Video({
      filename: "/v/main.mp4",
      backendMetadata: { shape: [10, 480, 640, 3] },
      openBackend: false,
    });
    const track = new Track("A");
    const inst = Instance.fromArray([[10, 10], [20, 20]], sk);
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
    const labels = new Labels({
      labeledFrames: withFrame ? [lf] : [],
      skeletons: [sk],
      videos: [video],
      tracks: [track],
    });
    const store = useAppStore.getState();
    store.setLabels(labels, "t.slp");
    store.setVideo(video);
    store.setFrameIdx(0);
    store.setLabeledFrame(withFrame ? lf : null);
    return { labels, lf, inst, track, video };
  }

  it("AddRoi (static) adds a user ROI on this video, selects it, and undo/redo it", async () => {
    const { labels, video } = setup();
    await ctx.execute(AddRoi, { geometry: square, scope: "static", name: "arena" });
    expect(labels.staticRois).toHaveLength(1);
    const roi = labels.staticRois[0];
    expect(roi).toBeInstanceOf(UserROI);
    expect(roi.video).toBe(video);
    expect(roi.name).toBe("arena");
    expect(useAppStore.getState().selectedRoi).toEqual({ scope: "static", index: 0 });
    expect(useAppStore.getState().hasChanges).toBe(true);
    expect(ctx.undo()).toBe(true);
    expect(labels.staticRois).toHaveLength(0);
    expect(ctx.redo()).toBe(true);
    expect(labels.staticRois).toHaveLength(1);
    expect(labels.staticRois[0].name).toBe("arena");
  });

  it("AddRoi on an unlabeled frame creates the frame, and undo removes it again", async () => {
    const { labels, video } = setup(false);
    await ctx.execute(AddRoi, { geometry: pointGeometry(3, 4), scope: "frame" });
    const lf = labels.find({ video, frameIdx: 0 })[0];
    expect(lf.rois).toHaveLength(1);
    expect(lf.rois[0].video).toBe(video);
    expect(useAppStore.getState().labeledFrame).toBe(lf);
    expect(ctx.undo()).toBe(true);
    expect(labels.find({ video, frameIdx: 0 })).toHaveLength(0);
  });

  it("AddRoi on an unlabeled frame as static creates no frame", async () => {
    const { labels, video } = setup(false);
    await ctx.execute(AddRoi, { geometry: pointGeometry(3, 4), scope: "static" });
    expect(labels.find({ video, frameIdx: 0 })).toHaveLength(0);
    expect(labels.staticRois).toHaveLength(1);
  });

  it("AddRoi ignores a degenerate polygon or non-finite point", async () => {
    const { labels, lf } = setup();
    await ctx.execute(AddRoi, { geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 1], [0, 0]]] } });
    await ctx.execute(AddRoi, { geometry: pointGeometry(Number.NaN, 1), scope: "static" });
    expect(lf.rois).toHaveLength(0);
    expect(labels.staticRois).toHaveLength(0);
  });

  it("SetRoiGeometry moves a static ROI; undo restores the old geometry object", async () => {
    const { labels } = setup();
    await ctx.execute(AddRoi, { geometry: square, scope: "static" });
    const moved = translateGeometry(square, 5, 5);
    await ctx.execute(SetRoiGeometry, { ref: { scope: "static", index: 0 }, geometry: moved });
    expect(labels.staticRois[0].geometry).toBe(moved);
    expect(ctx.undo()).toBe(true);
    expect(labels.staticRois[0].geometry).toEqual(square);
    expect(ctx.redo()).toBe(true);
    expect(labels.staticRois[0].geometry).toEqual(moved);
  });

  it("SetRoiGeometry moves a frame ROI; undo restores it", async () => {
    const { lf } = setup();
    lf.rois.push(new UserROI({ geometry: pointGeometry(1, 1) }));
    await ctx.execute(SetRoiGeometry, { ref: { scope: "frame", index: 0 }, geometry: pointGeometry(9, 9) });
    expect(lf.rois[0].geometry).toEqual(pointGeometry(9, 9));
    expect(ctx.undo()).toBe(true);
    expect(lf.rois[0].geometry).toEqual(pointGeometry(1, 1));
  });

  it("DeleteRoi removes a static or frame ROI and clears the selection; undo brings it back", async () => {
    const { labels, lf } = setup();
    labels.addStaticRoi(new UserROI({ geometry: square, name: "keep" }));
    labels.addStaticRoi(new UserROI({ geometry: square, name: "gone" }));
    lf.rois.push(new UserROI({ geometry: pointGeometry(1, 1) }));
    useAppStore.getState().set("selectedRoi", { scope: "static", index: 1 });
    await ctx.execute(DeleteRoi, { ref: { scope: "static", index: 1 } });
    expect(labels.staticRois.map((r) => r.name)).toEqual(["keep"]);
    expect(useAppStore.getState().selectedRoi).toBeNull();
    await ctx.execute(DeleteRoi, { ref: { scope: "frame", index: 0 } });
    expect(lf.rois).toHaveLength(0);
    expect(ctx.undo()).toBe(true);
    expect(lf.rois).toHaveLength(1);
    expect(ctx.undo()).toBe(true);
    expect(labels.staticRois.map((r) => r.name)).toEqual(["keep", "gone"]);
  });

  it("SetRoiProps trims name/category and sets the track; undo restores the static list's values", async () => {
    const { labels, track } = setup();
    await ctx.execute(AddRoi, { geometry: square, scope: "static" });
    await ctx.execute(SetRoiProps, { ref: { scope: "static", index: 0 }, name: " spout ", category: " water ", track });
    expect(labels.staticRois[0].name).toBe("spout");
    expect(labels.staticRois[0].category).toBe("water");
    expect(labels.staticRois[0].track).toBe(track);
    expect(ctx.undo()).toBe(true);
    expect(labels.staticRois[0].name).toBe("");
    expect(labels.staticRois[0].track).toBeNull();
  });

  it("AcceptRoi turns a predicted ROI into a user ROI, keeping its fields", async () => {
    const { lf, track } = setup();
    lf.rois.push(new PredictedROI({ geometry: square, name: "n", category: "c", track, score: 0.5 }));
    await ctx.execute(AcceptRoi, { ref: { scope: "frame", index: 0 } });
    expect(lf.rois[0]).toBeInstanceOf(UserROI);
    expect(lf.rois[0]).not.toBeInstanceOf(PredictedROI);
    expect([lf.rois[0].name, lf.rois[0].category, lf.rois[0].track]).toEqual(["n", "c", track]);
    expect(ctx.undo()).toBe(true);
    expect(lf.rois[0]).toBeInstanceOf(PredictedROI);
  });

  it("SetRoiScope moves an ROI between this frame and every frame, as one undo step", async () => {
    const { labels, lf, inst, video } = setup();
    lf.rois.push(new UserROI({ geometry: square, name: "nest", instance: inst }));
    await ctx.execute(SetRoiScope, { ref: { scope: "frame", index: 0 }, scope: "static" });
    expect(lf.rois).toHaveLength(0);
    expect(labels.staticRois).toHaveLength(1);
    expect(labels.staticRois[0].name).toBe("nest");
    expect(labels.staticRois[0].video).toBe(video);
    expect(labels.staticRois[0].instance).toBeNull();
    expect(useAppStore.getState().selectedRoi).toEqual({ scope: "static", index: 0 });

    expect(ctx.undo()).toBe(true);
    expect(labels.staticRois).toHaveLength(0);
    expect(lf.rois).toHaveLength(1);
    expect(lf.rois[0].instance).toBe(lf.instances[0]);

    expect(ctx.redo()).toBe(true);
    await ctx.execute(SetRoiScope, { ref: { scope: "static", index: 0 }, scope: "frame" });
    expect(labels.staticRois).toHaveLength(0);
    expect(labels.find({ video, frameIdx: 0 })[0].rois[0].name).toBe("nest");
  });

  it("a bad ref is a no-op", async () => {
    const { labels, lf } = setup();
    await ctx.execute(DeleteRoi, { ref: { scope: "frame", index: 3 } });
    await ctx.execute(DeleteRoi, { ref: { scope: "nope", index: 0 } });
    await ctx.execute(SetRoiGeometry, { ref: { scope: "static", index: 0 }, geometry: square });
    expect(lf.rois).toHaveLength(0);
    expect(labels.staticRois).toHaveLength(0);
  });

  it("frame ROI edits are frame-level autosave edits; static ones are structural", async () => {
    setup();
    for (const name of ["AddRoi", "SetRoiGeometry", "DeleteRoi", "SetRoiProps", "AcceptRoi"]) {
      expect(classifyDirty(ctx.takeSnapshot(name)).kind).toBe("frames");
    }
    expect(classifyDirty(ctx.takeStaticRoiSnapshot(STATIC_ROI_SNAPSHOT)).kind).toBe("structural");
  });

  it("listedRois lists this video's static ROIs, then the frame's", () => {
    const { labels, lf, video } = setup();
    labels.addStaticRoi(new UserROI({ geometry: square, video }));
    lf.rois.push(new UserROI({ geometry: pointGeometry(1, 1) }));
    expect(listedRois(labels._staticRois, video, lf).map((r) => r.ref)).toEqual([
      { scope: "static", index: 0 },
      { scope: "frame", index: 0 },
    ]);
  });

  it("drawn ROIs survive a save and reopen through sleap-io.js", async () => {
    const { labels, video } = setup();
    await ctx.execute(AddRoi, { geometry: square, scope: "static", name: "arena", category: "arena" });
    await ctx.execute(AddRoi, { geometry: pointGeometry(30.5, 40.25), scope: "frame", name: "food" });
    const reopened = await loadSlp(await saveSlpToBytes(labels), { openVideos: false });
    expect(reopened.staticRois).toHaveLength(1);
    expect(reopened.staticRois[0].geometry).toEqual(square);
    expect(reopened.staticRois[0].name).toBe("arena");
    expect(reopened.staticRois[0].category).toBe("arena");
    expect(reopened.staticRois[0].video).toBe(reopened.videos[0]);
    const lf = reopened.find({ video: reopened.videos[0], frameIdx: 0 })[0];
    expect(lf.rois).toHaveLength(1);
    expect(lf.rois[0].geometry).toEqual(pointGeometry(30.5, 40.25));
    expect(lf.rois[0].name).toBe("food");
    expect(video).toBeDefined();
  });
});

describe("roi tool settings", () => {
  it("O toggles the ROI tool and the display/scope choices persist", () => {
    expect(DEFAULT_SHORTCUTS["roi tool"]).toBe("KeyO");
    expect(PERSISTED_KEYS).toContain("showRois");
    expect(PERSISTED_KEYS).toContain("roiToolScope");
    expect(PERSISTED_KEYS).not.toContain("roiTool");
  });
});
