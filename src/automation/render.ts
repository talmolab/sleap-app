/**
 * Off-screen picture of one flagged instance (or one prediction) for the AI app:
 * the video frame cropped around the instance, enlarged, with every pose
 * drawn and node names on. The instance under review is drawn at full
 * strength and the others dimmed. The user's view doesn't move.
 *
 * Each render gets a `render_id` that remembers its transform, so a later
 * `propose_fix` / `propose_correction` can take positions in the picture's
 * own pixels.
 */
import { useAppStore } from "@/stores/appStore";
import { buildExportRenderedInstances } from "@/lib/videoExport";
import { FOCUS_DIM_OPACITY, renderInstances } from "@/canvas/SkeletonRenderer";
import { frameToCanvas } from "@/lib/frameCanvas";
import { cropOrigin, toImageCoords } from "@/lib/cropTransform";
import { withOpenVideo } from "@/lib/resolveVideos";
import { poseOf, type PoseSnapshot } from "@/stores/proposalStore";
import { AutomationError } from "./errors";
import { findQcFlag, flagTarget, requireLabels } from "./qcFlags";
import { findPrediction, type PredictionTarget } from "./predictions";
import type { Instance, Labels, LabeledFrame } from "@/types";
import { getPaletteColor } from "@/lib/colorPalettes";
import {
  frameToRender,
  gridStep,
  instanceBBox,
  labelDirections,
  MAX_EXACT_UPSCALE,
  pairDistances,
  planCrop,
  renderToFrame,
  type BBox,
  type CropPlan,
  type RenderTransform,
} from "./coords";
import { findInstance, isPredicted } from "./instances";
import type { BoxCorners, EditOp, NodePositions } from "./edits";
import { findBox } from "./boxes";
import { categoryColor, ignoreCategory } from "@/lib/boxCategories";

/** Long-edge budget: the AI app's vision downsizes anything larger. */
export const DEFAULT_MAX_EDGE = 1092;
/** How many render transforms to remember (oldest dropped first). */
const MAX_RENDERS = 50;

export interface RenderRecord {
  renderId: string;
  /** The project it was rendered from; a render from another project is refused. */
  labels?: object | null;
  /** The flagged instance's pose when rendered (what the AI app looked at). */
  pose?: PoseSnapshot;
  /** The flag id, or prediction id, it was rendered for. */
  flagId: string;
  videoIdx: number;
  frameIdx: number;
  /** The flag's user-instance index, or the prediction's index among the frame's predictions. */
  instIdx: number | null;
  transform: RenderTransform;
  width: number;
  height: number;
}

const renders = new Map<string, RenderRecord>();
let renderSeq = 0;

/** Remember a render's transform under a new id. */
export function rememberRender(r: Omit<RenderRecord, "renderId">): RenderRecord {
  const rec = { ...r, renderId: `r${++renderSeq}` };
  renders.set(rec.renderId, rec);
  while (renders.size > MAX_RENDERS) renders.delete(renders.keys().next().value!);
  return rec;
}

export function getRender(renderId: string): RenderRecord {
  const r = renders.get(renderId);
  if (!r || (r.labels && r.labels !== useAppStore.getState().labels)) {
    throw new AutomationError(
      "UNKNOWN_RENDER",
      `Unknown render_id "${renderId}" (only the last ${MAX_RENDERS} are kept). Render the picture again (render_frame, render_flag or render_prediction).`,
    );
  }
  return r;
}

/**
 * A render whose pixels positions for (video, frame) are given in: any picture
 * of that frame (render_frame, render_flag or render_prediction), since only
 * its transform is used. Another frame's picture would put nodes in the wrong place.
 */
export function renderOfFrame(renderId: string, videoIdx: number, frameIdx: number, what: string): RenderRecord {
  const r = getRender(renderId);
  if (r.videoIdx !== videoIdx || r.frameIdx !== frameIdx) {
    throw new AutomationError(
      "BAD_INPUT",
      `${what}: render_id "${renderId}" is a picture of video ${r.videoIdx} frame ${r.frameIdx}, not video ${videoIdx} frame ${frameIdx}. Render this frame and use its render_id.`,
    );
  }
  return r;
}

/** A position in `r`'s pixels → frame (stored) coordinates, at full precision; one outside the picture is refused. */
export function pictureToFrame(r: RenderRecord, name: string, x: number, y: number, what: string): [number, number] {
  if (!(x >= 0 && y >= 0 && x <= r.width && y <= r.height)) {
    throw new AutomationError(
      "BAD_INPUT",
      `${what}: "${name}" at [${x}, ${y}] is outside the picture (${r.width}×${r.height}). With render_id, positions are pixels in that picture.`,
    );
  }
  return renderToFrame(r.transform, x, y);
}

/** Node positions given in `r`'s pixels, in frame pixels (null and malformed entries left for the edit's own checks). */
function positionsFromPicture(r: RenderRecord, nodes: NodePositions, what: string): NodePositions {
  const out: NodePositions = {};
  for (const [name, v] of Object.entries(nodes)) {
    out[name] = Array.isArray(v) && v.length === 2 && typeof v[0] === "number" && typeof v[1] === "number"
      ? pictureToFrame(r, name, v[0], v[1], what)
      : v;
  }
  return out;
}

/** A box [x1, y1, x2, y2] given in `r`'s pixels, in frame pixels (a malformed one is left for the edit's own checks). */
function cornersFromPicture(r: RenderRecord, box: BoxCorners, what: string): BoxCorners {
  if (!(Array.isArray(box) && box.length === 4 && box.every((v) => typeof v === "number" && Number.isFinite(v)))) return box;
  const [x1, y1] = pictureToFrame(r, "box corner", box[0], box[1], what);
  const [x2, y2] = pictureToFrame(r, "box corner", box[2], box[3], what);
  return [x1, y1, x2, y2];
}

/**
 * An add_instance / set_nodes / add_box / set_box edit whose `render_id` says its positions are in
 * that picture's pixels, with them turned into frame pixels (and render_id
 * dropped). Other edits, and ones without render_id, come back unchanged.
 */
export function editInFramePixels(labels: Labels, op: EditOp & { render_id?: string }, what: string): EditOp {
  const { render_id: renderId, ...rest } = op;
  if (renderId === undefined) return rest as EditOp;
  if (rest.op === "add_instance") {
    const r = renderOfFrame(renderId, rest.video, rest.frame, what);
    return { ...rest, nodes: positionsFromPicture(r, rest.nodes, what) };
  }
  if (rest.op === "set_nodes") {
    const t = findInstance(labels, rest.instance);
    const r = renderOfFrame(renderId, t.videoIdx, t.frameIdx, what);
    return { ...rest, nodes: positionsFromPicture(r, rest.nodes, what) };
  }
  if (rest.op === "add_box") {
    const r = renderOfFrame(renderId, rest.video, rest.frame, what);
    return { ...rest, box: cornersFromPicture(r, rest.box, what) };
  }
  if (rest.op === "set_box" && rest.corners !== undefined) {
    const t = findBox(labels, rest.box);
    const r = renderOfFrame(renderId, t.videoIdx, t.frameIdx, what);
    return { ...rest, corners: cornersFromPicture(r, rest.corners, what) };
  }
  throw new AutomationError("BAD_INPUT", `${what}: render_id only goes with set_nodes, add_instance, add_box and set_box (with corners).`);
}

