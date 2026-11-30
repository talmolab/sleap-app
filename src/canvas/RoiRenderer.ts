/**
 * Vector ROI overlay (#155): draws ROIs — the current video's static ROIs and
 * the frame's own — as in the vibes `labelroi` app: a polygon gets a
 * translucent fill and an outline, a polyline an open stroke, and every
 * editable vertex a dot (larger, ringed in white, when hovered or dragged).
 *
 * Split like the mask renderer: {@link buildRenderedRois} maps the data-model
 * ROIs to image-space paths + color (pure, unit-tested), and
 * {@link renderRois} paints them. Geometry is in source coordinates; the
 * caller passes the same `toImage` mapping poses use, so cropped `pkg.slp`
 * videos line up.
 */
import { PredictedROI, type ROI } from "@talmolab/sleap-io.js";
import type { RGB } from "@/lib/colorPalettes";
import {
  geometryRings,
  isEditableGeometry,
  type HitRoi,
  type Pt,
  type Ring,
  type RoiKey,
  type VertexHit,
} from "@/lib/roiGeometry";
import { maskCaption, PREDICTED_FILL_FACTOR } from "./MaskRenderer";
import { captionTextColor } from "./BboxRenderer";

/** One ROI, ready to draw and hit-test (image coordinates). */
export interface RenderedRoi extends HitRoi {
  roi: ROI;
  /** A static (whole-video) ROI rather than one on this frame. */
  isStatic: boolean;
  color: RGB;
  isPredicted: boolean;
  /** Prediction score (predicted ROIs only). */
  score?: number;
  /** Name, else category, else track name, else null. Drawn above the ROI. */
  label: string | null;
  isSelected: boolean;
  /** Under the pointer in the ROI list. */
  isHovered: boolean;
}

export interface BuildRoiOptions {
  /** Source → image coordinates (identity for uncropped videos). */
  toImage: (x: number, y: number) => [number, number];
  /** Color for an ROI, given its position among those drawn. */
  colorFor: (roi: ROI, position: number) => RGB;
  selectedKey?: RoiKey | null;
  hoveredKey?: RoiKey | null;
}

/** Map ROIs (static first, then the frame's) to image-space paths. Empty ROIs are skipped. */
export function buildRenderedRois(
  entries: readonly { key: RoiKey; roi: ROI; isStatic: boolean }[],
  opts: BuildRoiOptions,
): RenderedRoi[] {
  const out: RenderedRoi[] = [];
  entries.forEach(({ key, roi, isStatic }, position) => {
    // Ring indices stay aligned with the geometry's (vertex edits address them).
    const rings: Ring[] = geometryRings(roi.geometry).map((r) => ({
      closed: r.closed,
      points: r.points.map(([x, y]) => opts.toImage(x, y) as Pt),
    }));
    if (!rings.some((r) => r.points.length > 0)) return;
    const isPredicted = roi instanceof PredictedROI;
    out.push({
      key,
      roi,
      rings,
      editable: isEditableGeometry(roi.geometry),
      isStatic,
      color: opts.colorFor(roi, position),
      isPredicted,
      score: isPredicted ? (roi as PredictedROI).score : undefined,
      label: roi.name || roi.category || roi.track?.name || null,
      isSelected: !!opts.selectedKey && key === opts.selectedKey,
      isHovered: !!opts.hoveredKey && key === opts.hoveredKey,
    });
  });
  return out;
}

/** The drawn ROIs with one vertex moved to `at` (image coordinates), for a live drag. */
export function withDraggedVertex(
  rois: readonly RenderedRoi[],
  drag: (VertexHit & { at: Pt }) | null,
): RenderedRoi[] {
  if (!drag) return rois as RenderedRoi[];
  return rois.map((r) => {
    if (r.key !== drag.key || !r.rings[drag.ring]?.points[drag.vertex]) return r;
    const rings = r.rings.map((ring, i) =>
      i === drag.ring
        ? { ...ring, points: ring.points.map((p, k) => (k === drag.vertex ? drag.at : p)) }
        : ring,
    );
    return { ...r, rings };
  });
}

// --- Painting ----------------------------------------------------------------

