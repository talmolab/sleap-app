/**
 * Pose style settings (Preferences ▸ Display ▸ Lines and markers / Predictions):
 * how the renderer reads them, and how a saved `boldLines` is migrated.
 */
import { describe, it, expect } from "../bun-test";
import {
  poseStyleFor,
  renderHoveredNodeHighlight,
  renderInstances,
  WEDGE_ALPHA_SCALE,
  type RenderedInstance,
  type RenderOptions,
} from "@/canvas/SkeletonRenderer";
import {
  migrateBoldLines,
  POSE_STYLE_DEFAULTS,
  POSE_STYLE_KEYS,
  poseStyleRenderOptions,
  sanitizePoseStyle,
} from "@/lib/poseStyle";
import { useAppStore, PERSISTED_KEYS, type AppState } from "@/stores/appStore";
import { getSetting } from "@/lib/settings/registry";

type Op =
  | { kind: "stroke"; style: string; width: number; dash: number[] }
  | { kind: "fill"; style: string }
  | { kind: "arc"; r: number };

/** Canvas spy recording each stroke (style, width, dash), fill (style) and arc (radius). */
function recordingCtx() {
  const ops: Op[] = [];
  const state: Record<string, unknown> = { lineDash: [] };
  const stack: Record<string, unknown>[] = [];
  const ctx = new Proxy(state, {
    get(target, prop) {
      if (prop === "save") return () => stack.push({ ...target });
      if (prop === "restore") return () => Object.assign(target, stack.pop() ?? {});
      if (prop === "setLineDash") return (d: number[]) => { target.lineDash = d; };
      if (prop === "arc") return (_x: number, _y: number, r: number) => ops.push({ kind: "arc", r });
      if (prop === "stroke") return () =>
        ops.push({ kind: "stroke", style: String(target.strokeStyle), width: Number(target.lineWidth), dash: target.lineDash as number[] });
      if (prop === "fill") return () => ops.push({ kind: "fill", style: String(target.fillStyle) });
      if (prop === "measureText") return () => ({ width: 20 }) as TextMetrics;
      if (prop in target) return target[prop as string];
      return () => {};
    },
    set(target, prop, value) {
      target[prop as string] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, ops };
}

/** Two visible nodes joined by one edge. */
function pose(isPredicted: boolean): RenderedInstance {
  return {
    nodes: [
      { x: 0, y: 0, visible: true, complete: true, name: "a" },
      { x: 10, y: 0, visible: true, complete: true, name: "b" },
    ],
    edges: [{ srcIdx: 0, dstIdx: 1 }],
    color: [200, 0, 0],
    isPredicted,
    isSelected: false,
    trackName: null,
    visible: true,
    showNonVisible: true,
  };
}

function draw(isPredicted: boolean, opts: Partial<RenderOptions> = {}) {
  const { ctx, ops } = recordingCtx();
  renderInstances(ctx, [pose(isPredicted)], { showLabels: false, zoom: 1, ...opts });
  return ops;
}

const alphaOf = (css: string) => Number(css.match(/rgba\([^)]*,\s*([\d.]+)\)/)?.[1] ?? 1);
const strokes = (ops: Op[]) => ops.filter((o): o is Extract<Op, { kind: "stroke" }> => o.kind === "stroke");
const fills = (ops: Op[]) => ops.filter((o): o is Extract<Op, { kind: "fill" }> => o.kind === "fill");

describe("poseStyleFor", () => {
  it("keeps your labels' long-standing look by default", () => {
    expect(poseStyleFor({}, false)).toEqual({
      markerSize: 4,
      outlineWidth: 1,
      outlineColor: "match",
      fillOpacity: 0.5,
      edgeWidth: 2,
      edgeOpacity: 0.8,
      dashed: false,
    });
  });

  it("gives predictions their own, lighter defaults", () => {
    expect(poseStyleFor({}, true)).toEqual({
      markerSize: 3,
      outlineWidth: 1,
      outlineColor: "black",
      fillOpacity: 0.9,
      edgeWidth: 1,
      edgeOpacity: 0.5,
      dashed: false,
    });
  });

  it("reads each group's options without mixing them", () => {
    const opts: Partial<RenderOptions> = { markerSize: 7, lineWidth: 5, predictedMarkerSize: 2, predictedEdgeWidth: 1 };
    expect(poseStyleFor(opts, false)).toMatchObject({ markerSize: 7, edgeWidth: 5 });
    expect(poseStyleFor(opts, true)).toMatchObject({ markerSize: 2, edgeWidth: 1 });
  });
});

describe("drawing with the pose style", () => {
  it("strokes marker outlines at their width, independent of the edge width, and none at 0", () => {
    const user = strokes(draw(false, { lineWidth: 6, markerOutlineWidth: 2.5 }));
    expect(user.map((s) => s.width)).toEqual([6, 2.5, 2.5]);
    expect(strokes(draw(false, { markerOutlineWidth: 0 }))).toHaveLength(1); // the edge only
    expect(strokes(draw(true, { predictedMarkerOutlineWidth: 0 }))).toHaveLength(1);
  });

  it("colors outlines to match, white or black", () => {
    const outline = (markerOutlineColor: RenderOptions["markerOutlineColor"]) =>
      strokes(draw(false, { markerOutlineColor }))[1].style;
    expect(outline("match")).toBe("rgb(200, 0, 0)");
    expect(outline("white")).toBe("rgb(255, 255, 255)");
    expect(outline("black")).toBe("rgb(0, 0, 0)");
    // Predictions default to a black rim.
    expect(strokes(draw(true))[1].style).toBe("rgb(0, 0, 0)");
  });

  it("fills markers at the fill opacity, and not at all at 0", () => {
    expect(fills(draw(false, { markerFillOpacity: 0.3 })).map((f) => alphaOf(f.style))).toEqual([0.3, 0.3]);
    expect(fills(draw(false, { markerFillOpacity: 0 }))).toHaveLength(0);
    expect(fills(draw(true)).map((f) => alphaOf(f.style))).toEqual([0.9, 0.9]);
  });

  it("sizes predicted markers by the prediction marker size", () => {
    const radii = (isPredicted: boolean) =>
      draw(isPredicted, { markerSize: 8, predictedMarkerSize: 2 }).filter((o) => o.kind === "arc").map((o) => (o as { r: number }).r);
    expect(radii(false)).toEqual([8, 8]);
    expect(radii(true)).toEqual([2, 2]);
  });

  it("draws Line edges at each group's width and opacity, solid unless predictions are dashed", () => {
    const [user] = strokes(draw(false, { lineWidth: 3, edgeOpacity: 0.4 }));
    expect(user.width).toBe(3);
    expect(alphaOf(user.style)).toBeCloseTo(0.4);
    expect(user.dash).toEqual([]);

    const [pred] = strokes(draw(true, { predictedEdgeWidth: 2.5, predictedEdgeOpacity: 0.7 }));
    expect(pred.width).toBe(2.5);
    expect(alphaOf(pred.style)).toBeCloseTo(0.7);
    expect(pred.dash).toEqual([]);

    const [dashed] = strokes(draw(true, { predictedEdgesDashed: true }));
    expect(dashed.dash.length).toBeGreaterThan(0);
  });

  it("draws Wedge edges from the same width and opacity", () => {
    const wedge = (isPredicted: boolean, opts: Partial<RenderOptions>) => {
      const { ctx, ops } = recordingCtx();
      const ys: number[] = [];
      const spy = new Proxy(ctx, {
        get(t, p) {
          if (p === "moveTo" || p === "lineTo") return (_x: number, y: number) => ys.push(y);
          return (t as unknown as Record<string | symbol, unknown>)[p];
        },
        set(t, p, v) {
          (t as unknown as Record<string | symbol, unknown>)[p] = v;
          return true;
        },
      });
      renderInstances(spy, [pose(isPredicted)], { showLabels: false, showNodes: false, zoom: 1, edgeStyle: "Wedge", ...opts });
      return { ys, fill: fills(ops)[0] };
    };
    // Parent side spans ±1.5× the width, child side ±0.5×.
    const user = wedge(false, { lineWidth: 4, edgeOpacity: 0.8 });
    expect(user.ys.slice(0, 4)).toEqual([6, 2, -2, -6]);
    expect(alphaOf(user.fill.style)).toBeCloseTo(0.8 * WEDGE_ALPHA_SCALE);
    const pred = wedge(true, { predictedEdgeWidth: 2, predictedEdgeOpacity: 0.4 });
    expect(pred.ys.slice(0, 4)).toEqual([3, 1, -1, -3]);
    expect(alphaOf(pred.fill.style)).toBeCloseTo(0.4 * WEDGE_ALPHA_SCALE);
  });

  it("skips an edge whose opacity is 0", () => {
    expect(strokes(draw(true, { predictedEdgeOpacity: 0, predictedMarkerOutlineWidth: 0 }))).toHaveLength(0);
  });

  it("sizes the hover ring to the hovered instance's marker size", () => {
    const radius = (isPredicted: boolean) => {
      const { ctx, ops } = recordingCtx();
      renderHoveredNodeHighlight(ctx, [pose(isPredicted)], 0, 0, { markerSize: 8, predictedMarkerSize: 2, zoom: 1 } as RenderOptions);
      return (ops.find((o) => o.kind === "arc") as { r: number }).r;
    };
    expect(radius(false)).toBe(10);
    expect(radius(true)).toBe(4);
  });
});

describe("poseStyleRenderOptions", () => {
  it("turns the store's percentages into 0–1 and maps edge width to lineWidth", () => {
    expect(poseStyleRenderOptions(POSE_STYLE_DEFAULTS)).toMatchObject({
      markerFillOpacity: 0.5,
      edgeOpacity: 0.8,
      lineWidth: 2,
      predictedMarkerFillOpacity: 0.9,
      predictedEdgeOpacity: 0.5,
    });
  });
});

describe("boldLines migration", () => {
  it("turns a saved boldLines: true into the widths it drew", () => {
    expect(migrateBoldLines({ boldLines: true })).toEqual({
      edgeWidth: 4,
      markerOutlineWidth: 2,
      predictedEdgeWidth: 2,
      predictedMarkerOutlineWidth: 2,
    });
  });

  it("does nothing for boldLines: false or missing", () => {
    expect(migrateBoldLines({ boldLines: false })).toEqual({});
    expect(migrateBoldLines({})).toEqual({});
  });

  it("never overrides a width saved since", () => {
    expect(migrateBoldLines({ boldLines: true, edgeWidth: 3 })).not.toHaveProperty("edgeWidth");
  });

  it("is applied when the app store loads saved preferences, and boldLines is dropped", () => {
    const merge = useAppStore.persist.getOptions().merge!;
    const loaded = merge({ boldLines: true, markerSize: 6 }, useAppStore.getInitialState()) as AppState & { boldLines?: boolean };
    expect(loaded).toMatchObject({ edgeWidth: 4, markerOutlineWidth: 2, markerSize: 6, edgeOpacity: 80 });
    expect(loaded.boldLines).toBeUndefined();
    const plain = merge({ boldLines: false }, useAppStore.getInitialState()) as AppState;
    expect(plain).toMatchObject(POSE_STYLE_DEFAULTS);
  });
});

describe("sanitizePoseStyle", () => {
  it("clamps out-of-range numbers and drops malformed values", () => {
    const s = sanitizePoseStyle(
      { edgeWidth: 99, markerOutlineWidth: -1, edgeOpacity: "x", markerOutlineColor: "pink", predictedEdgesDashed: 1 },
      POSE_STYLE_DEFAULTS,
    );
    expect(s.edgeWidth).toBe(10);
    expect(s.markerOutlineWidth).toBe(0);
    expect(s.edgeOpacity).toBe(80);
    expect(s.markerOutlineColor).toBe("match");
    expect(s.predictedEdgesDashed).toBe(false);
  });
});

describe("pose style settings", () => {
  it("are saved, start at their defaults and have a Preferences row each", () => {
    for (const key of POSE_STYLE_KEYS) {
      expect(PERSISTED_KEYS).toContain(key);
      expect(useAppStore.getInitialState()[key]).toEqual(POSE_STYLE_DEFAULTS[key]);
    }
    expect(PERSISTED_KEYS).not.toContain("boldLines" as keyof AppState);
    expect(getSetting("display.boldLines")).toBeUndefined();
    for (const id of [
      "display.markerOutlineWidth",
      "display.markerOutlineColor",
      "display.markerFillOpacity",
      "display.edgeWidth",
      "display.edgeOpacity",
      "display.predictedMarkerSize",
      "display.predictedMarkerOutlineWidth",
      "display.predictedMarkerOutlineColor",
      "display.predictedMarkerFillOpacity",
      "display.predictedEdgeWidth",
      "display.predictedEdgeOpacity",
      "display.predictedEdgesDashed",
    ]) {
      expect(getSetting(id)?.page).toBe("display");
    }
    // Old searches for bold lines find the width settings.
    expect(getSetting("display.edgeWidth")?.aliases).toContain("bold lines");
  });
});