/** Forget every render (tests; project change). */
export function clearRenders(): void {
  renders.clear();
}

// A render's transform belongs to one project's video: forget them all when
// another project loads.
useAppStore.subscribe((s, prev) => {
  if (s.labels !== prev.labels) clearRenders();
});

export interface RenderedNodeInfo {
  name: string;
  /** Position in the picture's pixels; null when the node isn't placed. */
  x: number | null;
  y: number | null;
  visible: boolean;
}

export interface FlagRender extends RenderRecord {
  png: Uint8Array;
  /** The flagged instance's nodes, in render pixels. */
  nodes: RenderedNodeInfo[];
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * Brightness remapping for render_frame's `enhance`: a mouse is close to
 * black, so its paws, ears and tail base vanish into one blob unless the dark
 * tones are spread out.
 *  - local: equalize brightness region by region with a cap on how far any
 *    level is stretched (CLAHE), so detail shows inside the animal and on
 *    the floor at once without the noise a plain equalize brings out;
 *  - equalize: histogram-equalize brightness over the shown region;
 *  - shadows: lift dark tones with a gamma curve.
 */
export type Enhance = "local" | "equalize" | "shadows";
export const ENHANCE_MODES: readonly Enhance[] = ["local", "shadows", "equalize"];
/** Gamma for "shadows": below 1 brightens dark tones most. */
export const SHADOWS_GAMMA = 0.45;

/** 256-bin histogram of luminance (Rec. 601 weights) over RGBA pixels. */
export function luminanceHistogram(rgba: ArrayLike<number>): Uint32Array {
  const hist = new Uint32Array(256);
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    hist[(77 * rgba[i] + 150 * rgba[i + 1] + 29 * rgba[i + 2]) >> 8]++;
  }
  return hist;
}

/**
 * Lookup table that equalizes `hist`: each level maps to its share of the
 * pixels at or below it, stretched over 0–255, so the darkest level present is
 * black and the brightest white. A flat (one-level) histogram maps to itself.
 */
export function equalizeLut(hist: ArrayLike<number>): Uint8Array {
  const lut = new Uint8Array(256);
  let total = 0;
  for (let v = 0; v < 256; v++) total += hist[v];
  let cdfMin = 0;
  for (let v = 0; v < 256; v++) {
    if (hist[v] > 0) {
      cdfMin = hist[v];
      break;
    }
  }
  if (total === 0 || total === cdfMin) {
    for (let v = 0; v < 256; v++) lut[v] = v;
    return lut;
  }
  let cdf = 0;
  for (let v = 0; v < 256; v++) {
    cdf += hist[v];
    lut[v] = Math.round((Math.max(0, cdf - cdfMin) / (total - cdfMin)) * 255);
  }
  return lut;
}

/** Lookup table for a gamma curve: out = 255 · (in / 255)^gamma. */
export function gammaLut(gamma: number): Uint8Array {
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.round(255 * Math.pow(v / 255, gamma));
  return lut;
}

/** Regions along the longer edge for "local"; the shorter edge gets proportionally fewer. */
export const LOCAL_TILES = 4;
/** "local" caps each brightness level's share of a region at this many times an even share. */
export const LOCAL_CLIP = 4;

/**
 * Equalizing table for one region with its histogram clipped: counts over
 * `clip` × an even share are cut off and spread over all levels, which limits
 * the slope of the mapping (so flat, noisy areas aren't stretched into speckle).
 */
export function clippedEqualizeLut(hist: ArrayLike<number>, clip: number): Uint8Array {
  let total = 0;
  for (let v = 0; v < 256; v++) total += hist[v];
  const lut = new Uint8Array(256);
  if (total === 0) {
    for (let v = 0; v < 256; v++) lut[v] = v;
    return lut;
  }
  const limit = Math.max(1, (clip * total) / 256);
  let excess = 0;
  for (let v = 0; v < 256; v++) excess += Math.max(0, hist[v] - limit);
  const share = excess / 256;
  let cdf = 0;
  for (let v = 0; v < 256; v++) {
    cdf += Math.min(hist[v], limit) + share;
    lut[v] = Math.min(255, Math.round((cdf / total) * 255));
  }
  return lut;
}

/**
 * Contrast-limited local equalization (CLAHE) of RGBA pixels in place: a
 * clipped equalizing table per region, blended between neighbouring regions
 * so no seams show. Tables come from luminance and are applied to each channel.
 */
