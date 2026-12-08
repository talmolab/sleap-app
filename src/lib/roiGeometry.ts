/**
 * Pure geometry helpers for regions of interest (ROIs): the GeoJSON-style
 * geometries sleap-io.js stores in `labels.staticRois` (whole-video) and
 * `LabeledFrame.rois` (one frame). Used by the ROI overlay, its hit-testing and
 * the ROI tool. Nothing here touches the store or the canvas.
 *
 * Geometries are never edited in place: undo snapshots share them between the
 * live ROI and its clone (see `cloneObject` in CommandContext), so every edit
 * builds a new geometry object.
 */
import type { Geometry } from "@talmolab/sleap-io.js";

export type Xy = [number, number];

/** Apply `fn` to every coordinate of `g`, returning a new geometry. */
export function mapGeometry(g: Geometry, fn: (x: number, y: number) => Xy): Geometry {
  const pt = (c: number[]): number[] => fn(c[0], c[1]);
  switch (g.type) {
    case "Point":
      return { type: "Point", coordinates: pt(g.coordinates) };
    case "MultiPoint":
      return { type: "MultiPoint", coordinates: g.coordinates.map(pt) };
    case "LineString":
      return { type: "LineString", coordinates: g.coordinates.map(pt) };
    case "Polygon":
      return { type: "Polygon", coordinates: g.coordinates.map((ring) => ring.map(pt)) };
    case "MultiPolygon":
      return {
        type: "MultiPolygon",
        coordinates: g.coordinates.map((poly) => poly.map((ring) => ring.map(pt))),
      };
    case "GeometryCollection":
      return { type: "GeometryCollection", geometries: g.geometries.map((c) => mapGeometry(c, fn)) };
  }
}

/** `g` moved by `(dx, dy)`. */
export function translateGeometry(g: Geometry, dx: number, dy: number): Geometry {
  return mapGeometry(g, (x, y) => [x + dx, y + dy]);
}

/** The parts of a geometry, flattened for drawing and hit-testing. */
export interface GeometryParts {
  /** Each polygon as its rings (first = outer, rest = holes), closed. */
  polygons: Xy[][][];
  lines: Xy[][];
  points: Xy[];
}

/** Flatten `g` into polygons, lines and points (mapped through `fn`). */
export function geometryParts(g: Geometry, fn: (x: number, y: number) => Xy = (x, y) => [x, y]): GeometryParts {
  const out: GeometryParts = { polygons: [], lines: [], points: [] };
  const pt = (c: number[]) => fn(c[0], c[1]);
  const walk = (geo: Geometry) => {
    switch (geo.type) {
      case "Point":
        out.points.push(pt(geo.coordinates));
        break;
      case "MultiPoint":
        out.points.push(...geo.coordinates.map(pt));
        break;
      case "LineString":
        out.lines.push(geo.coordinates.map(pt));
        break;
      case "Polygon":
        out.polygons.push(geo.coordinates.map((ring) => ring.map(pt)));
        break;
      case "MultiPolygon":
        for (const poly of geo.coordinates) out.polygons.push(poly.map((ring) => ring.map(pt)));
        break;
      case "GeometryCollection":
        geo.geometries.forEach(walk);
        break;
    }
  };
  walk(g);
  return out;
}

/** A short human name for a geometry's shape: "polygon", "point", ... */
export function geometryKind(g: Geometry): string {
  switch (g.type) {
    case "Point":
      return "point";
    case "MultiPoint":
      return "points";
    case "LineString":
      return "line";
    case "Polygon":
      return "polygon";
    case "MultiPolygon":
      return "polygons";
    case "GeometryCollection":
      return "mixed";
  }
}

/** Every coordinate in `parts`, for centroids and bounds. */
function allPoints(parts: GeometryParts): Xy[] {
  return [...parts.points, ...parts.lines.flat(), ...parts.polygons.flatMap((p) => p[0] ?? [])];
}

/** Mean of the outer-ring / line / point coordinates (a label anchor, not an area centroid). */
export function geometryAnchor(parts: GeometryParts): Xy | null {
  const pts = allPoints(parts);
  if (pts.length === 0) return null;
  // The top-most coordinate, so a caption drawn above it clears the shape.
  return pts.reduce((a, b) => (b[1] < a[1] ? b : a));
}

/** Even-odd point-in-polygon over all rings (holes excluded). */
export function pointInPolygon(x: number, y: number, rings: Xy[][]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** Distance from `(x, y)` to the segment `a`–`b`. */
export function distToSegment(x: number, y: number, a: Xy, b: Xy): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len2));
  return Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy));
}

/**
 * Whether `(x, y)` hits `parts`: within `tol` of a point, a line or a polygon
 * edge, or inside a polygon when `fillHit` is set (the selected ROI can be
 * grabbed anywhere inside; others only by their outline, so a large static
 * arena doesn't swallow every click on the frame).
 */
export function hitGeometry(parts: GeometryParts, x: number, y: number, tol: number, fillHit: boolean): boolean {
  if (parts.points.some(([px, py]) => Math.hypot(x - px, y - py) <= tol)) return true;
  const nearPath = (path: Xy[], closed: boolean) => {
    const n = path.length;
    for (let i = 0; i < n - (closed ? 0 : 1); i++) {
      if (distToSegment(x, y, path[i], path[(i + 1) % n]) <= tol) return true;
    }
    return false;
  };
  if (parts.lines.some((l) => nearPath(l, false))) return true;
  for (const rings of parts.polygons) {
    if (rings.some((r) => nearPath(r, true))) return true;
    if (fillHit && pointInPolygon(x, y, rings)) return true;
  }
  return false;
}

/** A closed polygon geometry from its vertices (the ring is closed here). */
export function polygonFromVertices(vertices: Xy[]): Geometry {
  const ring = vertices.map(([x, y]) => [x, y]);
  ring.push([vertices[0][0], vertices[0][1]]);
  return { type: "Polygon", coordinates: [ring] };
}

/** A point geometry. */
export function pointGeometry(x: number, y: number): Geometry {
  return { type: "Point", coordinates: [x, y] };
}

/** Minimum vertices for a polygon ROI. */
export const MIN_POLYGON_VERTICES = 3;

/**
 * What a click does while drawing a polygon with `draft` vertices placed:
 * close the polygon (a click on the first vertex, once there are enough) or
 * add a vertex. `tol` is in the same units as the coordinates.
 */
export function polygonClickAction(draft: Xy[], x: number, y: number, tol: number): "close" | "add" {
  if (draft.length >= MIN_POLYGON_VERTICES) {
    const [fx, fy] = draft[0];
    if (Math.hypot(x - fx, y - fy) <= tol) return "close";
  }
  return "add";
}

/**
 * `vertices` without ones within `tol` of the vertex before them (a
 * double-click to finish a polygon lands two presses on one spot).
 */
export function dropRepeatedVertices(vertices: Xy[], tol: number): Xy[] {
  return vertices.filter(
    (v, i) => i === 0 || Math.hypot(v[0] - vertices[i - 1][0], v[1] - vertices[i - 1][1]) > tol,
  );
}
