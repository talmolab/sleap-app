import { describe, it, expect } from "../bun-test";
import { Instance, Skeleton } from "@talmolab/sleap-io.js";
import {
  renderInstances,
  hitTestNode,
  hitTestInstance,
  nodesInRect,
  UNLABELED_NODE_COLOR,
  type RenderedInstance,
} from "@/canvas/SkeletonRenderer";
import { instanceGeometry } from "@/canvas/instanceGeometry";

/** Minimal CanvasRenderingContext2D spy — counts arc() calls (one per drawn node). */
function mockCtx() {
  const calls = { arc: 0, beginPath: 0 };
  return new Proxy(
    {
      arc: () => { calls.arc++; },
      beginPath: () => { calls.beginPath++; },
    },
    {
      get(target, prop) {
        if (prop === "__calls") return calls;
        if (prop in target) return (target as Record<string, unknown>)[prop as string];
        // measureText needs a real-shaped return (renderNodeLabel reads
        // .width for the non-visible-node background box).
        if (prop === "measureText") return () => ({ width: 20 }) as TextMetrics;
        return () => {}; // no-op for every other ctx method/prop
      },
      set: () => true, // swallow fillStyle/strokeStyle/etc.
    },
  ) as unknown as CanvasRenderingContext2D & { __calls: typeof calls };
}

function inst(over: Partial<RenderedInstance>): RenderedInstance {
  return {
    nodes: [{ x: 1, y: 1, visible: true, complete: true, name: "n" }],
    edges: [],
    color: [255, 0, 0],
    isPredicted: false,
    isSelected: false,
    trackName: null,
    visible: true,
    showNonVisible: true,
    ...over,
  };
}

/** CanvasRenderingContext2D spy that records every strokeStyle/fillStyle set. */
function mockCtxRecordingStyles() {
  const styles: { strokeStyle: unknown[]; fillStyle: unknown[] } = {
    strokeStyle: [],
    fillStyle: [],
  };
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "__styles") return styles;
        // measureText needs a real-shaped return (renderNodeLabel reads .width
        // for the non-visible-node background box); everything else no-ops.
        if (prop === "measureText") return () => ({ width: 20 }) as TextMetrics;
        return () => {}; // no-op for every ctx method (arc, fill, stroke, ...)
      },
      set(_target, prop, value) {
        if (prop === "strokeStyle") styles.strokeStyle.push(value);
        if (prop === "fillStyle") styles.fillStyle.push(value);
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D & { __styles: typeof styles };
}

describe("renderInstances per-instance flags", () => {
  it("skips instances with visible=false", () => {
    const ctx = mockCtx();
    renderInstances(ctx, [inst({ visible: false })], { showInstances: true });
    expect((ctx as unknown as { __calls: { arc: number } }).__calls.arc).toBe(0);
  });

  it("draws an occluded node only when that instance's showNonVisible is true", () => {
    const occluded = inst({
      nodes: [{ x: 1, y: 1, visible: false, complete: false, name: "n" }],
    });
    const onCtx = mockCtx();
    renderInstances(onCtx, [{ ...occluded, showNonVisible: true }], { showInstances: true });
    expect((onCtx as unknown as { __calls: { arc: number } }).__calls.arc).toBe(1);

    const offCtx = mockCtx();
    renderInstances(offCtx, [{ ...occluded, showNonVisible: false }], { showInstances: true });
    expect((offCtx as unknown as { __calls: { arc: number } }).__calls.arc).toBe(0);
  });
});