export function localEqualize(rgba: Uint8ClampedArray, width: number, height: number, tiles = LOCAL_TILES, clip = LOCAL_CLIP): void {
  const longer = Math.max(width, height);
  const tx = Math.max(1, Math.min(width, Math.round((tiles * width) / longer)));
  const ty = Math.max(1, Math.min(height, Math.round((tiles * height) / longer)));
  const tw = width / tx;
  const th = height / ty;
  const hists = Array.from({ length: tx * ty }, () => new Uint32Array(256));
  for (let y = 0; y < height; y++) {
    const row = Math.min(ty - 1, Math.floor(y / th)) * tx;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      hists[row + Math.min(tx - 1, Math.floor(x / tw))][(77 * rgba[i] + 150 * rgba[i + 1] + 29 * rgba[i + 2]) >> 8]++;
    }
  }
  const luts = hists.map((h) => clippedEqualizeLut(h, clip));
  for (let y = 0; y < height; y++) {
    // Position among region centres: 0 at the first centre, ty - 1 at the last.
    const fy = Math.min(Math.max((y + 0.5) / th - 0.5, 0), ty - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(ty - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < width; x++) {
      const fx = Math.min(Math.max((x + 0.5) / tw - 0.5, 0), tx - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(tx - 1, x0 + 1);
      const wx = fx - x0;
      const a = luts[y0 * tx + x0];
      const b = luts[y0 * tx + x1];
      const c = luts[y1 * tx + x0];
      const d = luts[y1 * tx + x1];
      const i = (y * width + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const v = rgba[i + ch];
        rgba[i + ch] = (a[v] * (1 - wx) + b[v] * wx) * (1 - wy) + (c[v] * (1 - wx) + d[v] * wx) * wy;
      }
    }
  }
}

/** render_frame's `levels`: a brightness window [lo, hi], integers 0–255, lo < hi. */
export type Levels = [number, number];

/**
 * Lookup table for render_frame's `levels` window: `lo` and below → black,
 * `hi` and above → white, linear in between. The caller picks the tones that
 * matter (e.g. [0, 70] for a black animal), so nothing is guessed from the
 * histogram and no region-by-region halo appears.
 */
export function levelsLut(lo: number, hi: number): Uint8Array {
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = v <= lo ? 0 : v >= hi ? 255 : Math.round(((v - lo) / (hi - lo)) * 255);
  return lut;
}

/**
 * A `levels` window picked from the picture's own tones, so it works whatever
 * the recording's exposure: "auto" spreads all of them; "dark" spreads the
 * darker group and lets the rest go white (a dark animal on a lighter floor);
 * "bright" spreads the brighter group and lets the rest go black.
 */
export type AutoLevels = "auto" | "dark" | "bright";
export const AUTO_LEVELS: readonly AutoLevels[] = ["auto", "dark", "bright"];
/** render_frame's `levels` as given: numbers, or a window to pick. */
export type LevelsArg = Levels | AutoLevels;
/** Share of the pixels ignored at each end when picking a window, so a few specks don't set it. */
export const AUTO_TAIL = 0.005;

/**
 * The window for an {@link AutoLevels} mode from a luminance histogram.
 * "auto" runs from the darkest to the brightest tone present (bar
 * {@link AUTO_TAIL} at each end). "dark" and "bright" cut that range in two
 * where the tones separate best (Otsu's threshold) and keep one side. A
 * picture of one tone has nothing to spread: [0, 255], which changes nothing.
 */
export function autoLevels(hist: ArrayLike<number>, mode: AutoLevels): Levels {
  let total = 0;
  for (let v = 0; v < 256; v++) total += hist[v];
  const tail = total * AUTO_TAIL;
  let lo = 0;
  for (let below = 0; lo < 255; lo++) {
    below += hist[lo];
    if (below > tail) break;
  }
  let hi = 255;
  for (let above = 0; hi > 0; hi--) {
    above += hist[hi];
    if (above > tail) break;
  }
  if (total === 0 || hi <= lo) return [0, 255];
  if (mode === "auto") return [lo, hi];

  let count = 0;
  let sum = 0;
  for (let v = lo; v <= hi; v++) {
    count += hist[v];
    sum += v * hist[v];
  }
  // Across an empty stretch between two groups every cut scores the same: the
  // dark window ends at the top of the darker group, the bright one starts
  // at the bottom of the brighter group, so neither wastes range on the gap.
  let darkTop = lo;
  let brightBottom = lo;
  let best = -1;
  let darkCount = 0;
  let darkSum = 0;
  for (let t = lo; t < hi; t++) {
    darkCount += hist[t];
    darkSum += t * hist[t];
    const brightCount = count - darkCount;
    if (darkCount === 0 || brightCount === 0) continue;
    const gap = darkSum / darkCount - (sum - darkSum) / brightCount;
    const between = darkCount * brightCount * gap * gap;
    if (between > best) {
      best = between;
      darkTop = t;
    }
    if (between >= best) brightBottom = t;
  }
  return mode === "dark" ? [lo, Math.max(darkTop, lo + 1)] : [brightBottom, hi];
}

/**
 * Apply `lut` to RGBA pixels in place. One table for all three channels: grey
 * video (the usual case) stays grey, and colour keeps roughly its hue.
 */
export function applyLut(rgba: Uint8ClampedArray, lut: ArrayLike<number>): void {
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    rgba[i] = lut[rgba[i]];
    rgba[i + 1] = lut[rgba[i + 1]];
    rgba[i + 2] = lut[rgba[i + 2]];
  }
}

/** Remap RGBA pixels in place for an `enhance` mode. */
export function enhancePixels(rgba: Uint8ClampedArray, enhance: Enhance, width = 0, height = 0): void {
  if (enhance === "local") {
    // Without a size (a bare pixel run) there are no regions: one clipped table.
    if (width > 0 && height > 0) return localEqualize(rgba, width, height);
    return localEqualize(rgba, rgba.length / 4, 1, 1);
  }
  applyLut(rgba, enhance === "equalize" ? equalizeLut(luminanceHistogram(rgba)) : gammaLut(SHADOWS_GAMMA));
}

/** How render_frame draws poses: the usual skeleton, or reticles to check placement against. */
export type RenderStyle = "pose" | "precise";

/** A candidate node position render_frame draws without saving (source coordinates). */
export interface CandidatePoint {
  name: string;
  nodeIdx: number;
  nodeCount: number;
  x: number;
  y: number;
}

/**
 * render_frame's `points`, checked: one set per candidate animal. `multi` when
 * they came as an array (one colour per candidate, distances per candidate)
 * rather than as one object (coloured by node).
 */
export interface Candidates {
  sets: CandidatePoint[][];
  multi: boolean;
}

/**
 * Reticle geometry, in picture pixels (the same at any zoom). Ticks run from
 * RETICLE_GAP to RETICLE_TICK out from the point, with butt caps so even the
 * halo stops RETICLE_GAP out: the pixels around the point stay untouched,
 * since the question is often whether it sits 1-3 px off an edge.
 */
const RETICLE_GAP = 4;
const RETICLE_TICK = 10;
/** How far out a name's anchor sits along its direction: clear of the ticks. */
const LABEL_OFFSET = RETICLE_TICK + 5;
const LABEL_FONT = "600 12px system-ui, sans-serif";

const rgbCss = ([r, g, b]: readonly number[], a = 1) => `rgba(${r}, ${g}, ${b}, ${a})`;

/**
 * Text that reads on light and dark backgrounds alike: a dark outline under a
 * light (or coloured) fill.
 */
function outlinedText(ctx: OffscreenCanvasRenderingContext2D, text: string, x: number, y: number, fill: string): void {
  ctx.lineJoin = "round";
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.85)";
  ctx.strokeText(text, x, y);
  ctx.fillStyle = fill;
  ctx.fillText(text, x, y);
}

/**
 * A reticle at picture pixel (x, y): four short ticks pointing at it with a
 * clear gap in the middle, each a coloured line over a dark halo so it shows
 * on light and dark fur alike. The name, if any, goes LABEL_OFFSET out along
 * `dir` (from {@link labelDirections}), aligned so the text extends away from
 * the point. Dashed = marked not visible.
 */
function drawMarker(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  rgb: readonly number[],
  label: { name: string; dir: readonly [number, number] } | null,
  opts: { alpha?: number; dashed?: boolean } = {},
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  ctx.save();
  ctx.globalAlpha = opts.alpha ?? 1;
  ctx.lineCap = "butt";
  ctx.beginPath();
  for (const [ux, uy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    ctx.moveTo(x + ux * RETICLE_GAP, y + uy * RETICLE_GAP);
    ctx.lineTo(x + ux * RETICLE_TICK, y + uy * RETICLE_TICK);
  }
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.7)";
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = rgbCss(rgb);
  if (opts.dashed) ctx.setLineDash([2, 2]);
  ctx.stroke();
  ctx.setLineDash([]);
  if (label) {
    const [dx, dy] = label.dir;
    ctx.font = LABEL_FONT;
    // sin 22.5°: within that of an axis the text is centred on it.
    ctx.textAlign = dx > 0.38 ? "left" : dx < -0.38 ? "right" : "center";
    ctx.textBaseline = dy > 0.38 ? "top" : dy < -0.38 ? "bottom" : "middle";
    outlinedText(ctx, label.name, x + dx * LABEL_OFFSET, y + dy * LABEL_OFFSET, rgbCss(rgb));
  }
  ctx.restore();
}

