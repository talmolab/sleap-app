/**
 * Masks around poses: a pose instance's keypoints grown into a segmentation
 * mask, as Python sleap-io's `Instance.to_mask(height, width, ...)` does
 * (`to_roi` + `ROI.to_mask`, `sleap_io/model/roi.py`, v0.9.3):
 *
 *  - `method: "shapes"`: a disc of `nodeRadius` around every visible node and a
 *    band of `edgeRadius` along every edge whose two nodes are visible, merged.
 *    At least one radius must be > 0.
 *  - `method: "convex_hull"`: the convex hull of the visible nodes, grown by
 *    `hullRadius`. A hull with no area (one point, or points on a line) only
 *    makes a mask when `hullRadius` > 0.
 *
 * sleap-nn has no setting for this: it trains on the masks a file holds, and
 * sleap-io makes such masks from poses (its own tests use node 4, edge 2).
 *
 * To match Python's pixels without a geometry library, each piece is built as
 * the polygon shapely (GEOS) builds for it, and filled with sleap-io's
 * scanline rule (`_scanline_fill`):
 *  - a disc: a polygon of `4 * quadSegs` vertices at angles `k * π / (2 * quadSegs)`;
 *  - a band: two sides offset by the radius, with round caps whose vertices
 *    step by the same angle from the edge's direction;
 *  - a grown hull: the hull's sides offset outward, joined by arcs split into
 *    `round(angle / quantum)` equal steps (GEOS's `addDirectedFillet`);
 *  - filling: rows are sampled at `y + 0.5`, and each span between edge
 *    crossings fills columns `floor(xStart)` up to `ceil(xEnd)`.
 * Python merges the pieces first and fills the union; this fills each piece
 * and ORs them, which gives the same pixels except where the union has a hole
 * (a skeleton with a cycle and radii too small to close it), where Python also
 * clears the pixels the hole's border crosses.
 *
 * Pure (no canvas), so it's unit-tested against masks Python made.
 */
import {
  PredictedInstance,
  PredictedSegmentationMask,
  UserSegmentationMask,
  encodeRle,
  type Instance,
  type LabeledFrame,
  type SegmentationMask,
  type Video,
} from "@talmolab/sleap-io.js";

export type PoseMaskMethod = "shapes" | "convex_hull";

export interface PoseMaskSettings {
  method: PoseMaskMethod;
  /** Disc radius around each visible node (`"shapes"`), image px. */
  nodeRadius: number;
  /** Band half-width along each visible edge (`"shapes"`), image px. */
  edgeRadius: number;
  /** How far the hull is grown (`"convex_hull"`), image px. */
  hullRadius: number;
  /** Segments per quarter circle: how round the curves are (shapely's `quad_segs`). */
  quadSegs: number;
}

/** Python's `quad_segs` default. */
export const DEFAULT_QUAD_SEGS = 8;

export const DEFAULT_POSE_MASK_SETTINGS: PoseMaskSettings = {
  method: "shapes",
  nodeRadius: 10,
  edgeRadius: 6,
  hullRadius: 10,
  quadSegs: DEFAULT_QUAD_SEGS,
};

const nonNeg = (v: unknown, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
};

/** Settings with every field usable: radii ≥ 0, `quadSegs` an integer in 1–64. */
export function normalizePoseMaskSettings(s: Partial<PoseMaskSettings> | null | undefined): PoseMaskSettings {
  const d = DEFAULT_POSE_MASK_SETTINGS;
  const q = Math.round(Number(s?.quadSegs));
  return {
    method: s?.method === "convex_hull" ? "convex_hull" : "shapes",
    nodeRadius: nonNeg(s?.nodeRadius, d.nodeRadius),
    edgeRadius: nonNeg(s?.edgeRadius, d.edgeRadius),
    hullRadius: nonNeg(s?.hullRadius, d.hullRadius),
    quadSegs: Number.isFinite(q) ? Math.min(64, Math.max(1, q)) : d.quadSegs,
  };
}

