/**
 * Geometry for editing masks with the polygon tool: turning a drawn polygon
 * into mask pixels, adding it to or cutting it from a mask, and finding the
 * mask under a point. (A plain polygon becomes a vector ROI; see
 * roiGeometry.ts.) Pure, so it's unit-tested without a canvas.
 *
 * Polygons are in source (full-frame) coordinates. A mask is a raster in its
 * own pixel grid, placed by `scale` / `offset` (`source = maskPx / scale +
 * offset`), so a polygon is mapped into that grid before it's filled. Pixel
 * (c, r) covers `[c, c + 1) x [r, r + 1)` in mask space and is inside when its
 * center is (sleap-io's `rasterizeGeometry`).
 */
import { rasterizeGeometry, type SegmentationMask } from "@talmolab/sleap-io.js";
import { ENCLOSED_FRACTION } from "@/lib/bboxLinking";

export type Pt = [number, number];

/** Fewest vertices a polygon needs to enclose anything. */
export const MIN_POLYGON_POINTS = 3;

/** The pixel grid of a mask: its size and placement in source coordinates. */
export interface MaskGrid {
  height: number;
  width: number;
  scale: [number, number];
  offset: [number, number];
}

/** Fill `points` (source coordinates) into a raster on `grid`. */
export function polygonRaster(points: readonly Pt[], grid: MaskGrid): Uint8Array {
  const [sx, sy] = grid.scale;
  const [ox, oy] = grid.offset;
  const ring = points.map(([x, y]) => [(x - ox) * sx, (y - oy) * sy]);
  if (ring.length >= MIN_POLYGON_POINTS) {
    const [fx, fy] = ring[0];
    const [lx, ly] = ring[ring.length - 1];
    if (fx !== lx || fy !== ly) ring.push([fx, fy]);
  }
  return rasterizeGeometry({ type: "Polygon", coordinates: [ring] }, grid.height, grid.width);
}

/** Brush tip: a disc, or an axis-aligned square (side = 2 × radius). */
export type BrushShape = "round" | "square";

/** The `t` in [0, 1] where `lo <= c - (a + t * d) <= hi`, as [t0, t1]; null when none. */
function axisRange(c: number, a: number, d: number, r: number): [number, number] | null {
  if (d === 0) return Math.abs(c - a) <= r ? [0, 1] : null;
  const t0 = (c - a - r) / d;
  const t1 = (c - a + r) / d;
  const lo = Math.max(0, Math.min(t0, t1));
  const hi = Math.min(1, Math.max(t0, t1));
  return lo <= hi ? [lo, hi] : null;
}

/**
 * A brush stroke on `grid`: every pixel whose center the brush tip covers
 * somewhere along the path through `points` (source coordinates). A round tip
 * covers what lies within `radius` (source pixels) of the path; a square one,
 * what a square of side 2 × `radius` centered on the path covers. One point
 * paints one tip. Pixels are sampled at their centers, as polygons are.
 */
export function strokeRaster(
  points: readonly Pt[],
  radius: number,
  grid: MaskGrid,
  shape: BrushShape = "round",
): Uint8Array {
  const out = new Uint8Array(grid.height * grid.width);
  if (points.length === 0 || !(radius > 0)) return out;
  const [sx, sy] = grid.scale;
  const [ox, oy] = grid.offset;
  const r2 = radius * radius;
  // Source position of pixel (col, row)'s center.
  const srcX = (c: number) => (c + 0.5) / sx + ox;
  const srcY = (r: number) => (r + 0.5) / sy + oy;
  const segs: [Pt, Pt][] = points.length === 1 ? [[points[0], points[0]]] : [];
  for (let i = 1; i < points.length; i++) segs.push([points[i - 1], points[i]]);
  for (const [a, b] of segs) {
    const minX = Math.min(a[0], b[0]) - radius;
    const maxX = Math.max(a[0], b[0]) + radius;
    const minY = Math.min(a[1], b[1]) - radius;
    const maxY = Math.max(a[1], b[1]) + radius;
    const c0 = Math.max(0, Math.floor((minX - ox) * sx - 0.5));
    const c1 = Math.min(grid.width - 1, Math.ceil((maxX - ox) * sx - 0.5));
    const r0 = Math.max(0, Math.floor((minY - oy) * sy - 0.5));
    const r1 = Math.min(grid.height - 1, Math.ceil((maxY - oy) * sy - 0.5));
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    for (let r = r0; r <= r1; r++) {
      const y = srcY(r);
      for (let c = c0; c <= c1; c++) {
        const x = srcX(c);
        if (shape === "square") {
          // Some square on the segment covers (x, y): the t ranges where it
          // does on each axis overlap.
          const tx = axisRange(x, a[0], dx, radius);
          const ty = tx && axisRange(y, a[1], dy, radius);
          if (tx && ty && Math.max(tx[0], ty[0]) <= Math.min(tx[1], ty[1])) out[r * grid.width + c] = 1;
          continue;
        }
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len2)) : 0;
        const ex = x - (a[0] + t * dx);
        const ey = y - (a[1] + t * dy);
        if (ex * ex + ey * ey <= r2) out[r * grid.width + c] = 1;
      }
    }
  }
  return out;
}