/** Draw reticles for points in picture pixels, names fanned out from their centroid. */
function drawMarkers(
  ctx: OffscreenCanvasRenderingContext2D,
  marks: { x: number; y: number; rgb: readonly number[]; name: string | null; dashed?: boolean }[],
  alpha = 1,
): void {
  const dirs = labelDirections(marks.map((m) => [m.x, m.y] as const));
  marks.forEach((m, i) =>
    drawMarker(ctx, m.x, m.y, m.rgb, m.name ? { name: m.name, dir: dirs[i] } : null, { alpha, dashed: m.dashed }),
  );
}

/**
 * One colour per candidate animal when render_frame's `points` is an array:
 * clearly different from each other, and bright enough (over the dark halo) to
 * read on black fur and white bedding.
 */
export const CANDIDATE_COLORS: readonly (readonly [number, number, number])[] = [
  [0, 229, 255], // cyan
  [255, 214, 0], // yellow
  [80, 255, 80], // green
  [255, 140, 0], // orange
  [180, 130, 255], // violet
  [255, 70, 70], // red
];
/** Edge colour for the single-object `points` form, whose reticles are coloured per node. */
const NEUTRAL_EDGE: readonly number[] = [235, 235, 235];
/** How far a candidate edge stops short of each end: clear of the reticle's ticks. */
export const EDGE_TRIM = RETICLE_TICK + 2;

/**
 * The segment from a to b (picture pixels) with `trim` taken off both ends,
 * as [x1, y1, x2, y2]; null when nothing would be left.
 */
export function trimSegment(ax: number, ay: number, bx: number, by: number, trim = EDGE_TRIM): [number, number, number, number] | null {
  const len = Math.hypot(bx - ax, by - ay);
  if (!(len > 2 * trim)) return null;
  const ux = (bx - ax) / len;
  const uy = (by - ay) / len;
  return [ax + ux * trim, ay + uy * trim, bx - ux * trim, by - uy * trim];
}

/** Thin lines between candidate points (picture pixels), each a coloured line over a slightly wider dark halo. */
function drawCandidateEdges(ctx: OffscreenCanvasRenderingContext2D, segs: { seg: [number, number, number, number]; rgb: readonly number[] }[]): void {
  if (!segs.length) return;
  ctx.save();
  ctx.lineCap = "butt";
  for (const { seg } of segs) {
    ctx.beginPath();
    ctx.moveTo(seg[0], seg[1]);
    ctx.lineTo(seg[2], seg[3]);
    ctx.lineWidth = 3.25;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.45)";
    ctx.stroke();
  }
  for (const { seg, rgb } of segs) {
    ctx.beginPath();
    ctx.moveTo(seg[0], seg[1]);
    ctx.lineTo(seg[2], seg[3]);
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = rgbCss(rgb, 0.8);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Faint grid lines every {@link gridStep} frame pixels, with ticks and numbers
 * along the top and left edges, so a position reads straight off in frame
 * pixels. Each line is a dark hairline under a light dashed one: visible on
 * any background, too thin to hide anatomy.
 */
function drawGrid(ctx: OffscreenCanvasRenderingContext2D, t: RenderTransform, width: number, height: number): void {
  const x0 = t.originX + t.offsetX;
  const y0 = t.originY + t.offsetY;
  const step = gridStep(Math.max(width, height) / t.scale);
  const lines = (start: number, span: number) => {
    const out: { v: number; p: number }[] = [];
    for (let k = Math.ceil(start / step); k * step <= start + span; k++) {
      out.push({ v: k * step, p: Math.round((k * step - start) * t.scale) + 0.5 });
    }
    return out;
  };
  const xs = lines(x0, width / t.scale);
  const ys = lines(y0, height / t.scale);
  ctx.save();
  ctx.lineWidth = 1;
  const stroke = (path: () => void) => {
    ctx.beginPath();
    path();
    ctx.setLineDash([]);
    ctx.strokeStyle = "rgba(0, 0, 0, 0.28)";
    ctx.stroke();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.32)";
    ctx.stroke();
  };
  stroke(() => {
    for (const { p } of xs) {
      ctx.moveTo(p, 0);
      ctx.lineTo(p, height);
    }
    for (const { p } of ys) {
      ctx.moveTo(0, p);
      ctx.lineTo(width, p);
    }
  });
  // Ticks: short solid marks on the edges where the numbers are.
  ctx.setLineDash([]);
  ctx.beginPath();
  for (const { p } of xs) {
    ctx.moveTo(p, 0);
    ctx.lineTo(p, 7);
  }
  for (const { p } of ys) {
    ctx.moveTo(0, p);
    ctx.lineTo(7, p);
  }
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.7)";
  ctx.stroke();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.95)";
  ctx.stroke();
  ctx.font = "600 11px system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  for (const { v, p } of xs) if (p < width - 8) outlinedText(ctx, String(v), p + 3, 2, "#fff");
  // Left numbers skip the top row, where they would sit on the top ones.
  for (const { v, p } of ys) if (p >= 16 && p < height - 8) outlinedText(ctx, String(v), 3, p + 2, "#fff");
  ctx.restore();
}

/** What {@link renderCrop} drew, before it is remembered under a render id. */
interface CropPicture {
  png: Uint8Array;
  transform: RenderTransform;
  width: number;
  height: number;
  /** The brightness window the video was drawn with (a picked one resolved to numbers). */
  levels?: Levels;
}

type DrawnBox = LabeledFrame["bboxes"][number];

/** Image-pixel corners of a (possibly rotated) box. */
function boxCorners(video: LabeledFrame["video"], box: DrawnBox): [number, number][] {
  return box.corners.map(([x, y]) => toImageCoords(video, x, y) as [number, number]);
}

/**
 * Draw `instance`'s frame cropped around it and enlarged, every pose drawn,
 * `instance` at full strength with node names and the others dimmed (or, with
 * no instance, the whole frame with every name). With `box` (a box flag) the
 * crop holds that box and its linked pose, and the frame's user boxes are
 * drawn, the flagged one thick and yellow.
 *
 * render_frame's extras: `exact` shows `bbox` as asked (see planCrop) rather
 * than a padded square; `enhance` or `levels` remaps the video's brightness
 * before anything is drawn on it; `style: "precise"` draws nodes as reticles
 * with no edges; `points` are candidate positions drawn the same way; `grid`
 * adds frame-pixel rulers. `frame` is the frame already read (several crops
 * of one frame read it once).
 */
