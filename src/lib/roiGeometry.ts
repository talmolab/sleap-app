/**
 * Vector ROIs (#155): geometry for drawing, editing, measuring and
 * hit-testing sleap-io `ROI`s, as in the vibes `labelroi` app — polygons
 * (closed) and polylines (open paths) whose vertices stay editable.
 *
 * An ROI lives in one of two places:
 * - the project's **static** ROIs (`Labels.staticRois`, tied to a video, no
 *   frame): drawn once, shown on every frame of that video — labelroi's
 *   model, e.g. an arena;
 * - a **frame**'s ROIs (`LabeledFrame.rois`): only on that frame.
 * A {@link RoiRef} names one by list and index.
 *
 * Geometry is GeoJSON-style (sleap-io's `Geometry`), in source (full-frame)
 * coordinates. A polygon ring is stored closed (last vertex = first); the
 * editing helpers here work on its vertices without that duplicate. Pure, so
 * it's unit-tested without a canvas.
 */
import type { Geometry } from "@talmolab/sleap-io.js";
import type { Pt } from "@/lib/maskPolygon";

export type { Pt };

/** What the polygon tool draws. */
export type RoiShape = "polygon" | "polyline";

/** Fewest vertices a polygon / polyline needs. */
export const MIN_POLYGON_VERTICES = 3;
export const MIN_POLYLINE_VERTICES = 2;

// --- Addressing --------------------------------------------------------------

/** An ROI by list: the project's static ROIs, or the current frame's. */
export interface RoiRef {
  static: boolean;
  index: number;
}

/** A {@link RoiRef} as a string (`"s3"`, `"f0"`), for store state and React keys. */
export type RoiKey = string;

export const roiKey = (r: RoiRef): RoiKey => `${r.static ? "s" : "f"}${r.index}`;

export function parseRoiKey(key: RoiKey | null | undefined): RoiRef | null {
  const m = /^([sf])(\d+)$/.exec(key ?? "");
  return m ? { static: m[1] === "s", index: Number(m[2]) } : null;
}

// --- Building ----------------------------------------------------------------

/** A closed polygon from its vertices (the ring is closed here). */
export function polygonGeometry(points: readonly Pt[]): Geometry {
  const ring = points.map(([x, y]) => [x, y]);
  if (ring.length > 0) ring.push([ring[0][0], ring[0][1]]);
  return { type: "Polygon", coordinates: [ring] };
}

/** An open polyline from its vertices. */
export function lineGeometry(points: readonly Pt[]): Geometry {
  return { type: "LineString", coordinates: points.map(([x, y]) => [x, y]) };
}

/** Drawn points → geometry for the chosen shape, or null when there are too few. */
export function shapeGeometry(shape: RoiShape, points: readonly Pt[]): Geometry | null {
  if (shape === "polygon") return points.length >= MIN_POLYGON_VERTICES ? polygonGeometry(points) : null;
  return points.length >= MIN_POLYLINE_VERTICES ? lineGeometry(points) : null;
}

/** Map every coordinate of a geometry (e.g. source ↔ image). Returns a new geometry. */
export function mapGeometry(g: Geometry, f: (x: number, y: number) => readonly number[]): Geometry {
  const pt = (c: number[]) => {
    const [x, y] = f(c[0], c[1]);
    return [x, y];
  };
  switch (g.type) {
    case "Point":
      return { type: "Point", coordinates: pt(g.coordinates) };
    case "MultiPoint":
      return { type: "MultiPoint", coordinates: g.coordinates.map(pt) };
    case "LineString":
      return { type: "LineString", coordinates: g.coordinates.map(pt) };
    case "Polygon":
      return { type: "Polygon", coordinates: g.coordinates.map((r) => r.map(pt)) };
    case "MultiPolygon":
      return { type: "MultiPolygon", coordinates: g.coordinates.map((p) => p.map((r) => r.map(pt))) };
    case "GeometryCollection":
      return { type: "GeometryCollection", geometries: g.geometries.map((s) => mapGeometry(s, f)) };
  }
}

// --- Rings ---------------------------------------------------------------------

/**
 * One drawable path of a geometry: its vertices (a closed ring without the
 * closing duplicate), whether it closes, and — for polygon rings — whether it
 * is the outer boundary or a hole. A point is a one-vertex open path.
 */
