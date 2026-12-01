/**
 * Region-of-interest overlay: draws static ROIs (`labels.staticRois`, every
 * frame of their video) and this frame's ROIs (`LabeledFrame.rois`) — polygons,
 * points and lines — on the overlay canvas.
 *
 * Split like the box renderer: {@link buildRenderedRois} turns ROIs into plain
 * image-space geometry (pure, unit-tested) and {@link renderRois} paints it.
 * ROIs are stored in source (full-frame) coordinates; the caller passes the
 * same `toImage` mapping the poses use, so cropped `pkg.slp` videos line up.
 */
import { PredictedROI, type ROI } from "@talmolab/sleap-io.js";
import type { RGB } from "@/lib/colorPalettes";
import { geometryAnchor, geometryParts, hitGeometry, type GeometryParts, type Xy } from "@/lib/roiGeometry";
import type { RoiRef } from "@/commands/roiCommands";
import { captionTextColor } from "./BboxRenderer";

/** One ROI, ready to draw. */
export interface RenderedRoi {
  ref: RoiRef;
  parts: GeometryParts;
  color: RGB;
  isPredicted: boolean;
  /** Static (whole-video) ROI. */
  isStatic: boolean;
  score?: number;
  /** Name, else category, else track name, else null. Drawn above the ROI. */
  label: string | null;
  isSelected: boolean;
}

export interface BuildRoiOptions {
  /** Source → image coordinates (identity for uncropped videos). */
  toImage: (x: number, y: number) => Xy;
  colorFor: (roi: ROI, ref: RoiRef) => RGB;
  selected?: RoiRef | null;
}

/** Turn ROIs (with their refs) into image-space geometry, in drawing order. */
export function buildRenderedRois(
  rois: readonly { roi: ROI; ref: RoiRef }[],
  opts: BuildRoiOptions,
): RenderedRoi[] {
  return rois.map(({ roi, ref }) => {
    const isPredicted = roi instanceof PredictedROI;
    return {
      ref,
      parts: geometryParts(roi.geometry, opts.toImage),
      color: opts.colorFor(roi, ref),
      isPredicted,
      isStatic: ref.scope === "static",
      score: isPredicted ? (roi as PredictedROI).score : undefined,
      label: roi.name || roi.category || roi.track?.name || null,
      isSelected: !!opts.selected && opts.selected.scope === ref.scope && opts.selected.index === ref.index,
    };
  });
}

/**
 * The ROI under `(x, y)` (image coords), topmost first: the selected ROI wins
 * and can be grabbed anywhere inside; the others by their outline or point.
 */
export function hitTestRoi(rois: readonly RenderedRoi[], x: number, y: number, tol: number): RoiRef | null {
  const sel = rois.find((r) => r.isSelected);
  if (sel && hitGeometry(sel.parts, x, y, tol, true)) return sel.ref;
  for (let i = rois.length - 1; i >= 0; i--) {
    if (hitGeometry(rois[i].parts, x, y, tol, false)) return rois[i].ref;
  }
  return null;
}

/** Static ROIs without a track: amber, so a whole-video region reads apart from per-frame ones. */
export const STATIC_ROI_COLOR: RGB = [251, 146, 60];

export interface RoiRenderOptions {
  /** Canvas scale (image px → screen px), to keep strokes constant on screen. */
  zoom: number;
  opacity: number;
  showLabels: boolean;
  /** While a selected ROI is being moved: its offset in image px. */
  moveOffset?: Xy | null;
}

const css = ([r, g, b]: RGB, a = 1) => `rgba(${r}, ${g}, ${b}, ${a})`;