describe("hit-testing honors per-instance visibility", () => {
  const occludedInst = (over: Partial<RenderedInstance>) =>
    inst({ nodes: [{ x: 1, y: 1, visible: false, complete: false, name: "n" }], ...over });

  it("hitTestNode skips hidden instances (#2755 — not click-selectable)", () => {
    expect(hitTestNode([inst({ visible: false })], 1, 1, 10)).toBeNull();
    // sanity: the same instance visible IS hit
    expect(hitTestNode([inst({ visible: true })], 1, 1, 10)).toEqual({
      instanceIdx: 0,
      nodeIdx: 0,
    });
  });

  it("hitTestNode hits an occluded node only when inst.showNonVisible is true", () => {
    expect(hitTestNode([occludedInst({ showNonVisible: true })], 1, 1, 10)).toEqual({
      instanceIdx: 0,
      nodeIdx: 0,
    });
    expect(hitTestNode([occludedInst({ showNonVisible: false })], 1, 1, 10)).toBeNull();
  });

  it("hitTestNode also hits a node's rendered name label when labelHitTest is given", () => {
    const target = inst({ nodes: [{ x: 1, y: 1, visible: true, complete: true, name: "n" }] });
    const labelOpts = { zoom: 1, markerSize: 4, nodeLabelSize: 12 };
    // Point (10, -5): well outside the marker's own hit radius (dist ~10.8 from
    // (1,1)), but inside where renderNodeLabel actually draws "n"'s text box.
    expect(hitTestNode([target], 10, -5, 3)).toBeNull(); // no labelHitTest -> marker-only
    expect(hitTestNode([target], 10, -5, 3, labelOpts)).toEqual({
      instanceIdx: 0,
      nodeIdx: 0,
    });
  });

  it("hitTestNode excludes predicted instances from label hit-testing", () => {
    const predicted = inst({
      isPredicted: true,
      nodes: [{ x: 1, y: 1, visible: true, complete: true, name: "n" }],
    });
    const labelOpts = { zoom: 1, markerSize: 4, nodeLabelSize: 12 };
    expect(hitTestNode([predicted], 10, -5, 3, labelOpts)).toBeNull();
  });

  it("hitTestInstance skips hidden instances", () => {
    expect(hitTestInstance([inst({ visible: false })], 1, 1, 30)).toBeNull();
    expect(hitTestInstance([inst({ visible: true })], 1, 1, 30)).toBe(0);
  });

  it("nodesInRect skips hidden instances", () => {
    expect(nodesInRect([inst({ visible: false })], 0, 0, 2, 2).size).toBe(0);
    expect(nodesInRect([inst({ visible: true })], 0, 0, 2, 2).size).toBe(1);
  });
});

describe("predicted instances use their track/instance color, not a fixed hue (#267)", () => {
  it("renders a predicted node marker in its computed instance color when colorPredicted is on", () => {
    const ctx = mockCtxRecordingStyles();
    const predicted = inst({
      isPredicted: true,
      color: [10, 20, 30],
      nodes: [{ x: 1, y: 1, visible: true, complete: true, name: "n" }],
    });
    renderInstances(ctx, [predicted], {
      showInstances: true,
      colorPredicted: true,
      predictedMarkerOutlineColor: "match",
    });
    // The marker's fill and (matching) outline must be the instance's own
    // color -- never a hardcoded color unrelated to the instance/track.
    expect(ctx.__styles.fillStyle.map(String).some((s) => s.startsWith("rgba(10, 20, 30,"))).toBe(true);
    expect(ctx.__styles.strokeStyle).toContain("rgb(10, 20, 30)");
    expect(ctx.__styles.strokeStyle.some((s) => String(s).includes("250, 204, 21"))).toBe(false);
  });

  it("falls back to PyQt's uncolored_prediction_color (yellow) for node markers when colorPredicted is off", () => {
    const ctx = mockCtxRecordingStyles();
    const predicted = inst({
      isPredicted: true,
      color: [10, 20, 30],
      nodes: [{ x: 1, y: 1, visible: true, complete: true, name: "n" }],
    });
    // colorPredicted defaults to false -- matches PyQt's ColorManager:
    // `if is_predicted and not color_predicted: return uncolored_prediction_color
    // if isinstance(item, Node) else (128, 128, 128)`.
    renderInstances(ctx, [predicted], { showInstances: true, predictedMarkerOutlineColor: "match" });
    const strokes = ctx.__styles.strokeStyle;
    expect(strokes).toContain("rgb(250, 250, 10)");
    expect(strokes).not.toContain("rgb(10, 20, 30)");
    expect(ctx.__styles.fillStyle.map(String).some((s) => s.startsWith("rgba(250, 250, 10,"))).toBe(true);
  });

  it("renders a predicted edge in its computed instance color", () => {
    const ctx = mockCtxRecordingStyles();
    const predicted = inst({
      isPredicted: true,
      color: [40, 50, 60],
      nodes: [
        { x: 1, y: 1, visible: true, complete: true, name: "a" },
        { x: 2, y: 2, visible: true, complete: true, name: "b" },
      ],
      edges: [{ srcIdx: 0, dstIdx: 1 }],
    });
    renderInstances(ctx, [predicted], { showInstances: true, showEdges: true });
    const strokes = ctx.__styles.strokeStyle.map(String);
    expect(strokes.some((s) => s.startsWith("rgba(40, 50, 60,"))).toBe(true);
    expect(strokes.some((s) => s.includes("250, 204, 21"))).toBe(false);
  });
});