export interface Ring {
  points: Pt[];
  closed: boolean;
}

/** A closed ring's vertices without the closing duplicate. */
function openRing(ring: readonly number[][]): Pt[] {
  const pts = ring.map((c) => [c[0], c[1]] as Pt);
  if (pts.length > 1) {
    const [fx, fy] = pts[0];
    const [lx, ly] = pts[pts.length - 1];
    if (fx === lx && fy === ly) pts.pop();
  }
  return pts;
}

/** Every path of a geometry, for drawing and hit-testing. */
export function geometryRings(g: Geometry): Ring[] {
  switch (g.type) {
    case "Point":
      return [{ points: [[g.coordinates[0], g.coordinates[1]]], closed: false }];
    case "MultiPoint":
      return g.coordinates.map((c) => ({ points: [[c[0], c[1]] as Pt], closed: false }));
    case "LineString":
      return [{ points: g.coordinates.map((c) => [c[0], c[1]] as Pt), closed: false }];
    case "Polygon":
      return g.coordinates.map((r) => ({ points: openRing(r), closed: true }));
    case "MultiPolygon":
      return g.coordinates.flatMap((p) => p.map((r) => ({ points: openRing(r), closed: true })));
    case "GeometryCollection":
      return g.geometries.flatMap(geometryRings);
  }
}

/**
 * Whether the vertices can be edited here: a polygon (any of its rings) or a
 * polyline — what the polygon tool draws. Multi-part and point geometries
 * (e.g. read from a file) are shown but not edited.
 */
export function isEditableGeometry(g: Geometry): boolean {
  return g.type === "Polygon" || g.type === "LineString";
}

/** Short name of a geometry's shape, for the ROI list. */
export function shapeLabel(g: Geometry): string {
  switch (g.type) {
    case "Polygon":
      return "polygon";
    case "LineString":
      return "polyline";
    case "Point":
      return "point";
    case "MultiPoint":
      return "points";
    case "MultiPolygon":
      return "multipolygon";
    case "GeometryCollection":
      return "collection";
  }
}

// --- Editing -------------------------------------------------------------------

/**
 * Move vertex `vertex` of ring `ring` to `p`. Returns a new geometry (undo
 * snapshots share the old one), or null for a geometry or index that can't
 * be edited.
 */
export function moveVertex(g: Geometry, ring: number, vertex: number, p: Pt): Geometry | null {
  if (g.type === "LineString") {
    if (ring !== 0 || !g.coordinates[vertex]) return null;
    const coordinates = g.coordinates.map((c) => [c[0], c[1]]);
    coordinates[vertex] = [p[0], p[1]];
    return { type: "LineString", coordinates };
  }
  if (g.type === "Polygon") {
    const r = g.coordinates[ring];
    if (!r) return null;
    const pts = openRing(r);
    if (!pts[vertex]) return null;
    pts[vertex] = [p[0], p[1]];
    const coordinates = g.coordinates.map((c, i) =>
      i === ring ? [...pts.map(([x, y]) => [x, y]), [pts[0][0], pts[0][1]]] : c.map((v) => [v[0], v[1]]),
    );
    return { type: "Polygon", coordinates };
  }
  return null;
}

/**
 * Remove vertex `vertex` of ring `ring`. Returns a new geometry, or null when
 * the ring would drop below its minimum (3 vertices for a polygon ring, 2 for
 * a polyline) or the geometry can't be edited.
 */
export function removeVertex(g: Geometry, ring: number, vertex: number): Geometry | null {
  if (g.type === "LineString") {
    if (ring !== 0 || !g.coordinates[vertex] || g.coordinates.length <= MIN_POLYLINE_VERTICES) return null;
    return {
      type: "LineString",
      coordinates: g.coordinates.filter((_, i) => i !== vertex).map((c) => [c[0], c[1]]),
    };
  }
  if (g.type === "Polygon") {
    const r = g.coordinates[ring];
    if (!r) return null;
    const pts = openRing(r);
    if (!pts[vertex] || pts.length <= MIN_POLYGON_VERTICES) return null;
    pts.splice(vertex, 1);
    const coordinates = g.coordinates.map((c, i) =>
      i === ring ? [...pts.map(([x, y]) => [x, y]), [pts[0][0], pts[0][1]]] : c.map((v) => [v[0], v[1]]),
    );
    return { type: "Polygon", coordinates };
  }
  return null;
}