export interface RoiRenderOptions {
  /** Current canvas scale (image px → screen px), to keep strokes constant on screen. */
  zoom: number;
  /** 0–1 polygon fill opacity (the mask opacity setting). */
  fillOpacity: number;
  /** 0–1 outline, vertex and caption opacity (shared with poses). */
  outlineOpacity: number;
  /** Draw the name / score caption. */
  showLabels: boolean;
  /** The vertex under the pointer or being dragged, drawn larger. */
  activeVertex?: VertexHit | null;
}

const css = ([r, g, b]: RGB, a = 1) => `rgba(${r}, ${g}, ${b}, ${a})`;
const clamp = (a: number) => Math.max(0, Math.min(1, a));

/** Image-space bounds of the drawn rings: [minX, minY, maxX, maxY]. */
function ringBounds(rings: readonly Ring[]): [number, number, number, number] {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rings) {
    for (const [x, y] of r.points) {
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  return [x0, y0, x1, y1];
}

/** Paint ROIs. Assumes the image transform is already applied to `ctx`. */
export function renderRois(
  ctx: CanvasRenderingContext2D,
  rois: readonly RenderedRoi[],
  opts: RoiRenderOptions,
): void {
  if (rois.length === 0) return;
  const px = 1 / Math.max(opts.zoom, 1e-6);
  for (const r of rois) {
    const emphasized = r.isSelected || r.isHovered;
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    // Closed rings fill together (even-odd, so holes stay open).
    const area = new Path2D();
    let hasArea = false;
    for (const ring of r.rings) {
      if (!ring.closed || ring.points.length < 3) continue;
      hasArea = true;
      area.moveTo(ring.points[0][0], ring.points[0][1]);
      for (let i = 1; i < ring.points.length; i++) area.lineTo(ring.points[i][0], ring.points[i][1]);
      area.closePath();
    }
    const fill = opts.fillOpacity * (r.isPredicted ? PREDICTED_FILL_FACTOR : 1) * (emphasized ? 1.3 : 1);
    if (hasArea && fill > 0) {
      ctx.globalAlpha = clamp(fill);
      ctx.fillStyle = css(r.color);
      ctx.fill(area, "evenodd");
    }

    // Outlines and open paths.
    ctx.globalAlpha = clamp(opts.outlineOpacity);
    ctx.strokeStyle = css(r.color);
    ctx.lineWidth = (emphasized ? 3 : 2) * px;
    ctx.setLineDash(r.isPredicted ? [6 * px, 4 * px] : []);
    for (const ring of r.rings) {
      if (ring.points.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(ring.points[0][0], ring.points[0][1]);
      for (let i = 1; i < ring.points.length; i++) ctx.lineTo(ring.points[i][0], ring.points[i][1]);
      if (ring.closed) ctx.closePath();
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Vertices (fixed size on screen). Points are always drawn; editable
    // shapes show their vertices so they can be grabbed.
    r.rings.forEach((ring, ri) => {
      if (!r.editable && ring.points.length > 1) return;
      ring.points.forEach(([x, y], vi) => {
        const active =
          !!opts.activeVertex &&
          opts.activeVertex.key === r.key &&
          opts.activeVertex.ring === ri &&
          opts.activeVertex.vertex === vi;
        const radius = (active ? 6 : emphasized ? 4 : 3) * px;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fillStyle = css(r.color);
        ctx.fill();
        if (active || emphasized) {
          ctx.lineWidth = (active ? 2.5 : 1.5) * px;
          ctx.strokeStyle = "rgba(255, 255, 255, 0.95)";
          ctx.stroke();
        }
      });
    });
    ctx.restore();

    const caption = opts.showLabels ? maskCaption(r) : null;
    if (caption) {
      const [x0, y0] = ringBounds(r.rings);
      const y = y0 - 4 * px;
      const fontPx = 11 * px;
      ctx.save();
      ctx.globalAlpha = clamp(opts.outlineOpacity);
      ctx.font = `${fontPx}px sans-serif`;
      const w = ctx.measureText(caption).width;
      ctx.fillStyle = css(r.color, 0.85);
      ctx.fillRect(x0, y - fontPx - 2 * px, w + 6 * px, fontPx + 3 * px);
      ctx.fillStyle = captionTextColor(r.color);
      ctx.textBaseline = "bottom";
      ctx.fillText(caption, x0 + 3 * px, y);
      ctx.restore();
    }
  }
}
