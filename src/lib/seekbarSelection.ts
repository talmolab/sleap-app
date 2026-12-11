/**
 * How the seekbar draws a frame-range selection (Shift+click-drag), shared by
 * the main bar, the per-track band and the header graph so the selection reads
 * as one column through all three.
 *
 * A translucent fill alone vanished over a solid band of labeled-frame marks
 * (a fully predicted video paints the whole marks row cyan), so the treatment
 * does not lean on hue:
 * - everything OUTSIDE the selection is dimmed, so the selected span is the
 *   bright part of the bar whatever colour is under it;
 * - each end gets a crisp light edge line with a dark 1px halo on both sides,
 *   which separates it from any background, light or dark;
 * - on the main bar the ruler gets a tinted span with a solid bar along its
 *   bottom edge, a bracket that ties the two edges together.
 * The inside is left almost untouched, so marks, flags and the playhead (drawn
 * afterwards) keep their colours inside the selection.
 *
 * The geometry is pure and unit-tested; the draw function only issues
 * fillRects on a context already scaled to CSS px.
 */

/** Selection accent: Tailwind blue-400, the hue the selection always had. */
export const SELECTION_ACCENT = "#60a5fa";
/** The halo around each edge line, so it separates from light and dark alike. */
export const SELECTION_HALO = "rgba(0, 0, 0, 0.8)";
/** The dim laid over everything outside the selection. */
export const SELECTION_OUTSIDE_DIM = "rgba(0, 0, 0, 0.55)";
/** A faint tint inside, so an empty stretch of track still reads as selected. */
export const SELECTION_INSIDE_TINT = "rgba(96, 165, 250, 0.12)";
/** The ruler strip's tint over the selected span. */
export const SELECTION_RULER_TINT = "rgba(96, 165, 250, 0.28)";

/** Width of an edge line (CSS px). */
export const SELECTION_EDGE_PX = 2;
/** Width of the dark halo on each side of an edge line (CSS px). */
export const SELECTION_HALO_PX = 1;
/** Height of the bracket bar along the bottom of the ruler (CSS px). */
export const SELECTION_RULER_BAR_PX = 3;

/**
 * Minimum distance from an end frame's centre to the selection's outer edge.
 * A labeled-frame mark is 2px wide, centred on its frame (x-1 to x+1), so a
 * 2px pad puts the inner halo just clear of the end frames' marks: a one-frame
 * selection brackets its single mark instead of painting over it.
 */
export const SELECTION_MIN_PAD_PX = 2;

/** The selected span in CSS px, outer edges (the edge lines sit just outside). */
export interface SelectionSpan {
  /** Left edge of the selected area. */
  x1: number;
  /** Right edge of the selected area. */
  x2: number;
}

/**
 * Where a selection of frames [start, end] (inclusive, any order) sits on a
 * bar `w` CSS px wide showing `totalFrames` frames, with frame f's centre at
 * f / (totalFrames - 1) * w (the seekbar's mapping). The span reaches half a
 * frame past each end frame, and at least SELECTION_MIN_PAD_PX, so a short
 * selection on a long video still has a visible width. Edges are snapped to
 * device pixels (`dpr`, outward) so the lines stay crisp on a high-DPI
 * screen. Null
 * when there is nothing to draw.
 */
export function selectionSpanPx(
  range: readonly [number, number] | null | undefined,
  totalFrames: number,
  w: number,
  dpr = 1,
): SelectionSpan | null {
  if (!range || totalFrames <= 0 || !(w > 0)) return null;
  const last = totalFrames - 1;
  const lo = Math.max(0, Math.min(range[0], range[1]));
  const hi = Math.min(last, Math.max(range[0], range[1]));
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return null;
  const pxPerFrame = last > 0 ? w / last : w;
  const frameToX = (f: number) => (last > 0 ? (f / last) * w : w / 2);
  const pad = Math.max(SELECTION_MIN_PAD_PX, pxPerFrame / 2);
  const ratio = dpr > 0 ? dpr : 1;
  // Snap outward, so rounding never pulls an edge onto an end frame's mark.
  const x1 = Math.max(0, Math.floor((frameToX(lo) - pad) * ratio) / ratio);
  const x2 = Math.min(w, Math.ceil((frameToX(hi) + pad) * ratio) / ratio);
  return { x1, x2 };
}

/**
 * Where the two edge lines go (left x of each line, CSS px): just outside the
 * span, pulled inside the canvas when the span touches an edge of the bar.
 */
export function selectionEdgeLines(
  span: SelectionSpan,
  w: number,
): [number, number] {
  const maxX = Math.max(0, w - SELECTION_EDGE_PX);
  const clamp = (x: number) => Math.min(maxX, Math.max(0, x));
  return [clamp(span.x1 - SELECTION_EDGE_PX), clamp(span.x2)];
}

/** The subset of CanvasRenderingContext2D the selection draw uses. */
export type SelectionCtx = Pick<CanvasRenderingContext2D, "fillRect"> & {
  fillStyle: CanvasRenderingContext2D["fillStyle"];
};

export interface DrawSelectionOptions {
  /**
   * Top of the content area (CSS px): what lies below it is dimmed outside
   * the selection and tinted inside. On the main bar this is the ruler's
   * height, so the frame numbers are never dimmed.
   */
  contentTop?: number;
  /** Ruler strip height (CSS px) to draw the bracket in; 0 for none. */
  rulerPx?: number;
}

/**
 * Draw the selection over a lane that already has its content painted
 * (marks, flags, track runs, graph). Call it last in the static layer; the
 * playhead and hover line go on top afterwards.
 */
export function drawFrameRangeSelection(
  ctx: SelectionCtx,
  span: SelectionSpan,
  w: number,
  h: number,
  opts: DrawSelectionOptions = {},
): void {
  const top = Math.max(0, opts.contentTop ?? 0);
  const rulerPx = Math.max(0, opts.rulerPx ?? 0);
  const { x1, x2 } = span;
  const contentH = h - top;

  if (contentH > 0) {
    // Dim everything outside, so the selected span is the bright part of the
    // lane whatever colour the marks under it are.
    ctx.fillStyle = SELECTION_OUTSIDE_DIM;
    if (x1 > 0) ctx.fillRect(0, top, x1, contentH);
    if (x2 < w) ctx.fillRect(x2, top, w - x2, contentH);
    // A faint tint inside, so an empty stretch reads as selected too.
    ctx.fillStyle = SELECTION_INSIDE_TINT;
    ctx.fillRect(x1, top, x2 - x1, contentH);
  }

  if (rulerPx > 0) {
    // The ruler bracket: a tinted span with a solid bar on its bottom edge.
    ctx.fillStyle = SELECTION_RULER_TINT;
    ctx.fillRect(x1, 0, x2 - x1, rulerPx);
    ctx.fillStyle = SELECTION_ACCENT;
    ctx.fillRect(x1, rulerPx - SELECTION_RULER_BAR_PX, x2 - x1, SELECTION_RULER_BAR_PX);
  }

  // The two edge lines, full height, each with a dark halo on both sides.
  const halo = SELECTION_HALO_PX;
  for (const ex of selectionEdgeLines(span, w)) {
    ctx.fillStyle = SELECTION_HALO;
    ctx.fillRect(ex - halo, 0, halo, h);
    ctx.fillRect(ex + SELECTION_EDGE_PX, 0, halo, h);
    ctx.fillStyle = SELECTION_ACCENT;
    ctx.fillRect(ex, 0, SELECTION_EDGE_PX, h);
  }
}
