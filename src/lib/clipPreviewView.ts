/**
 * Pure helpers for the Export Clips preview: the zoom/pan view of the frame,
 * frame-to-frame navigation, and which frames to encode to show one frame as
 * the clip will play it. No DOM, so all of it is unit-tested.
 */

/** Zoom relative to "fit" (1 = the whole frame fits the preview), and pan in CSS px. */
export interface PreviewView {
  zoom: number;
  panX: number;
  panY: number;
}

export const FIT_VIEW: PreviewView = { zoom: 1, panX: 0, panY: 0 };
export const PREVIEW_ZOOM_MIN = 1;
export const PREVIEW_ZOOM_MAX = 32;

/** Scale that fits an `imgW`×`imgH` image inside a `boxW`×`boxH` box (may exceed 1). */
export function fitScale(boxW: number, boxH: number, imgW: number, imgH: number): number {
  if (boxW <= 0 || boxH <= 0 || imgW <= 0 || imgH <= 0) return 1;
  return Math.min(boxW / imgW, boxH / imgH);
}

/**
 * Where the image sits in the box for a view: its top-left corner and its
 * on-screen scale (image px → CSS px). At zoom 1 the image is centred.
 */
export function viewPlacement(
  view: PreviewView,
  boxW: number,
  boxH: number,
  imgW: number,
  imgH: number
): { x: number; y: number; scale: number } {
  const scale = fitScale(boxW, boxH, imgW, imgH) * view.zoom;
  return {
    x: (boxW - imgW * scale) / 2 + view.panX,
    y: (boxH - imgH * scale) / 2 + view.panY,
    scale,
  };
}

/**
 * Keep a zoomed image covering the box where it can: never pan an edge of the
 * image past the box's middle, and centre it at fit.
 */
export function clampPan(
  view: PreviewView,
  boxW: number,
  boxH: number,
  imgW: number,
  imgH: number
): PreviewView {
  if (view.zoom <= PREVIEW_ZOOM_MIN) return FIT_VIEW;
  const scale = fitScale(boxW, boxH, imgW, imgH) * view.zoom;
  const maxX = Math.max(0, (imgW * scale) / 2);
  const maxY = Math.max(0, (imgH * scale) / 2);
  return {
    zoom: view.zoom,
    panX: Math.max(-maxX, Math.min(maxX, view.panX)),
    panY: Math.max(-maxY, Math.min(maxY, view.panY)),
  };
}

/**
 * Zoom by `factor` keeping the image point under (`px`, `py`) — CSS px in the
 * box — where it is. Zoom stays in [{@link PREVIEW_ZOOM_MIN}, {@link PREVIEW_ZOOM_MAX}].
 */
export function zoomAbout(
  view: PreviewView,
  factor: number,
  px: number,
  py: number,
  boxW: number,
  boxH: number,
  imgW: number,
  imgH: number
): PreviewView {
  const zoom = Math.max(PREVIEW_ZOOM_MIN, Math.min(PREVIEW_ZOOM_MAX, view.zoom * factor));
  if (zoom === view.zoom) return view;
  const before = viewPlacement(view, boxW, boxH, imgW, imgH);
  // Image point under the cursor, then where it lands after the zoom.
  const ix = (px - before.x) / before.scale;
  const iy = (py - before.y) / before.scale;
  const centred = viewPlacement({ zoom, panX: 0, panY: 0 }, boxW, boxH, imgW, imgH);
  const next = {
    zoom,
    panX: px - ix * centred.scale - centred.x,
    panY: py - iy * centred.scale - centred.y,
  };
  return clampPan(next, boxW, boxH, imgW, imgH);
}

/**
 * The nearest frame in `sorted` strictly before (`dir` -1) or after (+1)
 * `frame`, or null if there is none.
 */
export function adjacentFrame(
  sorted: readonly number[],
  frame: number,
  dir: -1 | 1
): number | null {
  let lo = 0;
  let hi = sorted.length;
  // First index whose value is > frame (dir 1) or >= frame (dir -1).
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (dir === 1 ? sorted[mid] <= frame : sorted[mid] < frame) lo = mid + 1;
    else hi = mid;
  }
  if (dir === 1) return lo < sorted.length ? sorted[lo] : null;
  return lo > 0 ? sorted[lo - 1] : null;
}

/** Frames encoded before the shown one at most, for the encoded preview. */
export const ENCODED_PREVIEW_LEAD = 12;

/**
 * Which source frames to encode to show `target` as the clip plays it: the
 * frames leading up to it in the clip, from the key frame that starts its
 * group (as mediabunny places key frames: every `keyFrameInterval` seconds of
 * clip time), at most `maxLead` before it. The last one is `target`: it comes
 * out as a predicted frame after real motion, like in the clip, rather than a
 * key frame, which would look better than the clip does.
 *
 * `frames` is the clip's frame list when it skips frames (null = every frame
 * in `range`). Returns [] when `target` isn't in the clip.
 */
export function encodedPreviewRun(
  frames: readonly number[] | null,
  range: { start: number; end: number },
  target: number,
  fps: number,
  keyFrameInterval: number,
  maxLead: number = ENCODED_PREVIEW_LEAD
): number[] {
  if (target < range.start || target > range.end) return [];
  const pos = frames ? frames.indexOf(target) : target - range.start;
  if (pos < 0) return [];
  let gopStart = pos;
  if (keyFrameInterval > 0 && fps > 0) {
    const group = Math.floor(pos / fps / keyFrameInterval + 1e-9);
    gopStart = Math.ceil(group * keyFrameInterval * fps - 1e-9);
  }
  const from = Math.max(gopStart, pos - Math.max(0, maxLead), 0);
  const out: number[] = [];
  for (let i = from; i <= pos; i++) out.push(frames ? frames[i] : range.start + i);
  return out;
}