async function renderCrop(
  lf: Pick<LabeledFrame, "video" | "instances"> & { bboxes?: LabeledFrame["bboxes"] },
  instance: Instance | null,
  where: { videoIdx: number; frameIdx: number },
  maxEdge: number,
  opts: {
    show?: (inst: Instance) => boolean;
    bbox?: BBox | null;
    box?: DrawnBox | null;
    exact?: boolean;
    enhance?: Enhance;
    levels?: LevelsArg;
    grid?: boolean;
    style?: RenderStyle;
    points?: Candidates;
    /** Draw candidate names (default true). */
    pointNames?: boolean;
    /** Skeleton edges (node index pairs) to draw between candidate points; none = no lines. */
    pointEdges?: readonly (readonly [number, number])[];
    /** Draw the frame's boxes (user and predicted) with their number and category. */
    boxes?: boolean;
    frame?: OffscreenCanvas;
  } = {},
): Promise<CropPicture> {
  const labels = requireLabels();
  const video = lf.video;
  const frame = opts.frame ?? (await readFrame(video, where));
  const imagePts = (instance?.points ?? []).map((p) => {
    const [x, y] = toImageCoords(video, p.xy[0], p.xy[1]);
    return { xy: [x, y] as [number, number], visible: p.visible };
  });
  // A requested box is in frame pixels, like every position the tools report.
  let focus: BBox | null = null;
  if (instance) {
    focus = instanceBBox(imagePts);
  } else if (opts.bbox) {
    const [ax, ay] = toImageCoords(video, opts.bbox[0], opts.bbox[1]);
    const [bx, by] = toImageCoords(video, opts.bbox[2], opts.bbox[3]);
    focus = [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
  }
  const box = opts.box ?? null;
  if (box) {
    const linked = box.instance?.points ?? [];
    const pts = [
      ...boxCorners(video, box).map((xy) => ({ xy, visible: true })),
      ...linked.map((p) => ({ xy: toImageCoords(video, p.xy[0], p.xy[1]), visible: p.visible })),
    ];
    focus = instanceBBox(pts);
  }
  const exact = !!opts.exact && !instance && !box && !!focus;
  let crop: CropPlan;
  if (exact) {
    const plan = planCrop({ bbox: focus, frameW: frame.width, frameH: frame.height, maxEdge, pad: 0, exact: true, maxUpscale: MAX_EXACT_UPSCALE });
    if (!plan) {
      throw new AutomationError(
        "BAD_INPUT",
        `crop [${opts.bbox!.join(", ")}] has no area inside the frame (${frame.width}×${frame.height} pixels). Give [x1, y1, x2, y2] in frame pixels, a rectangle that overlaps the frame.`,
      );
    }
    crop = plan;
  } else {
    crop = planCrop({
      bbox: focus,
      frameW: frame.width,
      frameH: frame.height,
      maxEdge,
      pad: 0.5,
    });
  }
  const offset = cropOrigin(video) ?? [0, 0];
  const transform: RenderTransform = {
    originX: crop.originX,
    originY: crop.originY,
    scale: crop.scale,
    offsetX: offset[0],
    offsetY: offset[1],
  };
  const width = Math.max(1, Math.round(crop.width * crop.scale));
  const height = Math.max(1, Math.round(crop.height * crop.scale));

  const out = new OffscreenCanvas(width, height);
  const ctx = out.getContext("2d");
  if (!ctx) throw new AutomationError("RENDER_FAILED", "Couldn't create a canvas to draw on.");
  // An exact crop is enlarged by any factor, where unsmoothed pixels come out
  // uneven (some 3 wide, some 4); smoothed, edges stay where they are.
  ctx.imageSmoothingEnabled = crop.scale < 1 || exact;
  if (exact) ctx.imageSmoothingQuality = "high";
  ctx.setTransform(crop.scale, 0, 0, crop.scale, -crop.originX * crop.scale, -crop.originY * crop.scale);
  ctx.drawImage(frame, 0, 0);
  let levels: Levels | undefined;
  if (opts.enhance || opts.levels) {
    // Only the video is on the canvas yet, and every crop lies inside the frame.
    const img = ctx.getImageData(0, 0, width, height);
    if (opts.enhance) {
      enhancePixels(img.data, opts.enhance, width, height);
    } else {
      // A picked window comes from this picture alone, so each crop gets its own.
      levels = typeof opts.levels === "string" ? autoLevels(luminanceHistogram(img.data), opts.levels) : opts.levels!;
      applyLut(img.data, levelsLut(levels[0], levels[1]));
    }
    ctx.putImageData(img, 0, 0);
  }

  const app = useAppStore.getState();
  // Color by node so each node is easy to tell apart, whatever the view uses.
  const shown = opts.show ? lf.instances.filter((i) => i === instance || opts.show!(i)) : lf.instances;
  const nodeColor = (idx: number, count: number) => getPaletteColor(app.palette, idx, count);
  const toPicture = (x: number, y: number) => frameToRender(transform, x, y);
  if (opts.style === "precise") {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Others first and faint, unnamed, so every name in the picture is the focus instance's.
    const order = instance ? [...shown.filter((i) => i !== instance), instance] : shown;
    for (const inst of order) {
      const focused = !instance || inst === instance;
      const names = inst.skeleton.nodeNames;
      const marks = inst.points.flatMap((p, i) => {
        if (!Number.isFinite(p.xy[0]) || !Number.isFinite(p.xy[1])) return [];
        const [x, y] = toPicture(p.xy[0], p.xy[1]);
        return [{ x, y, rgb: nodeColor(i, names.length), name: focused ? (names[i] ?? null) : null, dashed: !p.visible }];
      });
      drawMarkers(ctx, marks, focused ? 1 : FOCUS_DIM_OPACITY);
    }
  } else {
    const rendered = buildExportRenderedInstances(shown, {
      palette: app.palette,
      distinctlyColor: "node",
      colorPredicted: true,
      showNonVisibleNodes: true,
      tracks: labels.tracks ?? [],
      video,
    });
    const focusIdx = instance ? shown.indexOf(instance) : -1;
    const draw = (list: typeof rendered, extra: { showLabels: boolean; poseOpacity: number }) =>
      renderInstances(ctx as unknown as CanvasRenderingContext2D, list, {
        markerSize: Math.max(app.markerSize, 4),
        nodeLabelSize: 13,
        edgeStyle: app.edgeStyle,
        showInstances: true,
        showEdges: true,
        showNonVisibleNodes: true,
        colorPredicted: true,
        zoom: crop.scale,
        ...extra,
      });
    if (focusIdx >= 0) {
      // Others dimmed and unlabeled, so every name in the picture is the focus instance's.
      draw(rendered.filter((_, i) => i !== focusIdx), { showLabels: false, poseOpacity: FOCUS_DIM_OPACITY });
      draw([rendered[focusIdx]], { showLabels: true, poseOpacity: 1 });
    } else {
      draw(rendered, { showLabels: true, poseOpacity: 1 });
    }

    if (box) {
      for (const b of lf.bboxes ?? []) {
        if (b.isPredicted && b !== box) continue;
        const c = boxCorners(video, b);
        if (!c.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))) continue;
        ctx.beginPath();
        c.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath();
        ctx.lineWidth = (b === box ? 3 : 1.5) / crop.scale;
        ctx.strokeStyle = b === box ? "#facc15" : "rgba(255,255,255,0.8)";
        ctx.stroke();
      }
    }
  }

  if (opts.boxes && lf.bboxes?.length) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    drawBoxes(ctx, labels, lf.bboxes, toPicture);
  }

  // Candidates and the grid go on top, in picture pixels: every candidate's
  // edges first, under all the reticles. Several candidates get one colour
  // each; a single one is coloured by node, with neutral edges.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const sets = opts.points?.sets ?? [];
  const multi = !!opts.points?.multi;
  const drawn = sets.map((set, k) =>
    set.map((c) => {
      const [x, y] = toPicture(c.x, c.y);
      return { c, x, y, rgb: multi ? CANDIDATE_COLORS[k % CANDIDATE_COLORS.length] : nodeColor(c.nodeIdx, c.nodeCount) };
    }),
  );
  const segs: { seg: [number, number, number, number]; rgb: readonly number[] }[] = [];
  drawn.forEach((set, k) => {
    const at = new Map(set.map((d) => [d.c.nodeIdx, d]));
    for (const [a, b] of opts.pointEdges ?? []) {
      const pa = at.get(a);
      const pb = at.get(b);
      const seg = pa && pb ? trimSegment(pa.x, pa.y, pb.x, pb.y) : null;
      if (seg) segs.push({ seg, rgb: multi ? CANDIDATE_COLORS[k % CANDIDATE_COLORS.length] : NEUTRAL_EDGE });
    }
  });
  drawCandidateEdges(ctx, segs);
  // Names fan out from each candidate's own centroid.
  for (const set of drawn) {
    drawMarkers(ctx, set.map((d) => ({ x: d.x, y: d.y, rgb: d.rgb, name: opts.pointNames === false ? null : d.c.name })));
  }
  if (opts.grid) drawGrid(ctx, transform, width, height);

  const blob = await out.convertToBlob({ type: "image/png" });
  return { png: new Uint8Array(await blob.arrayBuffer()), transform, width, height, levels };
}