/** Why these settings make no mask, or null when they're usable (Python raises for the first case). */
export function poseMaskSettingsProblem(s: PoseMaskSettings): string | null {
  if (s.method === "shapes" && !(s.nodeRadius > 0) && !(s.edgeRadius > 0)) {
    return "Set a node radius or an edge radius above 0.";
  }
  return null;
}

type Pt = [number, number];
/** A closed polygon's vertices (the last need not repeat the first). */
export type Ring = Pt[];

const ptAt = (c: Pt, r: number, a: number): Pt => [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)];

/** Shapely's `Point.buffer(r, quad_segs)`. */
export function discRing(c: Pt, r: number, quadSegs: number): Ring {
  const n = 4 * quadSegs;
  const step = Math.PI / (2 * quadSegs);
  const out: Ring = [];
  for (let k = 0; k < n; k++) out.push(ptAt(c, r, k * step));
  return out;
}

/** Shapely's `LineString([p0, p1]).buffer(r, quad_segs)`: a band with round caps. */
export function bandRing(p0: Pt, p1: Pt, r: number, quadSegs: number): Ring {
  if (p0[0] === p1[0] && p0[1] === p1[1]) return discRing(p0, r, quadSegs);
  const th = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
  const step = Math.PI / (2 * quadSegs);
  const out: Ring = [];
  // Cap around p1, from the left side to the right side.
  for (let i = 0; i <= 2 * quadSegs; i++) out.push(ptAt(p1, r, th + Math.PI / 2 - i * step));
  // Cap around p0, from the right side back to the left side.
  for (let i = 0; i <= 2 * quadSegs; i++) out.push(ptAt(p0, r, th - Math.PI / 2 - i * step));
  return out;
}

const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** Convex hull (monotone chain), counter-clockwise in x-right / y-up terms, without collinear points. */
export function convexHull(points: readonly Pt[]): Pt[] {
  const pts = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const uniq: Pt[] = [];
  for (const p of pts) {
    const last = uniq[uniq.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) uniq.push(p);
  }
  if (uniq.length <= 2) return uniq;
  const lower: Pt[] = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);
  // All collinear: the chain collapses to the two extremes (shapely gives a LineString).
  return hull.length >= 3 ? hull : [uniq[0], uniq[uniq.length - 1]];
}

/** A convex polygon (counter-clockwise from `convexHull`) grown by `r`, as GEOS buffers it. */
export function grownHullRing(hull: readonly Pt[], r: number, quadSegs: number): Ring {
  if (!(r > 0)) return [...hull];
  const quantum = Math.PI / (2 * quadSegs);
  const n = hull.length;
  const out: Ring = [];
  for (let i = 0; i < n; i++) {
    const prev = hull[(i - 1 + n) % n];
    const v = hull[i];
    const next = hull[(i + 1) % n];
    // Outward normals: the hull runs counter-clockwise, so outward is to the right of each side.
    const a0 = Math.atan2(v[1] - prev[1], v[0] - prev[0]) - Math.PI / 2;
    let a1 = Math.atan2(next[1] - v[1], next[0] - v[0]) - Math.PI / 2;
    while (a1 < a0) a1 += 2 * Math.PI;
    while (a1 - a0 >= 2 * Math.PI) a1 -= 2 * Math.PI;
    const total = a1 - a0;
    out.push(ptAt(v, r, a0));
    const nSegs = Math.floor(total / quantum + 0.5);
    if (nSegs >= 1) {
      const inc = total / nSegs;
      for (let k = 1; k < nSegs; k++) out.push(ptAt(v, r, a0 + k * inc));
    }
    out.push(ptAt(v, r, a1));
  }
  return out;
}

/**
 * The polygons whose union is the instance's mask region, in the coordinates
 * of `points` (one `[x, y]` per node; NaN for nodes that aren't visible).
 */