/** `base` with `shape` added (union) or cut out (difference). Returns a new array. */
export function combineRasters(
  base: ArrayLike<number>,
  shape: ArrayLike<number>,
  op: "add" | "cut",
): Uint8Array {
  const out = new Uint8Array(base.length);
  for (let i = 0; i < out.length; i++) {
    const b = base[i] ? 1 : 0;
    const s = shape[i] ? 1 : 0;
    out[i] = op === "add" ? b | s : b & (s ^ 1);
  }
  return out;
}

/** True when the raster has no foreground pixel. */
export function isEmptyRaster(raster: ArrayLike<number>): boolean {
  for (let i = 0; i < raster.length; i++) if (raster[i]) return false;
  return true;
}

/** Even-odd point-in-polygon test (ring need not be closed). */
export function pointInPolygon(x: number, y: number, points: readonly Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Whether `mask` covers the source point (x, y). */
export function maskContains(mask: SegmentationMask, x: number, y: number): boolean {
  const c = Math.floor((x - mask.offset[0]) * mask.scale[0]);
  const r = Math.floor((y - mask.offset[1]) * mask.scale[1]);
  if (c < 0 || r < 0 || c >= mask.width || r >= mask.height) return false;
  return mask.data[r * mask.width + c] !== 0;
}

/**
 * Index of the topmost mask (last drawn) covering the source point, or null.
 * When `preferred` covers the point too it wins, so clicking inside the
 * selected mask keeps it selected even where masks overlap.
 */
export function maskIndexAt(
  masks: readonly SegmentationMask[],
  x: number,
  y: number,
  preferred: number | null = null,
): number | null {
  if (preferred !== null && masks[preferred] && maskContains(masks[preferred], x, y)) return preferred;
  for (let i = masks.length - 1; i >= 0; i--) {
    if (maskContains(masks[i], x, y)) return i;
  }
  return null;
}

/** True when `p` is within `tolerance` of the first vertex of a polygon that can close. */
export function closesPolygon(points: readonly Pt[], p: Pt, tolerance: number): boolean {
  if (points.length < MIN_POLYGON_POINTS) return false;
  const [fx, fy] = points[0];
  return Math.hypot(p[0] - fx, p[1] - fy) <= tolerance;
}

/** Drop consecutive vertices closer than `eps` (a double-click adds two). */
export function dedupePolygon(points: readonly Pt[], eps: number): Pt[] {
  const out: Pt[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > eps) out.push(p);
  }
  return out;
}

/**
 * Whether most (≥ {@link ENCLOSED_FRACTION}) of a pose instance's visible
 * points lie inside the polygon: the rule a drawn box uses to link itself to
 * the instance it encloses.
 */
export function instanceInsidePolygon(
  inst: { points: readonly { xy: readonly number[]; visible: boolean }[] },
  points: readonly Pt[],
): boolean {
  let visible = 0;
  let inside = 0;
  for (const p of inst.points) {
    const [x, y] = p.xy;
    if (!p.visible || Number.isNaN(x) || Number.isNaN(y)) continue;
    visible++;
    if (pointInPolygon(x, y, points)) inside++;
  }
  return visible > 0 && inside / visible >= ENCLOSED_FRACTION;
}

/** What a finished polygon does. */
export type PolygonAction =
  | { kind: "new" }
  | { kind: "edit"; op: "add" | "cut"; index: number }
  | { kind: "needsSelection" };

/**
 * Decide what a finished polygon does, from the modifiers held at its first
 * click and the selected mask. By default a polygon is new (a vector ROI),
 * whatever is selected. Alt cuts it from the selected mask (with nothing
 * selected there's nothing to cut). Shift adds it to the selected mask, for
 * one animal in several pieces (with nothing selected, a new ROI).
 */
export function polygonAction(
  mods: { cut: boolean; add: boolean },
  selected: number | null,
): PolygonAction {
  if (mods.cut) return selected === null ? { kind: "needsSelection" } : { kind: "edit", op: "cut", index: selected };
  if (mods.add && selected !== null) return { kind: "edit", op: "add", index: selected };
  return { kind: "new" };
}

/** Smallest and largest brush / eraser diameters, in frame pixels. */
export const BRUSH_SIZE_MIN = 1;
export const BRUSH_SIZE_MAX = 400;

/**
 * The brush size one step smaller (`dir` -1) or bigger (+1): about 15% per
 * step, at least 1 px, clamped to the allowed range.
 */
export function stepBrushSize(size: number, dir: -1 | 1): number {
  const step = Math.max(1, Math.round(size * 0.15));
  return Math.min(BRUSH_SIZE_MAX, Math.max(BRUSH_SIZE_MIN, Math.round(size) + dir * step));
}