/** Paint ROIs. Assumes the image transform is already applied to `ctx`. */
export function renderRois(ctx: CanvasRenderingContext2D, rois: readonly RenderedRoi[], opts: RoiRenderOptions): void {
  if (rois.length === 0) return;
  const px = 1 / Math.max(opts.zoom, 1e-6);
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, opts.opacity));
  for (const roi of rois) {
    const [ox, oy] = roi.isSelected && opts.moveOffset ? opts.moveOffset : [0, 0];
    ctx.save();
    ctx.translate(ox, oy);
    ctx.setLineDash(roi.isPredicted ? [6 * px, 4 * px] : []);
    ctx.lineWidth = (roi.isSelected ? 3 : 2) * px;
    ctx.strokeStyle = css(roi.color);
    for (const rings of roi.parts.polygons) {
      ctx.beginPath();
      for (const ring of rings) {
        if (ring.length === 0) continue;
        ctx.moveTo(ring[0][0], ring[0][1]);
        for (const [x, y] of ring.slice(1)) ctx.lineTo(x, y);
        ctx.closePath();
      }
      ctx.fillStyle = css(roi.color, roi.isSelected ? 0.2 : 0.08);
      ctx.fill("evenodd");
      ctx.stroke();
    }
    for (const line of roi.parts.lines) {
      if (line.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(line[0][0], line[0][1]);
      for (const [x, y] of line.slice(1)) ctx.lineTo(x, y);
      ctx.stroke();
    }
    // Points: a ring with a dot, so a point ROI reads apart from a pose node.
    ctx.setLineDash([]);
    for (const [x, y] of roi.parts.points) {
      const r = (roi.isSelected ? 7 : 6) * px;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = css(roi.color, roi.isSelected ? 0.35 : 0.15);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 1.75 * px, 0, Math.PI * 2);
      ctx.fillStyle = css(roi.color);
      ctx.fill();
    }
    const caption = opts.showLabels ? roiCaption(roi) : null;
    const anchor = caption ? geometryAnchor(roi.parts) : null;
    if (caption && anchor) {
      const fontPx = 11 * px;
      ctx.font = `${fontPx}px sans-serif`;
      const w = ctx.measureText(caption).width;
      const isPoint = roi.parts.polygons.length === 0 && roi.parts.lines.length === 0;
      const x = anchor[0] + (isPoint ? 8 * px : 0);
      const y = anchor[1] - (isPoint ? 4 * px : 2 * px);
      ctx.fillStyle = css(roi.color, 0.85);
      ctx.fillRect(x, y - fontPx - 2 * px, w + 6 * px, fontPx + 3 * px);
      ctx.fillStyle = captionTextColor(roi.color);
      ctx.textBaseline = "bottom";
      ctx.fillText(caption, x + 3 * px, y);
    }
    ctx.restore();
  }
  ctx.restore();
}

/** Caption drawn above an ROI: label and/or score. */
export function roiCaption(roi: RenderedRoi): string | null {
  const score = roi.score !== undefined && Number.isFinite(roi.score) ? roi.score.toFixed(2) : null;
  if (roi.label && score) return `${roi.label} ${score}`;
  return roi.label ?? score;
}

/**
 * The polygon being drawn with the ROI tool: placed vertices, the rubber-band
 * edge to the cursor, and a ring on the first vertex once a click there would
 * close it.
 */
export function renderRoiDraft(
  ctx: CanvasRenderingContext2D,
  vertices: readonly Xy[],
  cursor: Xy | null,
  canClose: boolean,
  zoom: number,
): void {
  if (vertices.length === 0) return;
  const px = 1 / Math.max(zoom, 1e-6);
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(vertices[0][0], vertices[0][1]);
  for (const [x, y] of vertices.slice(1)) ctx.lineTo(x, y);
  if (cursor) ctx.lineTo(cursor[0], cursor[1]);
  ctx.lineWidth = 2 * px;
  ctx.setLineDash([5 * px, 3 * px]);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.95)";
  ctx.stroke();
  ctx.setLineDash([]);
  for (const [i, [x, y]] of vertices.entries()) {
    ctx.beginPath();
    ctx.arc(x, y, (i === 0 && canClose ? 6 : 3.5) * px, 0, Math.PI * 2);
    ctx.fillStyle = i === 0 && canClose ? "rgba(255, 255, 255, 0.35)" : "white";
    ctx.fill();
    ctx.lineWidth = 1.5 * px;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.6)";
    ctx.stroke();
  }
  ctx.restore();
}
