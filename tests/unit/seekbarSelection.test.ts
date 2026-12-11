import { describe, it, expect } from "../bun-test";
import {
  drawFrameRangeSelection,
  selectionEdgeLines,
  selectionSpanPx,
  SELECTION_ACCENT,
  SELECTION_EDGE_PX,
  SELECTION_HALO,
  SELECTION_INSIDE_TINT,
  SELECTION_MIN_PAD_PX,
  SELECTION_OUTSIDE_DIM,
  SELECTION_RULER_BAR_PX,
  SELECTION_RULER_TINT,
  type SelectionCtx,
} from "@/lib/seekbarSelection";

/** A context that records every fillRect with the fill style it used. */
function recordingCtx() {
  const rects: Array<{ style: string; x: number; y: number; w: number; h: number }> = [];
  const ctx = {
    fillStyle: "" as SelectionCtx["fillStyle"],
    fillRect(x: number, y: number, w: number, h: number) {
      rects.push({ style: String(this.fillStyle), x, y, w, h });
    },
  };
  return { ctx: ctx as SelectionCtx, rects };
}

/** Does [x, x+w) overlap [a, b)? */
const overlaps = (x: number, w: number, a: number, b: number) => x < b && x + w > a;

describe("selectionSpanPx", () => {
  it("is null without a range, frames or width", () => {
    expect(selectionSpanPx(null, 100, 500)).toBeNull();
    expect(selectionSpanPx(undefined, 100, 500)).toBeNull();
    expect(selectionSpanPx([1, 5], 0, 500)).toBeNull();
    expect(selectionSpanPx([1, 5], 100, 0)).toBeNull();
  });

  it("reaches half a frame past each end when frames are wide", () => {
    // 11 frames on 1000px: 100px per frame, frame f's centre at 100f.
    const span = selectionSpanPx([2, 4], 11, 1000)!;
    expect(span.x1).toBe(150);
    expect(span.x2).toBe(450);
  });

  it("keeps a minimum width on a long video (a one-frame selection stays visible)", () => {
    // 2400 frames on 1200px: half a pixel per frame.
    const f = 1200;
    const centre = (f / 2399) * 1200;
    const span = selectionSpanPx([f, f], 2400, 1200)!;
    expect(span.x2 - span.x1).toBeGreaterThanOrEqual(2 * SELECTION_MIN_PAD_PX - 1);
    expect(span.x1).toBeLessThan(centre - 1); // clear of the 2px mark (x-1..x+1)
    expect(span.x2).toBeGreaterThan(centre + 1);
  });

  it("accepts the ends in either order and clamps to the video", () => {
    expect(selectionSpanPx([4, 2], 11, 1000)).toEqual(selectionSpanPx([2, 4], 11, 1000));
    const span = selectionSpanPx([-5, 50], 11, 1000)!;
    expect(span.x1).toBe(0);
    expect(span.x2).toBe(1000);
  });

  it("is null for a range wholly off the video", () => {
    expect(selectionSpanPx([20, 30], 11, 1000)).toBeNull();
  });

  it("snaps the edges to device pixels on a high-DPI screen", () => {
    // 7 frames on 333px: centres at fractional x.
    const span = selectionSpanPx([1, 3], 7, 333, 2)!;
    expect(span.x1 * 2).toBe(Math.round(span.x1 * 2));
    expect(span.x2 * 2).toBe(Math.round(span.x2 * 2));
  });

  it("handles a one-frame video without dividing by zero", () => {
    const span = selectionSpanPx([0, 0], 1, 200)!;
    expect(Number.isFinite(span.x1)).toBe(true);
    expect(span.x1).toBe(0);
    expect(span.x2).toBe(200);
  });
});

describe("selectionEdgeLines", () => {
  it("puts the lines just outside the span", () => {
    expect(selectionEdgeLines({ x1: 100, x2: 300 }, 1000)).toEqual([
      100 - SELECTION_EDGE_PX,
      300,
    ]);
  });

  it("pulls a line inside the canvas when the span touches an end", () => {
    expect(selectionEdgeLines({ x1: 0, x2: 1000 }, 1000)).toEqual([
      0,
      1000 - SELECTION_EDGE_PX,
    ]);
  });
});