/** Boxes with no category: the canvas's untracked-box blue. */
const NO_CATEGORY_COLOR = "#38bdf8";
/** Ignore regions: slate, as on the canvas. */
const IGNORE_COLOR = "#94a3b8";

/**
 * A frame's boxes in picture pixels, each in its category's color: user boxes
 * solid, predicted ones dashed, each labeled "b<number> <category>" (the
 * number is its place among the frame's boxes, as in its get_frame id) and,
 * when predicted, its score.
 */
function drawBoxes(
  ctx: OffscreenCanvasRenderingContext2D,
  labels: Labels,
  boxes: LabeledFrame["bboxes"],
  toPicture: (x: number, y: number) => [number, number],
): void {
  const ignore = ignoreCategory(labels);
  boxes.forEach((b, i) => {
    const c = b.corners.map(([x, y]) => toPicture(x, y));
    if (!c.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))) return;
    const color = b.category ? (b.category === ignore ? IGNORE_COLOR : categoryColor(labels, b.category)) : NO_CATEGORY_COLOR;
    ctx.save();
    ctx.beginPath();
    c.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.setLineDash(b.isPredicted ? [6, 4] : []);
    ctx.stroke();
    const score = "score" in b && Number.isFinite((b as { score: number }).score) ? ` ${(b as { score: number }).score.toFixed(2)}` : "";
    const text = `b${i} ${b.category || "(no category)"}${b.category && b.category === ignore ? " (ignore)" : ""}${score}`;
    ctx.font = "bold 13px sans-serif";
    const w = ctx.measureText(text).width + 6;
    const top = Math.min(...c.map(([, y]) => y));
    const left = Math.min(...c.map(([x]) => x));
    const y = top >= 18 ? top - 18 : top;
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.fillRect(left, y, w, 17);
    ctx.fillStyle = "#000";
    ctx.fillText(text, left + 3, y + 13);
    ctx.restore();
  });
}

/** The frame as a canvas to draw from; RENDER_FAILED when it can't be read. */
async function readFrame(video: LabeledFrame["video"], where: { videoIdx: number; frameIdx: number }): Promise<OffscreenCanvas> {
  let frame: OffscreenCanvas | null = null;
  try {
    frame = await withOpenVideo(video, async () => {
      const raw = await (
        video as unknown as { getFrame: (i: number, o?: { prefetch?: boolean }) => Promise<unknown> }
      ).getFrame(where.frameIdx, { prefetch: false });
      // frameToCanvas copies, so a backend that reuses its bitmap can't change it under us.
      return frameToCanvas(raw, video.shape);
    });
  } catch {
    frame = null;
  }
  if (!frame) {
    throw new AutomationError(
      "RENDER_FAILED",
      `Couldn't read frame ${where.frameIdx} of video ${where.videoIdx}. Is the video file available?`,
    );
  }
  return frame;
}

/** An instance's nodes in a render's pixels (null where not placed). */
function renderedNodes(instance: Instance | null, transform: RenderTransform): RenderedNodeInfo[] {
  const names = instance?.skeleton.nodeNames ?? [];
  return (instance?.points ?? []).map((p, i) => {
    const placed = Number.isFinite(p.xy[0]) && Number.isFinite(p.xy[1]);
    const [rx, ry] = placed ? frameToRender(transform, p.xy[0], p.xy[1]) : [NaN, NaN];
    return {
      name: names[i] ?? `node ${i + 1}`,
      x: placed ? round1(rx) : null,
      y: placed ? round1(ry) : null,
      visible: p.visible && placed,
    };
  });
}

/** Render a flag's instance (or its box, for a box flag; or, for a frame-level flag, the whole frame). */
export async function renderFlag(flagId: string, opts: { maxEdge?: number } = {}): Promise<FlagRender> {
  const labels = requireLabels();
  const flag = findQcFlag(flagId);
  const { lf, instance } = flagTarget(labels, flag);
  const box = flag.boxIdx !== null ? (lf.bboxes[flag.boxIdx] ?? null) : null;
  const pic = await renderCrop(lf, instance, flag, opts.maxEdge ?? DEFAULT_MAX_EDGE, { box });
  const rec = rememberRender({
    labels,
    pose: instance ? poseOf(instance) : undefined,
    flagId: flag.id,
    videoIdx: flag.videoIdx,
    frameIdx: flag.frameIdx,
    instIdx: flag.instIdx,
    transform: pic.transform,
    width: pic.width,
    height: pic.height,
  });
  return { ...rec, png: pic.png, nodes: renderedNodes(instance, pic.transform) };
}

export interface PredictionRender extends RenderRecord {
  png: Uint8Array;
  /** The prediction's nodes in render pixels, with the model's score per node. */
  nodes: (RenderedNodeInfo & { score: number | null })[];
  target: PredictionTarget;
}

/**
 * Render a predicted instance for prediction review. The render remembers the
 * prediction's pose, so a correction proposed from it follows that prediction
 * (and is outdated once it is gone).
 */