describe("non-visible node labels get a shaded background (legacy QtNodeLabel parity)", () => {
  it("draws the missing-label background behind a non-visible user node's label", () => {
    const ctx = mockCtxRecordingStyles();
    const withMissingNode = inst({
      isPredicted: false,
      nodes: [{ x: 1, y: 1, visible: false, complete: false, name: "n" }],
      showNonVisible: true,
    });
    renderInstances(ctx, [withMissingNode], { showInstances: true, showLabels: true, showNonVisibleNodes: true });
    expect(ctx.__styles.fillStyle).toContain("rgba(0, 0, 0, 0.39)");
  });

  it("does not draw the background behind a visible node's label", () => {
    const ctx = mockCtxRecordingStyles();
    const withVisibleNode = inst({
      nodes: [{ x: 1, y: 1, visible: true, complete: true, name: "n" }],
    });
    renderInstances(ctx, [withVisibleNode], { showInstances: true, showLabels: true });
    expect(ctx.__styles.fillStyle).not.toContain("rgba(0, 0, 0, 0.39)");
  });

  it("does not draw the background behind a non-visible PREDICTED node's label", () => {
    // Predicted labels always use PREDICTED_LABEL_COLOR regardless of
    // visibility (isPredicted is checked first) -- the missing-label
    // treatment is specific to user instances.
    const ctx = mockCtxRecordingStyles();
    const predictedMissing = inst({
      isPredicted: true,
      nodes: [{ x: 1, y: 1, visible: false, complete: false, name: "n" }],
      showNonVisible: true,
    });
    renderInstances(ctx, [predictedMissing], { showInstances: true, showLabels: true, showNonVisibleNodes: true });
    expect(ctx.__styles.fillStyle).not.toContain("rgba(0, 0, 0, 0.39)");
  });
});

/** ctx spy that records fillText/strokeText calls with the font/style active at call time. */
function mockCtxRecordingText() {
  const texts: {
    method: "fill" | "stroke";
    text: string;
    font: string;
    fillStyle: unknown;
    strokeStyle: unknown;
  }[] = [];
  let font = "";
  let fillStyle: unknown = null;
  let strokeStyle: unknown = null;
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "__texts") return texts;
        if (prop === "measureText") return () => ({ width: 40 }) as TextMetrics;
        if (prop === "fillText")
          return (text: string) => texts.push({ method: "fill", text, font, fillStyle, strokeStyle });
        if (prop === "strokeText")
          return (text: string) => texts.push({ method: "stroke", text, font, fillStyle, strokeStyle });
        return () => {};
      },
      set(_t, prop, value) {
        if (prop === "font") font = value as string;
        if (prop === "fillStyle") fillStyle = value;
        if (prop === "strokeStyle") strokeStyle = value;
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D & { __texts: ReturnType<typeof Array.prototype.slice> };
}

const trackTexts = (ctx: ReturnType<typeof mockCtxRecordingText>) =>
  (ctx.__texts as { method: string; text: string; font: string }[]).filter((t) =>
    t.text.startsWith("Track:"),
  );

