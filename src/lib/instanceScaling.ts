/**
 * Scaling a whole instance by dragging a corner of its selection box, as in
 * legacy SLEAP (widgets/video.py `VisibleBoundingBox`). Pure geometry, in
 * image (scene) coordinates.
 */
import type { Rect } from "@/lib/bboxEditing";

export type ScaleCorner = "nw" | "ne" | "sw" | "se";

const CORNERS: ScaleCorner[] = ["nw", "ne", "sw", "se"];

/** Screen pixels between the instance's nodes and its selection box. */
export const SELECTION_BOX_PAD_PX = 10;

/** Half the side of a corner handle, in screen pixels. */
export const SCALE_HANDLE_HALF_PX = 4;

/**
 * The selection box around an instance's nodes: their bounds plus `pad` on
 * every side. Null when no node is drawn.
 */
export function selectionBoxRect(
  nodes: readonly { x: number; y: number; visible: boolean }[],
  pad: number,
  showNonVisibleNodes: boolean,
): Rect | null {
  const shown = nodes.filter((n) => (n.visible || showNonVisibleNodes) && Number.isFinite(n.x) && Number.isFinite(n.y));
  if (shown.length === 0) return null;
  const xs = shown.map((n) => n.x);
  const ys = shown.map((n) => n.y);
  return {
    x1: Math.min(...xs) - pad,
    y1: Math.min(...ys) - pad,
    x2: Math.max(...xs) + pad,
    y2: Math.max(...ys) + pad,
  };
}

/** Where a corner is on `r`. */
export function cornerPoint(r: Rect, c: ScaleCorner): [number, number] {
  return [c.includes("w") ? r.x1 : r.x2, c.includes("n") ? r.y1 : r.y2];
}

/** The corner of `r` the point (x, y) is on, within `tol`, or null. */
export function hitTestScaleCorner(r: Rect, x: number, y: number, tol: number): ScaleCorner | null {
  for (const c of CORNERS) {
    const [cx, cy] = cornerPoint(r, c);
    if (Math.abs(x - cx) <= tol && Math.abs(y - cy) <= tol) return c;
  }
  return null;
}

/**
 * The upper bound to keep a coordinate under: the frame's size along that
 * axis, or none when the size isn't known. With no decoded frame (the video
 * file is missing) the canvas reports a 0x0 frame, and clamping to that
 * squashed every point into the top-left corner.
 */
function frameMax(size: number): number {
  return size > 0 ? size : Infinity;
}

/**
 * The box after dragging corner `c` of `orig` to (x, y). The opposite corner
 * stays put; the dragged one stays inside the frame (0…frameW, 0…frameH) and
 * at least `minSize` from the opposite corner, so the box never flips. A
 * frame size of 0 (unknown) leaves that axis unbounded above.
 */
export function dragScaleCorner(
  orig: Rect,
  c: ScaleCorner,
  x: number,
  y: number,
  frameW: number,
  frameH: number,
  minSize: number,
): Rect {
  const r = { ...orig };
  if (c.includes("w")) r.x1 = Math.min(Math.max(x, 0), orig.x2 - minSize);
  else r.x2 = Math.max(Math.min(x, frameMax(frameW)), orig.x1 + minSize);
  if (c.includes("n")) r.y1 = Math.min(Math.max(y, 0), orig.y2 - minSize);
  else r.y2 = Math.max(Math.min(y, frameMax(frameH)), orig.y1 + minSize);
  return r;
}

/**
 * Where a point of the instance goes when its box changes from `from` to
 * `to` by dragging corner `c`: scaled about the opposite corner, then kept in
 * the frame (a non-visible node may sit outside the box). A frame size of 0
 * (unknown) leaves that axis unbounded above.
 */
export function scalePoint(
  p: [number, number],
  from: Rect,
  to: Rect,
  c: ScaleCorner,
  frameW: number,
  frameH: number,
): [number, number] {
  const ox = c.includes("w") ? from.x2 : from.x1;
  const oy = c.includes("n") ? from.y2 : from.y1;
  const sx = from.x2 > from.x1 ? (to.x2 - to.x1) / (from.x2 - from.x1) : 1;
  const sy = from.y2 > from.y1 ? (to.y2 - to.y1) / (from.y2 - from.y1) : 1;
  const x = ox + (p[0] - ox) * sx;
  const y = oy + (p[1] - oy) * sy;
  return [Math.min(Math.max(x, 0), frameMax(frameW)), Math.min(Math.max(y, 0), frameMax(frameH))];
}

/** CSS cursor for a corner. */
export function scaleCornerCursor(c: ScaleCorner): string {
  return c === "nw" || c === "se" ? "nwse-resize" : "nesw-resize";
}