export async function renderPrediction(predictionId: string, opts: { maxEdge?: number } = {}): Promise<PredictionRender> {
  const labels = requireLabels();
  const target = findPrediction(labels, predictionId);
  const pic = await renderCrop(target.lf, target.instance, target, opts.maxEdge ?? DEFAULT_MAX_EDGE);
  const rec = rememberRender({
    labels,
    pose: poseOf(target.instance),
    flagId: target.id,
    videoIdx: target.videoIdx,
    frameIdx: target.frameIdx,
    instIdx: target.predIdx,
    transform: pic.transform,
    width: pic.width,
    height: pic.height,
  });
  const nodes = renderedNodes(target.instance, pic.transform).map((n, i) => {
    const score = target.instance.points[i]?.score;
    return { ...n, score: typeof score === "number" && Number.isFinite(score) ? Math.round(score * 1000) / 1000 : null };
  });
  return { ...rec, png: pic.png, nodes, target };
}

/** Which poses render_frame draws. */
export type RenderOverlay = "both" | "labels" | "predictions" | "none";

export interface FrameRender extends RenderRecord {
  png: Uint8Array;
  /** The focus instance's nodes in render pixels (empty without one). */
  nodes: RenderedNodeInfo[];
  /** The focus instance's id, as it is now. */
  instanceId: string | null;
  /** The frame-pixel rectangle the picture shows, [x1, y1, x2, y2]. */
  frameRect: BBox;
  /** The brightness setting this picture was drawn with (neither = plain); a picked window as the numbers used. */
  enhance?: Enhance;
  levels?: Levels;
}

/** Frame pixels between candidate points: "<a> - <b>" → distance. */
export type PointDistances = Record<string, number>;

/** What render_frame made: one picture per crop (one without `crops`), and the candidate points' distances. */
export interface FrameRenders {
  pictures: FrameRender[];
  /**
   * For skeleton edges and symmetry pairs among `points`: one object for the
   * object form, one per candidate (in order) for the array form; null without points.
   */
  distances: PointDistances | PointDistances[] | null;
}

/** render_frame's `points`: node name → [x, y]. */
export type PointSet = Record<string, [number, number]>;

/** A `crops` item in its object form: a rectangle with its own brightness setting. */
export interface CropItem {
  rect: BBox;
  levels?: LevelsArg;
  /** "none" = the plain picture, whatever the call's own setting. */
  enhance?: Enhance | "none";
}

/** A rectangle to draw and the brightness setting to draw it with. */
export interface PictureSpec {
  rect: BBox | null;
  enhance?: Enhance;
  levels?: LevelsArg;
}

export interface RenderFrameOptions {
  instanceId?: string;
  maxEdge?: number;
  overlay?: RenderOverlay;
  /** Show exactly this frame-pixel rectangle (ignored with instanceId). */
  crop?: BBox | null;
  /** Several exact rectangles of the frame, one picture each, optionally with their own brightness (not with crop or instanceId). */
  crops?: (BBox | CropItem)[];
  enhance?: Enhance;
  levels?: LevelsArg;
  grid?: boolean;
  style?: RenderStyle;
  /**
   * Candidate positions to draw (not saved), by node name: frame pixels, or
   * `pointsRenderId`'s picture pixels. An array = one set per candidate animal.
   */
  points?: PointSet | PointSet[];
  pointsRenderId?: string;
  /** Draw candidate names (default true). */
  pointNames?: boolean;
  /** Draw skeleton edges between candidate points (default true). */
  pointEdges?: boolean;
  /** Draw the frame's boxes with their number and category. */
  boxes?: boolean;
}

/** A skeleton's edges, then its symmetry pairs, by node name: what render_frame measures between candidate points. */
export function skeletonPairs(skeleton: Pick<Instance["skeleton"], "nodeNames" | "edgeIndices" | "symmetryNames">): [string, string][] {
  const n = skeleton.nodeNames;
  return [...skeleton.edgeIndices.map(([a, b]) => [n[a], n[b]] as [string, string]), ...skeleton.symmetryNames.map(([a, b]) => [a, b] as [string, string])];
}

/** Most rectangles one render_frame call takes: each is a full picture for the AI app to look at. */
export const MAX_CROPS = 4;
/** Most candidate animals one render_frame call draws. */
export const MAX_CANDIDATES = 6;

/** The frame-pixel rectangle a render shows. */
export function renderFrameRect(r: Pick<RenderRecord, "transform" | "width" | "height">): BBox {
  const [x1, y1] = renderToFrame(r.transform, 0, 0);
  const [x2, y2] = renderToFrame(r.transform, r.width, r.height);
  return [x1, y1, x2, y2];
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * render_frame's `points` as candidates in frame (source) coordinates, checked
 * before any drawing: one object (one candidate) or an array of 1 to
 * {@link MAX_CANDIDATES} of them, all in frame pixels or all in `renderId`'s
 * picture pixels. Problems name the candidate (`points[2]: ...`).
 */
export function candidatePoints(
  names: readonly string[],
  where: { videoIdx: number; frameIdx: number },
  points: unknown,
  renderId: string | undefined,
): Candidates {
  const multi = Array.isArray(points);
  const list = multi ? (points as unknown[]) : [points];
  if (!list.every(isPlainObject) || (multi && (list.length < 1 || list.length > MAX_CANDIDATES))) {
    throw new AutomationError(
      "BAD_INPUT",
      `points: give one {node: [x, y]} object, or an array of 1 to ${MAX_CANDIDATES} of them (one per candidate animal).`,
    );
  }
  const from = renderId === undefined ? null : renderOfFrame(renderId, where.videoIdx, where.frameIdx, "points");
  const sets = (list as Record<string, unknown>[]).map((set, k) => {
    const what = multi ? `points[${k}]` : "points";
    return Object.entries(set).map(([name, v]) => {
      const nodeIdx = names.indexOf(name);
      if (nodeIdx < 0) {
        throw new AutomationError("BAD_INPUT", `${what}: no node "${name}". Nodes: ${names.join(", ") || "(the project has no skeleton)"}.`);
      }
      if (!(Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && Number.isFinite(v[1]))) {
        throw new AutomationError("BAD_INPUT", `${what}: "${name}" should be [x, y].`);
      }
      const [x, y] = from ? pictureToFrame(from, name, v[0], v[1], what) : (v as [number, number]);
      return { name, nodeIdx, nodeCount: names.length, x, y };
    });
  });
  return { sets, multi };
}

/** Distances between candidate points for `pairs`: one object for the object form, one per candidate for the array form. */
export function candidateDistances(c: Candidates, pairs: readonly (readonly [string, string])[]): PointDistances | PointDistances[] {
  const per = c.sets.map((set) => pairDistances(Object.fromEntries(set.map((p) => [p.name, [p.x, p.y] as const])), pairs));
  return c.multi ? per : per[0];
}

/** `levels` checked (`what` names where it came from). */
function checkLevels(l: unknown, what: string): LevelsArg {
  if (AUTO_LEVELS.includes(l as AutoLevels)) return l as AutoLevels;
  const level = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 255;
  if (!(Array.isArray(l) && l.length === 2 && level(l[0]) && level(l[1]) && l[0] < l[1])) {
    throw new AutomationError(
      "BAD_INPUT",
      `${what}: give [lo, hi], whole numbers 0–255 with lo < hi, e.g. [0, 70] for a black animal, or one of ${AUTO_LEVELS.map((m) => `"${m}"`).join(", ")} to have it picked from the picture.`,
    );
  }
  return l as Levels;
}

const BOTH_SET = "levels and enhance both remap brightness; pick one (levels when you know which tones matter).";

/**
 * render_frame's `crops` as rectangles with the brightness setting each is
 * drawn with: an [x1, y1, x2, y2] item takes the call's `levels` / `enhance`;
 * a {rect, levels, enhance} item with either set uses its own instead
 * (`enhance: "none"` = plain). The same rectangle may come twice.
 */
export function resolveCrops(crops: unknown, call: { enhance?: Enhance; levels?: LevelsArg }): PictureSpec[] {
  const isRect = (b: unknown): b is BBox => Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === "number" && Number.isFinite(v));
  if (!Array.isArray(crops) || crops.length < 1 || crops.length > MAX_CROPS) {
    throw new AutomationError("BAD_INPUT", `crops: give 1 to ${MAX_CROPS} rectangles, each [x1, y1, x2, y2] in frame pixels.`);
  }
  return crops.map((item, i): PictureSpec => {
    const what = `crops[${i}]`;
    if (isRect(item)) return { rect: item, enhance: call.enhance, levels: call.levels };
    if (!isPlainObject(item) || !isRect(item.rect)) {
      throw new AutomationError(
        "BAD_INPUT",
        `${what}: give [x1, y1, x2, y2] in frame pixels, or {"rect": [x1, y1, x2, y2], "levels": [lo, hi], "enhance": "..."} (levels and enhance optional).`,
      );
    }
    const { enhance, levels } = item;
    if (enhance !== undefined && enhance !== "none" && !ENHANCE_MODES.includes(enhance as Enhance)) {
      throw new AutomationError("BAD_INPUT", `${what}: enhance should be one of ${[...ENHANCE_MODES, "none"].join(", ")}.`);
    }
    if (levels !== undefined && enhance !== undefined && enhance !== "none") throw new AutomationError("BAD_INPUT", `${what}: ${BOTH_SET}`);
    if (levels !== undefined) return { rect: item.rect, levels: checkLevels(levels, `${what}.levels`) };
    if (enhance === "none") return { rect: item.rect };
    if (enhance !== undefined) return { rect: item.rect, enhance: enhance as Enhance };
    return { rect: item.rect, enhance: call.enhance, levels: call.levels };
  });
}