describe("track label readability (#316)", () => {
  const selected = (over: Partial<RenderedInstance> = {}) =>
    inst({ isSelected: true, trackName: "3", score: 0.66, ...over });

  it("draws a dark outline halo (strokeText) behind the label, then fills it", () => {
    const ctx = mockCtxRecordingText();
    renderInstances(ctx, [selected()], { showInstances: true });
    const tt = trackTexts(ctx);
    expect(tt.some((t) => t.method === "stroke")).toBe(true); // halo
    expect(tt.some((t) => t.method === "fill")).toBe(true);
  });

  it("omits the score suffix by default", () => {
    const ctx = mockCtxRecordingText();
    renderInstances(ctx, [selected()], { showInstances: true });
    const fill = trackTexts(ctx).find((t) => t.method === "fill");
    expect(fill?.text).toBe("Track: 3");
  });

  it("includes the score when showTrackScore is enabled", () => {
    const ctx = mockCtxRecordingText();
    renderInstances(ctx, [selected()], { showInstances: true, showTrackScore: true });
    const fill = trackTexts(ctx).find((t) => t.method === "fill");
    expect(fill?.text).toBe("Track: 3 (0.66)");
  });

  it("scales the track-label font with nodeLabelSize (not a hardcoded 10)", () => {
    const ctx = mockCtxRecordingText();
    renderInstances(ctx, [selected()], { showInstances: true, zoom: 2, nodeLabelSize: 20 });
    const fill = trackTexts(ctx).find((t) => t.method === "fill");
    expect(fill?.font).toContain("10px"); // 20 / zoom(2)
  });

  it("draws track labels for every predicted instance in colorPredicted mode", () => {
    const ctx = mockCtxRecordingText();
    const a = inst({ isPredicted: true, trackName: "1", nodes: [{ x: 5, y: 5, visible: true, complete: true, name: "n" }] });
    const b = inst({ isPredicted: true, trackName: "2", nodes: [{ x: 9, y: 9, visible: true, complete: true, name: "n" }] });
    renderInstances(ctx, [a, b], { showInstances: true, colorPredicted: true });
    const fills = trackTexts(ctx).filter((t) => t.method === "fill");
    expect(fills.map((t) => t.text).sort()).toEqual(["Track: 1", "Track: 2"]);
  });
});

describe("showTrackNames hides track labels", () => {
  const pred = (trackName: string, x: number) =>
    inst({ isPredicted: true, trackName, score: 0.5, nodes: [{ x, y: x, visible: true, complete: true, name: "n" }] });
  const names = (ctx: ReturnType<typeof mockCtxRecordingText>) =>
    (ctx.__texts as { text: string }[]).map((t) => t.text);

  it("draws no track label, for a selected instance or colored predictions, when off", () => {
    const ctx = mockCtxRecordingText();
    const selected = inst({ isSelected: true, trackName: "3" });
    renderInstances(ctx, [selected, pred("1", 5), pred("2", 9)], {
      showInstances: true,
      colorPredicted: true,
      showTrackScore: true,
      showTrackNames: false,
    });
    expect(trackTexts(ctx)).toEqual([]);
  });

  it("still draws the poses and node names when track labels are off", () => {
    const ctx = mockCtxRecordingText();
    renderInstances(ctx, [inst({ isSelected: true, trackName: "3" })], {
      showInstances: true,
      showLabels: true,
      showTrackNames: false,
    });
    expect(names(ctx)).toContain("n");
    expect(trackTexts(ctx)).toEqual([]);
  });

  it("draws them when on, and by default", () => {
    for (const showTrackNames of [true, undefined]) {
      const ctx = mockCtxRecordingText();
      renderInstances(ctx, [inst({ isSelected: true, trackName: "3" })], { showInstances: true, showTrackNames });
      expect(trackTexts(ctx).some((t) => t.text === "Track: 3")).toBe(true);
    }
  });
});

/**
 * CanvasRenderingContext2D spy with a real `globalAlpha` + save/restore stack,
 * recording the alpha in effect at every arc (node), stroke/fill (edge, node)
 * and fillText (label) call.
 */
function mockCtxRecordingAlpha() {
  let alpha = 1;
  const stack: number[] = [];
  const at = { arc: [] as number[], stroke: [] as number[], fillText: [] as number[] };
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "__at") return at;
        if (prop === "globalAlpha") return alpha;
        if (prop === "save") return () => stack.push(alpha);
        if (prop === "restore") return () => { alpha = stack.pop() ?? 1; };
        if (prop === "arc") return () => at.arc.push(alpha);
        if (prop === "stroke") return () => at.stroke.push(alpha);
        if (prop === "fillText") return () => at.fillText.push(alpha);
        if (prop === "measureText") return () => ({ width: 20 }) as TextMetrics;
        return () => {};
      },
      set(_target, prop, value) {
        if (prop === "globalAlpha") alpha = value as number;
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D & { __at: typeof at };
}