describe("drawFrameRangeSelection", () => {
  it("dims both sides outside the span, below the content top only", () => {
    const { ctx, rects } = recordingCtx();
    drawFrameRangeSelection(ctx, { x1: 100, x2: 300 }, 1000, 40, { contentTop: 16 });
    const dims = rects.filter((r) => r.style === SELECTION_OUTSIDE_DIM);
    expect(dims).toEqual([
      { style: SELECTION_OUTSIDE_DIM, x: 0, y: 16, w: 100, h: 24 },
      { style: SELECTION_OUTSIDE_DIM, x: 300, y: 16, w: 700, h: 24 },
    ]);
    // Nothing is dimmed inside the span.
    for (const d of dims) expect(overlaps(d.x, d.w, 100, 300)).toBe(false);
  });

  it("skips a dim side that has no width", () => {
    const { ctx, rects } = recordingCtx();
    drawFrameRangeSelection(ctx, { x1: 0, x2: 1000 }, 1000, 40);
    expect(rects.filter((r) => r.style === SELECTION_OUTSIDE_DIM)).toEqual([]);
  });

  it("draws two full-height accent edges, each with a dark halo on both sides", () => {
    const { ctx, rects } = recordingCtx();
    drawFrameRangeSelection(ctx, { x1: 100, x2: 300 }, 1000, 40);
    const edges = rects.filter((r) => r.style === SELECTION_ACCENT && r.w === SELECTION_EDGE_PX);
    expect(edges.map((e) => [e.x, e.y, e.h])).toEqual([
      [98, 0, 40],
      [300, 0, 40],
    ]);
    const halos = rects.filter((r) => r.style === SELECTION_HALO);
    expect(halos.map((r) => r.x)).toEqual([97, 100, 299, 302]);
    // Edges go on last, over the dim and tint.
    const lastDim = rects.map((r) => r.style).lastIndexOf(SELECTION_OUTSIDE_DIM);
    const firstEdge = rects.findIndex((r) => r.style === SELECTION_HALO);
    expect(firstEdge).toBeGreaterThan(lastDim);
  });

  it("draws the ruler bracket only when asked", () => {
    const noRuler = recordingCtx();
    drawFrameRangeSelection(noRuler.ctx, { x1: 100, x2: 300 }, 1000, 40);
    expect(noRuler.rects.some((r) => r.style === SELECTION_RULER_TINT)).toBe(false);

    const withRuler = recordingCtx();
    drawFrameRangeSelection(withRuler.ctx, { x1: 100, x2: 300 }, 1000, 40, {
      contentTop: 16,
      rulerPx: 16,
    });
    expect(withRuler.rects).toContainEqual({
      style: SELECTION_RULER_TINT, x: 100, y: 0, w: 200, h: 16,
    });
    expect(withRuler.rects).toContainEqual({
      style: SELECTION_ACCENT,
      x: 100,
      y: 16 - SELECTION_RULER_BAR_PX,
      w: 200,
      h: SELECTION_RULER_BAR_PX,
    });
  });

  it("leaves a one-frame selection's own mark uncovered (only the faint tint)", () => {
    // 2400 frames on 1200px; the mark at frame 1200 spans centre-1..centre+1.
    const w = 1200;
    const centre = (1200 / 2399) * w;
    const span = selectionSpanPx([1200, 1200], 2400, w)!;
    const { ctx, rects } = recordingCtx();
    drawFrameRangeSelection(ctx, span, w, 40, { contentTop: 16, rulerPx: 16 });
    const overMark = rects.filter(
      (r) => r.y + r.h > 16 && overlaps(r.x, r.w, centre - 1, centre + 1),
    );
    expect(overMark.map((r) => r.style)).toEqual([SELECTION_INSIDE_TINT]);
  });
});