/** render_frame's crop, crops and levels arguments, checked before the frame is read; the pictures to draw. */
function checkFrameOptions(opts: RenderFrameOptions): PictureSpec[] {
  if (opts.levels !== undefined) {
    if (opts.enhance) throw new AutomationError("BAD_INPUT", BOTH_SET);
    checkLevels(opts.levels, "levels");
  }
  if (opts.crops === undefined) return [{ rect: opts.crop ?? null, enhance: opts.enhance, levels: opts.levels }];
  if (opts.crop) throw new AutomationError("BAD_INPUT", "Pass crop (one rectangle) or crops (several), not both.");
  if (opts.instanceId) {
    throw new AutomationError("BAD_INPUT", "crops shows rectangles of the frame; it doesn't go with instance. Drop one of them.");
  }
  return resolveCrops(opts.crops, { enhance: opts.enhance, levels: opts.levels });
}

/**
 * Render any frame: whole, exact frame-pixel rectangles of it (one picture
 * each), or around one instance (by id) with the others dimmed. Each picture
 * gets its own render_id, so positions in it can be turned back into frame
 * pixels, like render_flag's.
 */
export async function renderFrame(videoIdx: number, frameIdx: number, opts: RenderFrameOptions = {}): Promise<FrameRenders> {
  const labels = requireLabels();
  const video = labels.videos[videoIdx];
  if (!video) throw new AutomationError("BAD_INPUT", `No video ${videoIdx}; the project has ${labels.videos.length}.`);
  const frames = video.shape?.[0];
  if (frameIdx < 0 || (typeof frames === "number" && frames > 0 && frameIdx >= frames)) {
    throw new AutomationError("BAD_INPUT", `Video ${videoIdx} has frames 0–${(frames ?? 1) - 1}; there is no frame ${frameIdx}.`);
  }
  const specs = checkFrameOptions(opts);
  let lf: Pick<LabeledFrame, "video" | "instances"> = labels.find({ video, frameIdx })[0] ?? { video, instances: [] };
  let instance: Instance | null = null;
  let id: string | null = null;
  if (opts.instanceId) {
    const t = findInstance(labels, opts.instanceId);
    if (t.videoIdx !== videoIdx || t.frameIdx !== frameIdx) {
      throw new AutomationError("BAD_INPUT", `Instance ${opts.instanceId} is on video ${t.videoIdx} frame ${t.frameIdx}, not this frame.`);
    }
    lf = t.lf;
    instance = t.instance;
    id = t.id;
  }
  const overlay = opts.overlay ?? "both";
  const show = (i: Instance) =>
    overlay === "both" || (overlay === "labels" && !isPredicted(i)) || (overlay === "predictions" && isPredicted(i));
  if (opts.pointsRenderId !== undefined && !opts.points) {
    throw new AutomationError("BAD_INPUT", "render_id says what points are measured in; pass points with it.");
  }
  // Point names, and the pairs measured between them, come from one skeleton:
  // the instance's, else the active one (what a new instance would use).
  const activeSkeleton = useAppStore.getState().skeleton;
  const skeleton =
    instance?.skeleton ?? (activeSkeleton && labels.skeletons.includes(activeSkeleton) ? activeSkeleton : labels.skeletons[0]);
  const names = skeleton?.nodeNames ?? [];
  const where = { videoIdx, frameIdx };
  const points = opts.points ? candidatePoints(names, where, opts.points, opts.pointsRenderId) : undefined;
  const distances = points ? candidateDistances(points, skeleton ? skeletonPairs(skeleton) : []) : null;
  const pointEdges = opts.pointEdges === false ? [] : (skeleton?.edgeIndices ?? []);

  const frame = await readFrame(video, where);
  const pictures: FrameRender[] = [];
  for (const spec of specs) {
    const pic = await renderCrop(lf, instance, where, opts.maxEdge ?? DEFAULT_MAX_EDGE, {
      show,
      bbox: spec.rect,
      exact: true,
      enhance: spec.enhance,
      levels: spec.levels,
      grid: opts.grid,
      style: opts.style,
      points,
      pointNames: opts.pointNames,
      pointEdges,
      boxes: opts.boxes,
      frame,
    });
    const rec = rememberRender({
      labels,
      pose: instance ? poseOf(instance) : undefined,
      flagId: id ?? `frame:v${videoIdx}:f${frameIdx}`,
      videoIdx,
      frameIdx,
      instIdx: null,
      transform: pic.transform,
      width: pic.width,
      height: pic.height,
    });
    pictures.push({
      ...rec,
      png: pic.png,
      nodes: renderedNodes(instance, pic.transform),
      instanceId: id,
      frameRect: renderFrameRect(rec),
      enhance: spec.enhance,
      levels: pic.levels,
    });
  }
  return { pictures, distances };
}
