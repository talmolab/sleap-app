/**
 * Coordinates for the pictures the AI connector renders.
 *
 * Three spaces:
 *  - render: pixels in the PNG the AI agent sees (origin top-left);
 *  - image: pixels in the decoded video frame (crop-local for a cropped video);
 *  - source: where instance points are stored (image + the video's crop offset).
 *
 * the AI agent only ever deals in render pixels; `renderToFrame` turns its answer
 * into source coordinates, so it never does any math itself.
 */

export interface RenderTransform {
  /** Top-left of the rendered region, in image pixels. */
  originX: number;
  originY: number;
  /** Render pixels per image pixel. */
  scale: number;
  /** The video's crop offset (source = image + offset); 0 when uncropped. */
  offsetX: number;
  offsetY: number;
}

export interface CropPlan {
  originX: number;
  originY: number;
  width: number;
  height: number;
  scale: number;
}

/** Most a crop is enlarged: past this it only blurs. */
export const MAX_UPSCALE = 4;
/** Smallest crop side, in image pixels, so a tiny instance keeps some context. */
export const MIN_CROP_SIDE = 64;
/**
 * Most an exact crop (render_frame's `crop`) is enlarged. Higher than
 * {@link MAX_UPSCALE} because placing a node to a pixel needs that pixel to be
 * big enough to see; with smoothing on it stays readable.
 */
export const MAX_EXACT_UPSCALE = 12;
/** Smallest exact-crop side, in image pixels; a smaller rectangle is grown about its centre. */
export const MIN_EXACT_SIDE = 16;

/** Render pixel → source (stored) coordinates. */
export function renderToFrame(t: RenderTransform, rx: number, ry: number): [number, number] {
  return [t.originX + rx / t.scale + t.offsetX, t.originY + ry / t.scale + t.offsetY];
}

/** Source (stored) coordinates → render pixel. */
export function frameToRender(t: RenderTransform, x: number, y: number): [number, number] {
  return [(x - t.offsetX - t.originX) * t.scale, (y - t.offsetY - t.originY) * t.scale];
}

/** A box `[x1, y1, x2, y2]`. */
export type BBox = [number, number, number, number];

/** Bounding box `[x1, y1, x2, y2]` of the placed, visible points; null if none. */
export function instanceBBox(
  points: readonly { xy: readonly [number, number] | number[]; visible: boolean }[],
): [number, number, number, number] | null {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const p of points) {
    const [x, y] = p.xy;
    if (!p.visible || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    x1 = Math.min(x1, x);
    y1 = Math.min(y1, y);
    x2 = Math.max(x2, x);
    y2 = Math.max(y2, y);
  }
  return x1 === Infinity ? null : [x1, y1, x2, y2];
}

/**
 * A square crop around `bbox` (image pixels), padded by `pad` × its longest
 * side on each side, clamped inside the frame, and a scale that fits its
 * longest edge in `maxEdge` render pixels: a whole-number enlargement up to
 * {@link MAX_UPSCALE}, or a shrink when the crop is bigger than the budget.
 * No bbox → the whole frame.
 *
 * With `exact`, the crop is `bbox` itself instead (snapped outward to whole
 * pixels, clamped to the frame, grown about its centre to
 * {@link MIN_EXACT_SIDE}; not squared or padded), enlarged by any factor up
 * to `maxUpscale`. Returns null when `bbox` has no area inside the frame.
 */