/** Fewest vertices the ring can keep. */
export const minVertices = (closed: boolean) => (closed ? MIN_POLYGON_VERTICES : MIN_POLYLINE_VERTICES);

// --- Measuring -----------------------------------------------------------------

/** Length of a path (a closed ring includes its closing edge). */
function pathLength(r: Ring): number {
  let len = 0;
  for (let i = 0; i + 1 < r.points.length; i++) {
    len += Math.hypot(r.points[i + 1][0] - r.points[i][0], r.points[i + 1][1] - r.points[i][1]);
  }
  if (r.closed && r.points.length > 2) {
    const a = r.points[r.points.length - 1];
    len += Math.hypot(r.points[0][0] - a[0], r.points[0][1] - a[1]);
  }
  return len;
}

/** Total boundary length, as labelroi's `perimeter` (holes included). */
export function geometryPerimeter(g: Geometry): number {
  return geometryRings(g).reduce((s, r) => s + pathLength(r), 0);
}

/** Number of vertices (a closed ring's duplicate not counted), as labelroi's `vertex_count`. */
export function vertexCount(g: Geometry): number {
  return geometryRings(g).reduce((s, r) => s + r.points.length, 0);
}

// --- Hit-testing ----------------------------------------------------------------

/** Distance from (x, y) to segment a–b. */
export function distToSegment(x: number, y: number, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len2));
  return Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy));
}

/** Whether (x, y) is within `tol` of a path's edges (or of its only point). */
function nearPath(r: Ring, x: number, y: number, tol: number): boolean {
  const pts = r.points;
  if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]) <= tol;
  const n = r.closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    if (distToSegment(x, y, pts[i], pts[(i + 1) % pts.length]) <= tol) return true;
  }
  return false;
}

/** Even-odd inside test over every closed ring (so a hole is outside). */
function insideRings(rings: readonly Ring[], x: number, y: number): boolean {
  let inside = false;
  for (const r of rings) {
    if (!r.closed || r.points.length < 3) continue;
    const pts = r.points;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** The parts of a drawn ROI the hit tests need (image coordinates). */
export interface HitRoi {
  key: RoiKey;
  rings: Ring[];
  editable: boolean;
}

/** Whether (x, y) is inside a filled ROI or within `tol` of its outline. */
export function roiContains(roi: HitRoi, x: number, y: number, tol: number): boolean {
  return insideRings(roi.rings, x, y) || roi.rings.some((r) => nearPath(r, x, y, tol));
}

/** Topmost (last drawn) first, with `preferred` ahead of all. */
function hitOrder<T extends HitRoi>(rois: readonly T[], preferred: RoiKey | null): T[] {
  const order = [...rois].reverse();
  const k = preferred ? order.findIndex((r) => r.key === preferred) : -1;
  if (k > 0) order.unshift(...order.splice(k, 1));
  return order;
}

/**
 * The ROI under (x, y), or null: topmost first, but `preferred` (the
 * selected ROI) wins where it covers the point, so clicking inside it keeps it
 * selected where ROIs overlap.
 */
export function roiKeyAt(
  rois: readonly HitRoi[],
  x: number,
  y: number,
  tol: number,
  preferred: RoiKey | null = null,
): RoiKey | null {
  for (const r of hitOrder(rois, preferred)) if (roiContains(r, x, y, tol)) return r.key;
  return null;
}

/** A vertex of an editable ROI under (x, y). */
export interface VertexHit {
  key: RoiKey;
  ring: number;
  vertex: number;
}

/** The editable vertex within `tol` of (x, y), selected ROI first, then topmost. */
export function roiVertexAt(
  rois: readonly HitRoi[],
  x: number,
  y: number,
  tol: number,
  preferred: RoiKey | null = null,
): VertexHit | null {
  for (const r of hitOrder(rois, preferred)) {
    if (!r.editable) continue;
    let best: VertexHit | null = null;
    let bestD = tol;
    r.rings.forEach((ring, ri) =>
      ring.points.forEach(([vx, vy], vi) => {
        const d = Math.hypot(x - vx, y - vy);
        if (d <= bestD) {
          bestD = d;
          best = { key: r.key, ring: ri, vertex: vi };
        }
      }),
    );
    if (best) return best;
  }
  return null;
}