export function poseRings(
  points: ReadonlyArray<ArrayLike<number>>,
  edges: ReadonlyArray<readonly [number, number]>,
  settings: PoseMaskSettings,
): Ring[] {
  const q = settings.quadSegs;
  const pts: (Pt | null)[] = points.map((p) =>
    Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [p[0], p[1]] : null,
  );
  const visible = pts.filter((p): p is Pt => p !== null);
  if (visible.length === 0) return [];
  if (settings.method === "convex_hull") {
    const hull = convexHull(visible);
    const r = settings.hullRadius;
    if (hull.length >= 3) return [grownHullRing(hull, r, q)];
    if (!(r > 0)) return []; // a point or a line: no area to fill
    return hull.length === 1 ? [discRing(hull[0], r, q)] : [bandRing(hull[0], hull[1], r, q)];
  }
  const rings: Ring[] = [];
  if (settings.nodeRadius > 0) for (const p of visible) rings.push(discRing(p, settings.nodeRadius, q));
  if (settings.edgeRadius > 0) {
    for (const [s, d] of edges) {
      const a = pts[s];
      const b = pts[d];
      if (a && b) rings.push(bandRing(a, b, settings.edgeRadius, q));
    }
  }
  return rings;
}

/**
 * OR each ring into `out` (row-major `height` x `width`) with sleap-io's
 * scanline rule. Rings are in the raster's pixel coordinates.
 */
export function fillRings(rings: readonly Ring[], height: number, width: number, out?: Uint8Array): Uint8Array {
  const mask = out ?? new Uint8Array(height * width);
  const xs: number[] = [];
  for (const ring of rings) {
    const n = ring.length;
    if (n < 3) continue;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [, y] of ring) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(height - 1, Math.floor(maxY));
    for (let row = y0; row <= y1; row++) {
      const yc = row + 0.5;
      xs.length = 0;
      for (let i = 0; i < n; i++) {
        const [ax, ay] = ring[i];
        const [bx, by] = ring[(i + 1) % n];
        if (ay === by) continue;
        if (Math.min(ay, by) <= yc && yc < Math.max(ay, by)) {
          xs.push(ax + ((yc - ay) / (by - ay)) * (bx - ax));
        }
      }
      xs.sort((a, b) => a - b);
      const base = row * width;
      for (let j = 0; j + 1 < xs.length; j += 2) {
        const start = Math.max(0, Math.floor(xs[j]));
        const end = Math.min(width, Math.ceil(xs[j + 1]));
        if (end > start) mask.fill(1, base + start, base + end);
      }
    }
  }
  return mask;
}

/** Where a video's masks go: the displayed frame (a cropped video's window), in source coordinates. */
export interface MaskGridSpec {
  height: number;
  width: number;
  /** Source coordinates of mask pixel (0, 0)'s corner: a cropped video's crop origin, else [0, 0]. */
  offset: [number, number];
}

/**
 * The mask grid for `video`: its crop window when cropped, else its full frame
 * (`video.shape`). `fallback` gives the size when the video's shape isn't known
 * (the displayed frame's size, for the video on screen). Null when neither is.
 */
export function maskGridFor(video: Video | null, fallback?: [number, number] | null): MaskGridSpec | null {
  const crop = video?.cropRect ?? null;
  if (crop) {
    const [x1, y1, x2, y2] = crop;
    const width = Math.round(x2 - x1);
    const height = Math.round(y2 - y1);
    if (width > 0 && height > 0) return { height, width, offset: [x1, y1] };
  }
  const shape = video?.shape ?? null;
  if (shape && shape[1] > 0 && shape[2] > 0) return { height: shape[1], width: shape[2], offset: [0, 0] };
  if (fallback && fallback[0] > 0 && fallback[1] > 0) {
    return { height: Math.round(fallback[1]), width: Math.round(fallback[0]), offset: [0, 0] };
  }
  return null;
}

/** The instance's mask pixels on `grid`, or null when it covers none. */
export function poseMaskRaster(instance: Instance, settings: PoseMaskSettings, grid: MaskGridSpec): Uint8Array | null {
  if (poseMaskSettingsProblem(settings)) return null;
  const [ox, oy] = grid.offset;
  const pts = instance.numpy({ invisibleAsNaN: true }).map((p) => [p[0] - ox, p[1] - oy]);
  const rings = poseRings(pts, instance.skeleton.edgeIndices, settings);
  if (rings.length === 0) return null;
  const raster = fillRings(rings, grid.height, grid.width);
  for (let i = 0; i < raster.length; i++) if (raster[i]) return raster;
  return null;
}