export function planCrop(opts: {
  bbox: [number, number, number, number] | null;
  frameW: number;
  frameH: number;
  maxEdge: number;
  pad: number;
}): CropPlan;
export function planCrop(opts: {
  bbox: [number, number, number, number] | null;
  frameW: number;
  frameH: number;
  maxEdge: number;
  pad: number;
  exact: true;
  maxUpscale?: number;
}): CropPlan | null;
export function planCrop(opts: {
  bbox: [number, number, number, number] | null;
  frameW: number;
  frameH: number;
  maxEdge: number;
  pad: number;
  exact?: boolean;
  maxUpscale?: number;
}): CropPlan | null {
  const { bbox, frameW, frameH, maxEdge, pad } = opts;
  let originX = 0;
  let originY = 0;
  let width = frameW;
  let height = frameH;
  if (bbox && opts.exact) {
    const x1 = Math.max(0, Math.floor(Math.min(bbox[0], bbox[2])));
    const y1 = Math.max(0, Math.floor(Math.min(bbox[1], bbox[3])));
    const x2 = Math.min(frameW, Math.ceil(Math.max(bbox[0], bbox[2])));
    const y2 = Math.min(frameH, Math.ceil(Math.max(bbox[1], bbox[3])));
    // Compared on the unsnapped box too, so a zero-width line isn't widened to one pixel.
    const insideW = Math.min(Math.max(bbox[0], bbox[2]), frameW) - Math.max(Math.min(bbox[0], bbox[2]), 0);
    const insideH = Math.min(Math.max(bbox[1], bbox[3]), frameH) - Math.max(Math.min(bbox[1], bbox[3]), 0);
    if (!(insideW > 0 && insideH > 0)) return null;
    const grow = (lo: number, hi: number, size: number): [number, number] => {
      const side = Math.min(size, Math.max(MIN_EXACT_SIDE, hi - lo));
      const start = Math.round(Math.min(Math.max((lo + hi) / 2 - side / 2, 0), size - side));
      return [start, side];
    };
    [originX, width] = grow(x1, x2, frameW);
    [originY, height] = grow(y1, y2, frameH);
    const fit = maxEdge / Math.max(width, height);
    const scale = fit >= 1 ? Math.min(opts.maxUpscale ?? MAX_EXACT_UPSCALE, fit) : fit;
    return { originX, originY, width, height, scale };
  }
  if (bbox) {
    const [x1, y1, x2, y2] = bbox;
    const longest = Math.max(x2 - x1, y2 - y1);
    const side = Math.max(MIN_CROP_SIDE, Math.ceil(longest * (1 + 2 * pad)));
    width = Math.min(side, frameW);
    height = Math.min(side, frameH);
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    originX = Math.round(Math.min(Math.max(cx - width / 2, 0), frameW - width));
    originY = Math.round(Math.min(Math.max(cy - height / 2, 0), frameH - height));
  }
  const fit = maxEdge / Math.max(width, height);
  const scale = fit >= 1 ? Math.min(MAX_UPSCALE, Math.floor(fit)) : fit;
  return { originX, originY, width, height, scale };
}

/** Upper-right, the label direction when there is no "outward" to point to. */
const UPPER_RIGHT: [number, number] = [Math.SQRT1_2, -Math.SQRT1_2];

/**
 * Unit direction, per point, in which to put its name: away from the centroid
 * of all the (finite) points, so names fan outward instead of covering the
 * animal. A lone point, one at the centroid, or one not placed gets upper-right.
 */
export function labelDirections(points: readonly (readonly [number, number])[]): [number, number][] {
  const placed = points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  const cx = placed.reduce((s, [x]) => s + x, 0) / (placed.length || 1);
  const cy = placed.reduce((s, [, y]) => s + y, 0) / (placed.length || 1);
  return points.map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    const len = Math.hypot(dx, dy);
    // Under a pixel from the centroid, "away" is noise.
    if (placed.length < 2 || !(len >= 1)) return [...UPPER_RIGHT];
    return [dx / len, dy / len];
  });
}

/**
 * Distances in frame pixels (1 decimal) between named points, for each pair
 * (skeleton edges, then symmetry pairs) whose two nodes are both given, keyed
 * "<a> - <b>". A pair listed twice, in either order, appears once.
 */
export function pairDistances(
  points: Readonly<Record<string, readonly [number, number]>>,
  pairs: readonly (readonly [string, string])[],
): Record<string, number> {
  const out: Record<string, number> = {};
  const seen = new Set<string>();
  for (const [a, b] of pairs) {
    const pa = points[a];
    const pb = points[b];
    if (!pa || !pb || a === b) continue;
    const key = [a, b].sort().join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    out[`${a} - ${b}`] = Math.round(Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) * 10) / 10;
  }
  return out;
}

/** Most grid lines along a picture's longer edge. */
export const MAX_GRID_LINES = 12;

/**
 * Grid spacing, in frame pixels, for a picture showing `span` frame pixels
 * along its longer edge: the smallest of 1, 2, 5, 10, 20, 25, 50, 100, 200,
 * 250, 500, ... that gives at most {@link MAX_GRID_LINES} lines (about 5 to 12).
 * Round numbers, so a position reads straight off the nearest lines.
 */
export function gridStep(span: number, maxLines = MAX_GRID_LINES): number {
  if (!(span > 0)) return 1;
  for (let decade = 1; ; decade *= 10) {
    // 25 is a nice step, 2.5 is not (the labels must stay whole pixels).
    const steps = decade >= 10 ? [1, 2, 2.5, 5] : [1, 2, 5];
    for (const m of steps) {
      const step = m * decade;
      if (span / step <= maxLines) return step;
    }
  }
}
