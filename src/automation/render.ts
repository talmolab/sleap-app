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
import type { Instance, LabeledFrame } from "@/types";
import { frameToRender, instanceBBox, planCrop, type BBox, type RenderTransform } from "./coords";
import { findInstance, isPredicted } from "./instances";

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
      `Unknown render_id "${renderId}" (only the last ${MAX_RENDERS} are kept). Call render_flag (or render_prediction) again.`,
    );
  }
  return r;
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

/** What {@link renderCrop} drew, before it is remembered under a render id. */
interface CropPicture {
  png: Uint8Array;
  transform: RenderTransform;
  width: number;
  height: number;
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
 */
async function renderCrop(
  lf: Pick<LabeledFrame, "video" | "instances"> & { bboxes?: LabeledFrame["bboxes"] },
  instance: Instance | null,
  where: { videoIdx: number; frameIdx: number },
  maxEdge: number,
  opts: { show?: (inst: Instance) => boolean; bbox?: BBox | null; box?: DrawnBox | null } = {},
): Promise<CropPicture> {
  const labels = requireLabels();
  const video = lf.video;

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
  const crop = planCrop({
    bbox: focus,
    frameW: frame.width,
    frameH: frame.height,
    maxEdge,
    pad: 0.5,
  });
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
  ctx.imageSmoothingEnabled = crop.scale < 1;
  ctx.setTransform(crop.scale, 0, 0, crop.scale, -crop.originX * crop.scale, -crop.originY * crop.scale);
  ctx.drawImage(frame, 0, 0);

  const app = useAppStore.getState();
  // Color by node so each node is easy to tell apart, whatever the view uses.
  const shown = opts.show ? lf.instances.filter((i) => i === instance || opts.show!(i)) : lf.instances;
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

  const blob = await out.convertToBlob({ type: "image/png" });
  return { png: new Uint8Array(await blob.arrayBuffer()), transform, width, height };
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
}

/**
 * Render any frame: whole (optionally cropped to a box in frame pixels), or
 * around one instance (by id) with the others dimmed. Positions in it can be
 * turned back into frame pixels with its render_id, like render_flag's.
 */
export async function renderFrame(
  videoIdx: number,
  frameIdx: number,
  opts: { instanceId?: string; maxEdge?: number; overlay?: RenderOverlay; crop?: BBox | null } = {},
): Promise<FrameRender> {
  const labels = requireLabels();
  const video = labels.videos[videoIdx];
  if (!video) throw new AutomationError("BAD_INPUT", `No video ${videoIdx}; the project has ${labels.videos.length}.`);
  const frames = video.shape?.[0];
  if (frameIdx < 0 || (typeof frames === "number" && frames > 0 && frameIdx >= frames)) {
    throw new AutomationError("BAD_INPUT", `Video ${videoIdx} has frames 0–${(frames ?? 1) - 1}; there is no frame ${frameIdx}.`);
  }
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
  const pic = await renderCrop(lf, instance, { videoIdx, frameIdx }, opts.maxEdge ?? DEFAULT_MAX_EDGE, {
    show,
    bbox: opts.crop ?? null,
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
  return { ...rec, png: pic.png, nodes: renderedNodes(instance, pic.transform), instanceId: id };
}