describe("renderInstances poseOpacity (#278)", () => {
  const twoNodes = inst({
    nodes: [
      { x: 1, y: 1, visible: true, complete: true, name: "a" },
      { x: 5, y: 5, visible: true, complete: true, name: "b" },
    ],
    edges: [{ srcIdx: 0, dstIdx: 1 }],
  });

  it("draws nodes and edges at the chosen opacity, but keeps node labels opaque", () => {
    const ctx = mockCtxRecordingAlpha();
    renderInstances(ctx, [twoNodes], { poseOpacity: 0.4, showLabels: true });

    expect(ctx.__at.arc.length).toBeGreaterThan(0);
    expect(ctx.__at.arc.every((a) => a === 0.4)).toBe(true);
    expect(ctx.__at.stroke.length).toBeGreaterThan(0);
    expect(ctx.__at.stroke.every((a) => a === 0.4)).toBe(true);
    expect(ctx.__at.fillText.length).toBeGreaterThan(0);
    expect(ctx.__at.fillText.every((a) => a === 1)).toBe(true);
  });

  it("defaults to fully opaque", () => {
    const ctx = mockCtxRecordingAlpha();
    renderInstances(ctx, [twoNodes]);

    expect(ctx.__at.arc.every((a) => a === 1)).toBe(true);
  });
});

describe("SLP 3.0 placed unlabeled nodes rendering and hit-testing", () => {
  it("instanceGeometry preserves finite coords with labeled=false and keeps NaN for unplaced unlabeled nodes", () => {
    const sk = new Skeleton({ nodes: ["a", "b", "c"], name: "s" });
    const instModel = new Instance({
      skeleton: sk,
      points: [
        { xy: [10, 20], visible: true, complete: true },
        { xy: [30, 40], visible: false, complete: false, labeled: false },
        { xy: [Number.NaN, Number.NaN], visible: false, complete: false, labeled: false },
      ],
    });
    const geo = instanceGeometry(instModel, null);
    expect(geo.nodes[0]).toMatchObject({ x: 10, y: 20, visible: true, labeled: true });
    expect(geo.nodes[1]).toMatchObject({ x: 30, y: 40, visible: false, labeled: false });
    expect(Number.isNaN(geo.nodes[2].x)).toBe(true);
    expect(geo.nodes[2].labeled).toBe(false);
  });

  it("renders a placed unlabeled node with distinct muted gray styling and skips unplaced NaN nodes", () => {
    const ctx = mockCtxRecordingStyles();
    const withUnlabeled = inst({
      nodes: [
        { x: 10, y: 20, visible: false, labeled: false, complete: false, name: "a" },
        { x: Number.NaN, y: Number.NaN, visible: false, labeled: false, complete: false, name: "b" },
      ],
      showNonVisible: true,
    });
    renderInstances(ctx, [withUnlabeled], { showInstances: true, showLabels: true });
    const expectedGrayPrefix = `rgba(${UNLABELED_NODE_COLOR.join(", ")},`;
    expect(ctx.__styles.strokeStyle.some((s) => String(s).startsWith(expectedGrayPrefix))).toBe(true);
  });

  it("hitTestNode hits placed unlabeled nodes (when showNonVisible is true) and skips unplaced NaN nodes", () => {
    const withUnlabeled = inst({
      nodes: [
        { x: 10, y: 20, visible: false, labeled: false, complete: false, name: "a" },
        { x: Number.NaN, y: Number.NaN, visible: false, labeled: false, complete: false, name: "b" },
      ],
      showNonVisible: true,
    });
    expect(hitTestNode([withUnlabeled], 10, 20, 10)).toEqual({ instanceIdx: 0, nodeIdx: 0 });
    expect(hitTestNode([{ ...withUnlabeled, showNonVisible: false }], 10, 20, 10)).toBeNull();
  });
});
