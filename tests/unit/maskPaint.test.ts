/**
 * Mask brush, eraser, and polygons that make masks: the stroke rasterizer,
 * the brush-size steps, the AddMaskPolygon / PaintMask commands (each one undo
 * step, each a frame-level autosave edit) and the tool hints.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import {
  Labels,
  LabeledFrame,
  Instance,
  Video,
  Skeleton,
  UserSegmentationMask,
  PredictedSegmentationMask,
  encodeRle,
} from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import { AddCategory, AddMaskPolygon, PaintMask, SetMaskProps } from "@/commands/maskCommands";
import { addCategory, categoryNames, isAutoRoiName, isInstanceName, nextInstanceName } from "@/lib/maskInstances";
import { startNewMaskInstance } from "@/components/video/MaskCategorySelect";
import { toast } from "@/lib/notify";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { useAppStore } from "@/stores/appStore";
import { classifyDirty } from "@/lib/autosaveDirty";
import { DEFAULT_SHORTCUTS } from "@/lib/shortcuts";
import { BRUSH_SIZE_MAX, BRUSH_SIZE_MIN, stepBrushSize, strokeRaster, type MaskGrid } from "@/lib/maskPolygon";
import { paintHint } from "@/components/panels/MaskList";
import { roiToolHint } from "@/components/panels/RoiList";
import { maskPolygonHint } from "@/lib/maskToolHints";
import { polygonToolOn, togglePolygonTool } from "@/lib/polygonTools";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const H = 40;
const W = 50;
const GRID: MaskGrid = { height: H, width: W, scale: [1, 1], offset: [0, 0] };
const area = (r: ArrayLike<number>) => Array.from(r).filter(Boolean).length;

describe("strokeRaster", () => {
  it("paints a disc for one point, about πr²", () => {
    const r = strokeRaster([[25, 20]], 5, GRID);
    expect(Math.abs(area(r) - Math.PI * 25)).toBeLessThan(8);
    expect(r[20 * W + 25]).toBe(1);
    expect(r[20 * W + 31]).toBe(0);
  });

  it("paints a band along the path with round ends", () => {
    const r = strokeRaster([[10, 20], [40, 20]], 3, GRID);
    // A 30 px long, 6 px wide band plus two half discs.
    const expected = 30 * 6 + Math.PI * 9;
    expect(Math.abs(area(r) - expected)).toBeLessThan(15);
    expect(r[20 * W + 25]).toBe(1);
    expect(r[25 * W + 25]).toBe(0);
  });

  it("honors the grid's scale and offset, and clips at its edges", () => {
    // A half-resolution mask placed at (10, 10): pixel (c, r) covers source
    // (10 + 2c .. 12 + 2c). A stroke at source (20, 20) lands at pixel (5, 5).
    const half: MaskGrid = { height: 20, width: 25, scale: [0.5, 0.5], offset: [10, 10] };
    const r = strokeRaster([[20, 20]], 2, half);
    expect(r[4 * 25 + 4]).toBe(1);
    expect(area(r)).toBeLessThan(8);
    const edge = strokeRaster([[0, 0]], 4, GRID);
    expect(edge[0]).toBe(1);
    expect(area(edge)).toBeLessThan(Math.PI * 16);
  });

  it("paints a square tip: one point is a 2r × 2r square", () => {
    const r = strokeRaster([[25, 20]], 5, GRID, "square");
    expect(area(r)).toBe(100);
    expect(r[15 * W + 20]).toBe(1); // a corner pixel a disc would miss
    expect(r[15 * W + 19]).toBe(0);
  });

  it("sweeps a square tip along a diagonal path", () => {
    const r = strokeRaster([[10, 10], [30, 30]], 3, GRID, "square");
    // A side-s square swept by (dx, dy) covers s² + (|dx| + |dy|)·s.
    const expected = 6 * 6 + (20 + 20) * 6;
    expect(Math.abs(area(r) - expected)).toBeLessThan(30);
    expect(r[20 * W + 20]).toBe(1);
    expect(r[27 * W + 20]).toBe(0);
  });

  it("paints nothing for no points or a zero radius", () => {
    expect(area(strokeRaster([], 5, GRID))).toBe(0);
    expect(area(strokeRaster([[10, 10]], 0, GRID))).toBe(0);
  });
});

describe("stepBrushSize", () => {
  it("steps about 15% (at least 1 px) and clamps", () => {
    expect(stepBrushSize(16, 1)).toBe(18);
    expect(stepBrushSize(16, -1)).toBe(14);
    expect(stepBrushSize(3, 1)).toBe(4);
    expect(stepBrushSize(BRUSH_SIZE_MIN, -1)).toBe(BRUSH_SIZE_MIN);
    expect(stepBrushSize(BRUSH_SIZE_MAX, 1)).toBe(BRUSH_SIZE_MAX);
  });

  it("has D / E / , / . as its shortcuts", () => {
    expect(DEFAULT_SHORTCUTS["mask brush"]).toBe("KeyD");
    expect(DEFAULT_SHORTCUTS["mask eraser"]).toBe("KeyE");
    expect(DEFAULT_SHORTCUTS["brush smaller"]).toBe("Comma");
    expect(DEFAULT_SHORTCUTS["brush bigger"]).toBe("Period");
  });
});

describe("mask paint commands", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });

  function setup(withFrame = true) {
    const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
    const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, H, W, 3] }, openBackend: false });
    const inst = Instance.fromArray([[10, 10], [20, 20]], sk);
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
    const labels = new Labels({ labeledFrames: withFrame ? [lf] : [], skeletons: [sk], videos: [video] });
    const store = useAppStore.getState();
    store.setLabels(labels, "t.slp");
    store.setVideo(video);
    store.setFrameIdx(0);
    store.setLabeledFrame(withFrame ? lf : null);
    return { labels, lf, inst, video };
  }

  const frame = { height: H, width: W, offset: [0, 0] };

  it("AddMaskPolygon adds a user mask linked to the enclosed pose, selected; undo removes it", async () => {
    const { lf, inst } = setup();
    await ctx.execute(AddMaskPolygon, { points: [[5, 5], [25, 5], [25, 25], [5, 25]], ...frame, instance: inst });
    expect(lf.masks).toHaveLength(1);
    expect(lf.masks[0]).toBeInstanceOf(UserSegmentationMask);
    expect(lf.masks[0].area).toBe(400);
    expect(lf.masks[0].instance).toBe(inst);
    expect(lf.masks[0].source).toBe("polygon");
    expect(useAppStore.getState().selectedMaskIdx).toBe(0);
    expect(ctx.undo()).toBe(true);
    expect(lf.masks).toHaveLength(0);
  });

  it("AddMaskPolygon creates the frame when there is none, and skips an empty polygon", async () => {
    const { labels, video } = setup(false);
    await ctx.execute(AddMaskPolygon, { points: [[100, 100], [120, 100], [120, 120]], ...frame });
    expect(labels.find({ video, frameIdx: 0 })).toHaveLength(0);
    await ctx.execute(AddMaskPolygon, { points: [[5, 5], [15, 5], [15, 15], [5, 15]], ...frame });
    expect(labels.find({ video, frameIdx: 0 })[0].masks).toHaveLength(1);
  });

  it("PaintMask with no mask starts a new one, selected; the next stroke adds to it", async () => {
    const { lf } = setup();
    await ctx.execute(PaintMask, { points: [[10, 10]], radius: 3, op: "add", index: null, ...frame });
    expect(lf.masks).toHaveLength(1);
    expect(lf.masks[0].source).toBe("brush");
    const first = lf.masks[0].area;
    expect(useAppStore.getState().selectedMaskIdx).toBe(0);
    await ctx.execute(PaintMask, { points: [[30, 30], [40, 30]], radius: 3, op: "add", index: 0, ...frame });
    expect(lf.masks).toHaveLength(1);
    expect(lf.masks[0].area).toBeGreaterThan(first + 50);
    expect(ctx.undo()).toBe(true);
    expect(lf.masks[0].area).toBe(first);
  });

  it("PaintMask paints a square tip when asked", async () => {
    const { lf } = setup();
    await ctx.execute(PaintMask, { points: [[25, 20]], radius: 5, shape: "square", op: "add", index: null, ...frame });
    expect(lf.masks[0].area).toBe(100);
  });

  it("PaintMask erases, makes a predicted mask a user one, and deletes a mask erased to nothing", async () => {
    const { lf } = setup();
    const full = new Uint8Array(H * W);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) full[y * W + x] = 1;
    lf.masks.push(new PredictedSegmentationMask({ rleCounts: encodeRle(full, H, W), height: H, width: W, score: 0.8 }));
    await ctx.execute(PaintMask, { points: [[2, 2]], radius: 1.5, op: "cut", index: 0 });
    expect(lf.masks[0]).toBeInstanceOf(UserSegmentationMask);
    expect(lf.masks[0].area).toBeLessThan(100);
    await ctx.execute(PaintMask, { points: [[0, 5], [10, 5]], radius: 8, op: "cut", index: 0 });
    expect(lf.masks).toHaveLength(0);
    expect(useAppStore.getState().selectedMaskIdx).toBeNull();
    expect(ctx.undo()).toBe(true);
    expect(lf.masks).toHaveLength(1);
  });

  it("PaintMask ignores an eraser with no mask, and bad params", async () => {
    const { lf } = setup();
    await ctx.execute(PaintMask, { points: [[10, 10]], radius: 3, op: "cut", index: null, ...frame });
    await ctx.execute(PaintMask, { points: [[10, 10]], radius: 0, op: "add", index: null, ...frame });
    await ctx.execute(PaintMask, { points: [], radius: 3, op: "add", index: null, ...frame });
    await ctx.execute(PaintMask, { points: [[10, 10]], radius: 3, op: "add", index: 4, ...frame });
    expect(lf.masks).toHaveLength(0);
  });

  it("names new masks as the category's next instance on the frame", async () => {
    const { lf, inst } = setup();
    await ctx.execute(PaintMask, { points: [[5, 5]], radius: 2, op: "add", index: null, category: "mouse", ...frame });
    await ctx.execute(AddMaskPolygon, { points: [[20, 20], [30, 20], [30, 30]], ...frame, category: "mouse", instance: inst });
    await ctx.execute(PaintMask, { points: [[40, 30]], radius: 2, op: "add", index: null, category: " fly ", ...frame });
    await ctx.execute(PaintMask, { points: [[45, 35]], radius: 2, op: "add", index: null, ...frame });
    expect(lf.masks.map((m) => [m.category, m.name])).toEqual([
      ["mouse", "mouse 1"],
      ["mouse", "mouse 2"],
      ["fly", "fly 1"],
      ["", ""],
    ]);
    // Painting into an existing instance keeps its name.
    await ctx.execute(PaintMask, { points: [[6, 6]], radius: 2, op: "add", index: 0, category: "fly", ...frame });
    expect(lf.masks[0].name).toBe("mouse 1");
  });

  it("a new category renumbers an automatic instance name, and keeps one typed by hand", async () => {
    const { lf } = setup();
    for (const category of ["mouse", "mouse", "mouse"]) {
      useAppStore.getState().set("selectedMaskIdx", null);
      await ctx.execute(PaintMask, { points: [[5 + lf.masks.length * 10, 5]], radius: 2, op: "add", index: null, category, ...frame });
    }
    await ctx.execute(SetMaskProps, { index: 1, category: "fly" });
    expect(lf.masks.map((m) => [m.category, m.name])).toEqual([
      ["mouse", "mouse 1"],
      ["fly", "fly 1"],
      ["mouse", "mouse 3"],
    ]);
    await ctx.execute(SetMaskProps, { index: 2, name: "big one" });
    await ctx.execute(SetMaskProps, { index: 2, category: "fly" });
    expect([lf.masks[2].category, lf.masks[2].name]).toEqual(["fly", "big one"]);
    // Name and category in one edit: the given name wins.
    await ctx.execute(SetMaskProps, { index: 0, category: "fly", name: "mine" });
    expect([lf.masks[0].category, lf.masks[0].name]).toEqual(["fly", "mine"]);
  });

  it("AddCategory adds to the project's list, marks the project for a full save, and isn't an undo step", async () => {
    const { labels } = setup();
    dirtyFrameTracker.drain();
    await ctx.execute(AddCategory, { name: " mouse " });
    await ctx.execute(AddCategory, { name: "Mouse" });
    await ctx.execute(AddCategory, { name: "  " });
    expect(labels.categories.map((c) => c.name)).toEqual(["mouse"]);
    expect(dirtyFrameTracker.needsFullSnapshot).toBe(true);
    expect(ctx.undo()).toBe(false);
  });

  it("both are frame-level edits for the incremental autosave", () => {
    setup();
    for (const name of ["AddMaskPolygon", "PaintMask"]) {
      expect(classifyDirty(ctx.takeSnapshot(name)).kind).toBe("frames");
    }
  });
});

describe("tool hints", () => {
  it("say what a stroke will change", () => {
    expect(paintHint("brush", 2)).toBe("Brush paints into mask 3; Enter starts a new instance");
    expect(paintHint("brush", 1, "mouse 2")).toBe("Brush paints into mouse 2; Enter starts a new instance");
    expect(paintHint("brush", null, "", "mouse 3")).toContain("elsewhere to start mouse 3");
    expect(paintHint("brush", null)).toContain("elsewhere to start a new mask");
    expect(paintHint("eraser", 0, "mouse 1")).toBe("Eraser erases from mouse 1");
    expect(paintHint("eraser", null)).toContain("start on a mask");
  });

  it("give the mask polygon (L) and the ROI tool (O) their own hints", () => {
    expect(maskPolygonHint(true)).toContain("Each polygon is a new mask");
    expect(maskPolygonHint(true)).toContain("(L or Esc to stop)");
    expect(roiToolHint("polygon", true)).toContain("new ROI on the whole video (O or Esc to stop)");
    expect(roiToolHint("polyline", false)).toContain("new ROI on this frame (O or Esc to stop)");
    expect(roiToolHint("polygon", true)).not.toContain("Shift");
  });
});

describe("polygon tools", () => {
  beforeEach(() => useAppStore.setState(useAppStore.getInitialState()));

  it("L and O switch between the mask polygon and the ROI tool, and toggle their own off", () => {
    togglePolygonTool("mask");
    expect(polygonToolOn(useAppStore.getState(), "mask")).toBe(true);
    togglePolygonTool("roi");
    expect(polygonToolOn(useAppStore.getState(), "roi")).toBe(true);
    expect(polygonToolOn(useAppStore.getState(), "mask")).toBe(false);
    togglePolygonTool("roi");
    expect(useAppStore.getState().polygonToolMode).toBe(false);
  });
});

describe("mask categories and instances", () => {
  const sk = new Skeleton({ nodes: ["a"], name: "s" });
  const video = new Video({ filename: "/v.mp4", backendMetadata: { shape: [1, H, W, 3] }, openBackend: false });
  const mask = (category: string, name: string) => {
    const m = UserSegmentationMask.fromArray(new Uint8Array(H * W).fill(1), H, W, { category, name });
    return m;
  };

  it("offers the project's categories, then ones the masks use, unique and without blanks", () => {
    const labels = new Labels({ labeledFrames: [], skeletons: [sk], videos: [video] });
    addCategory(labels, "mouse");
    addCategory(labels, "cricket");
    expect(categoryNames(labels, [mask("fly", ""), mask("mouse", ""), mask(" ", "")])).toEqual(["mouse", "cricket", "fly"]);
    expect(categoryNames(null)).toEqual([]);
    // ROIs carry categories too; the ROI list offers them with the masks'.
    expect(categoryNames(labels, [{ category: "spout" }, mask("fly", "")])).toEqual(["mouse", "cricket", "spout", "fly"]);
  });

  it("tells the ROI tool's automatic names from names typed by hand", () => {
    expect([isAutoRoiName("ROI 3"), isAutoRoiName(""), isAutoRoiName(undefined), isAutoRoiName(" ROI 12 ")]).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect([isAutoRoiName("arena"), isAutoRoiName("ROI"), isAutoRoiName("ROI 3b"), isAutoRoiName("spout 1")]).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it("New instance (Enter) deselects with the mask polygon on too, naming the next polygon's mask", () => {
    const lf = new LabeledFrame({ video, frameIdx: 0, masks: [mask("mouse", "mouse 1")] });
    const st = useAppStore.getState();
    st.setLabeledFrame(lf);
    st.set("maskCategory", "mouse");
    st.set("selectedMaskIdx", 0);
    togglePolygonTool("mask");
    const spy = vi.spyOn(toast, "info");
    startNewMaskInstance();
    expect(useAppStore.getState().selectedMaskIdx).toBeNull();
    expect(String(spy.mock.calls.at(-1)?.[0])).toBe("Next polygon starts mouse 2.");
    // With the brush, it's the next stroke.
    togglePolygonTool("mask");
    useAppStore.getState().set("maskPaintTool", "brush");
    startNewMaskInstance();
    expect(String(spy.mock.calls.at(-1)?.[0])).toBe("Next stroke starts mouse 2.");
    spy.mockRestore();
  });

  it("numbers instances after the highest one of that category", () => {
    const masks = [mask("mouse", "mouse 1"), mask("mouse", "mouse 4"), mask("fly", "fly 7"), mask("mouse", "mouse x")];
    expect(nextInstanceName(masks, "mouse")).toBe("mouse 5");
    expect(nextInstanceName(masks, "fly")).toBe("fly 8");
    expect(nextInstanceName(masks, "cricket")).toBe("cricket 1");
    expect(nextInstanceName(masks, "")).toBe("");
  });

  it("tells automatic instance names from typed ones", () => {
    expect(isInstanceName("mouse 2", "mouse")).toBe(true);
    expect(isInstanceName("", "mouse")).toBe(true);
    expect(isInstanceName("mouse 0", "mouse")).toBe(false);
    expect(isInstanceName("mouse x", "mouse")).toBe(false);
    expect(isInstanceName("big mouse", "mouse")).toBe(false);
    expect(isInstanceName("fly 1", "mouse")).toBe(false);
    expect(isInstanceName("mouse 1", "")).toBe(false);
  });

  it("adds a category once, ignoring case and blanks", () => {
    const labels = new Labels({ labeledFrames: [], skeletons: [sk], videos: [video] });
    expect(addCategory(labels, "mouse")).toBe(true);
    expect(addCategory(labels, "MOUSE")).toBe(false);
    expect(addCategory(labels, " ")).toBe(false);
    expect(labels.categories).toHaveLength(1);
  });
});