/** A mask the dialog would add, linked to its instance. */
export interface PoseMask {
  instance: Instance;
  mask: SegmentationMask;
  /** Mask pixels (on its own grid). */
  area: number;
}

export interface DerivePoseMaskOptions {
  /** Also make masks for predicted instances (as predicted masks with the pose's score). */
  includePredicted?: boolean;
}

/** An instance's category as a mask stores it: a string (newer sleap-io.js gives instances a `Category`). */
function categoryName(category: unknown): string | undefined {
  if (typeof category === "string") return category || undefined;
  const name = (category as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" && name ? name : undefined;
}

/** Count of foreground pixels. */
function countOn(raster: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < raster.length; i++) n += raster[i];
  return n;
}

/**
 * The instances on `lf` that would get a mask: those with a visible point and
 * no mask of their own (a user instance with a linked user mask, or a
 * prediction with any linked mask, already has one). Cheap: no pixels.
 */
export function poseMaskCandidates(lf: LabeledFrame, opts: DerivePoseMaskOptions = {}): Instance[] {
  const userMasked = new Set<unknown>();
  const anyMasked = new Set<unknown>();
  for (const m of lf.masks ?? []) {
    if (!m.instance) continue;
    anyMasked.add(m.instance);
    if (!(m instanceof PredictedSegmentationMask)) userMasked.add(m.instance);
  }
  return lf.instances.filter((instance) => {
    const predicted = instance instanceof PredictedInstance;
    if (predicted ? !opts.includePredicted || anyMasked.has(instance) : userMasked.has(instance)) return false;
    return !instance.isEmpty;
  });
}

/** The Python call that makes the same mask, for the dialog to show. */
export function poseMaskPythonCall(s: PoseMaskSettings): string {
  const q = s.quadSegs !== DEFAULT_QUAD_SEGS ? `, quad_segs=${s.quadSegs}` : "";
  return s.method === "convex_hull"
    ? `instance.to_mask(h, w, method="convex_hull", radius=${s.hullRadius}${q})`
    : `instance.to_mask(h, w, node_radius=${s.nodeRadius}, edge_radius=${s.edgeRadius}${q})`;
}

/**
 * The mask around each instance on `lf` that has no mask of its own, as Python
 * sleap-io's `Instance.to_mask` makes it: a user instance with a linked user
 * mask, or a prediction with any linked mask, is skipped, as are instances
 * that would cover no pixel (Python would add an empty mask for those).
 *
 * The mask carries the instance's track, tracking score and category, like
 * Python's; a prediction gives a `PredictedSegmentationMask` with its score.
 */
export function derivePoseMasks(
  lf: LabeledFrame,
  settings: PoseMaskSettings,
  grid: MaskGridSpec,
  opts: DerivePoseMaskOptions = {},
): PoseMask[] {
  if (poseMaskSettingsProblem(settings)) return [];
  const out: PoseMask[] = [];
  for (const instance of poseMaskCandidates(lf, opts)) {
    const predicted = instance instanceof PredictedInstance;
    const raster = poseMaskRaster(instance, settings, grid);
    if (!raster) continue;
    const meta = {
      offset: grid.offset,
      track: instance.track ?? null,
      trackingScore: (instance as { trackingScore?: number | null }).trackingScore ?? null,
      category: categoryName((instance as { category?: unknown }).category),
      instance,
    };
    const mask = predicted
      ? new PredictedSegmentationMask({
          rleCounts: encodeRle(raster, grid.height, grid.width),
          height: grid.height,
          width: grid.width,
          score: (instance as PredictedInstance).score,
          ...meta,
        })
      : UserSegmentationMask.fromArray(raster, grid.height, grid.width, meta);
    out.push({ instance, mask, area: countOn(raster) });
  }
  return out;
}
