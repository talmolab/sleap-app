/**
 * Segmentation-mask edit commands (#155). Masks come from predictions or from
 * a polygon ROI (`RoiToMask` in roiCommands.ts); these edit them: a polygon
 * added to or cut from a mask, delete, and the Masks list's edits. Each is one
 * undo step: they act on
 * the current frame, so the default single-frame snapshot (which keeps
 * `LabeledFrame.masks`) covers them, and they're frame-level edits for the
 * incremental autosave (whose journal records masks).
 *
 * Masks are addressed by index into the current frame's `masks` (indices
 * survive undo, which restores clones rather than the original objects).
 * Polygons are in source (full-frame) coordinates.
 *
 * An edit always assigns the mask a NEW `rleCounts` array: undo snapshots
 * share the old one, and sleap-io's decoded-raster cache is keyed on it.
 */
import {
  LabeledFrame,
  PredictedSegmentationMask,
  Track,
  UserSegmentationMask,
  encodeRle,
  type BoundingBox,
  type Instance,
  type Video,
  type SegmentationMask,
} from "@talmolab/sleap-io.js";
import { toast } from "@/lib/notify";
import { UpdateTopic } from "../types";
import type { Command } from "./types";
import type { CommandContext } from "./CommandContext";
import { frameHasContent } from "@/lib/frameLabeling";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { addCategory, isInstanceName, nextInstanceName } from "@/lib/maskInstances";
import {
  MIN_POLYGON_POINTS,
  combineRasters,
  isEmptyRaster,
  polygonRaster,
  strokeRaster,
  type MaskGrid,
  type Pt,
} from "@/lib/maskPolygon";
import {
  derivePoseMasks,
  maskGridFor,
  normalizePoseMaskSettings,
  poseMaskSettingsProblem,
  type PoseMaskSettings,
} from "@/lib/poseMasks";

const TOPICS = [UpdateTopic.Frame, UpdateTopic.Instance];

/** The current frame, created on demand when `create` is set. */
function currentFrame(ctx: CommandContext, create = false): LabeledFrame | null {
  const { labels, video, frameIdx } = ctx.state;
  if (!labels || !video) return null;
  const found = labels.find({ video, frameIdx })[0];
  if (found || !create) return found ?? null;
  const lf = new LabeledFrame({ video, frameIdx });
  labels.append(lf);
  return lf;
}

/** Refresh the canvas and mark the project edited. */
function touched(ctx: CommandContext, lf: LabeledFrame | null): void {
  ctx.state.setLabeledFrame(lf && frameHasContent(lf) ? lf : null);
  ctx.state.bumpOverlayVersion();
  ctx.state.markChanged();
}

/** Validated polygon vertices from `params.points`, or null. */
function polygonParam(params?: Record<string, unknown>): Pt[] | null {
  const raw = params?.points;
  if (!Array.isArray(raw) || raw.length < MIN_POLYGON_POINTS) return null;
  const pts = raw as unknown[];
  const ok = pts.every(
    (p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]),
  );
  return ok ? (pts as Pt[]).map(([x, y]) => [x, y] as Pt) : null;
}

function gridOf(mask: SegmentationMask): MaskGrid {
  return { height: mask.height, width: mask.width, scale: mask.scale, offset: mask.offset };
}

/**
 * Add a polygon to, or cut it from, a mask. Params: `index`, `points` (source
 * coordinates), `op` ("add" | "cut").
 *
 * The polygon is filled into the mask's own grid, so any part outside that
 * grid is ignored. Editing a predicted mask replaces it with a user mask (as
 * editing a predicted pose does); no `fromPredicted` link is kept, since the
 * prediction leaves the frame. Cutting a mask down to nothing deletes it.
 */
export const EditMaskPolygon: Command = {
  name: "EditMaskPolygon",
  topics: TOPICS,
  execute(ctx, params) {
    const lf = currentFrame(ctx);
    const index = Number(params?.index);
    const mask = lf && Number.isInteger(index) ? lf.masks[index] : undefined;
    const points = polygonParam(params);
    const op = params?.op === "cut" ? "cut" : params?.op === "add" ? "add" : null;
    if (!lf || !mask || !points || !op) return;

    const shape = polygonRaster(points, gridOf(mask));
    if (isEmptyRaster(shape)) {
      if (op === "add") toast.info("That polygon is outside the selected mask's area.");
      return;
    }
    const next = combineRasters(mask.data, shape, op);
    if (isEmptyRaster(next)) {
      lf.masks.splice(index, 1);
      ctx.state.set("selectedMaskIdx", null);
      touched(ctx, lf);
      return;
    }
    const target: SegmentationMask =
      mask instanceof PredictedSegmentationMask ? mask.toUser(false) : mask;
    target.rleCounts = encodeRle(next, mask.height, mask.width);
    lf.masks[index] = target;
    ctx.state.set("selectedMaskIdx", index);
    touched(ctx, lf);
  },
};

/** The displayed frame's grid from `params.height` / `width` / `offset`, or null. */
function frameGridParam(params?: Record<string, unknown>): MaskGrid | null {
  const height = Math.round(Number(params?.height));
  const width = Math.round(Number(params?.width));
  if (!(height > 0) || !(width > 0)) return null;
  const off = params?.offset as [number, number] | undefined;
  const offset: [number, number] =
    off && Number.isFinite(off[0]) && Number.isFinite(off[1]) ? [off[0], off[1]] : [0, 0];
  return { height, width, scale: [1, 1], offset };
}

/**
 * Add a new user mask filled from a polygon (the polygon tool with "Polygons
 * Make Masks" on). Params: `points` (source coordinates), `height` / `width` /
 * `offset` (the displayed frame's grid; a crop's origin as offset), optional
 * `instance` (the pose the polygon encloses) and `category` (the mask is then
 * named as that category's next instance on the frame, e.g. "mouse 2"). The
 * new mask is selected.
 */
export const AddMaskPolygon: Command = {
  name: "AddMaskPolygon",
  topics: TOPICS,
  execute(ctx, params) {
    const points = polygonParam(params);
    const grid = frameGridParam(params);
    if (!points || !grid) return;
    const raster = polygonRaster(points, grid);
    if (isEmptyRaster(raster)) {
      toast.info("That polygon covers no pixel of this frame.");
      return;
    }
    const lf = currentFrame(ctx, true);
    if (!lf) return;
    const instance = params?.instance as Instance | null | undefined;
    const category = typeof params?.category === "string" ? params.category.trim() : "";
    lf.masks.push(
      UserSegmentationMask.fromArray(raster, grid.height, grid.width, {
        offset: grid.offset,
        instance: instance && lf.instances.includes(instance) ? instance : null,
        track: instance?.track ?? null,
        category,
        name: nextInstanceName(lf.masks, category),
        source: "polygon",
      }),
    );
    ctx.state.set("selectedMaskIdx", lf.masks.length - 1);
    touched(ctx, lf);
  },
};

/**
 * One brush or eraser stroke. Params: `points` (the stroke's path, source
 * coordinates), `radius` (source pixels; half the side of a square tip),
 * `shape` ("round", the default, | "square"), `op` ("add" | "cut"), `index`
 * (the mask to paint, or null), and for a new mask the displayed frame's
 * `height` / `width` / `offset` and its `category` (the mask is then named as
 * that category's next instance on the frame, e.g. "mouse 2").
 *
 * Painting ("add") with no mask given starts a new user mask, selected so the
 * next strokes add to it. Painting or erasing a predicted mask makes it a user
 * mask, as polygon edits do; erasing a mask down to nothing deletes it. One
 * undo step per stroke.
 */
export const PaintMask: Command = {
  name: "PaintMask",
  topics: TOPICS,
  execute(ctx, params) {
    const raw = params?.points;
    const points =
      Array.isArray(raw) && raw.every((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
        ? (raw as Pt[]).map(([x, y]) => [x, y] as Pt)
        : null;
    const radius = Number(params?.radius);
    const op = params?.op === "cut" ? "cut" : params?.op === "add" ? "add" : null;
    const shape = params?.shape === "square" ? "square" : "round";
    if (!points || points.length === 0 || !(radius > 0) || !op) return;
    const index = params?.index === null || params?.index === undefined ? null : Number(params.index);

    if (index === null) {
      if (op === "cut") return;
      const grid = frameGridParam(params);
      if (!grid) return;
      const raster = strokeRaster(points, radius, grid, shape);
      if (isEmptyRaster(raster)) return;
      const lf = currentFrame(ctx, true);
      if (!lf) return;
      const category = typeof params?.category === "string" ? params.category.trim() : "";
      lf.masks.push(
        UserSegmentationMask.fromArray(raster, grid.height, grid.width, {
          offset: grid.offset,
          category,
          name: nextInstanceName(lf.masks, category),
          source: "brush",
        }),
      );
      ctx.state.set("selectedMaskIdx", lf.masks.length - 1);
      touched(ctx, lf);
      return;
    }

    const lf = currentFrame(ctx);
    const mask = lf && Number.isInteger(index) ? lf.masks[index] : undefined;
    if (!lf || !mask) return;
    const stroke = strokeRaster(points, radius, gridOf(mask), shape);
    if (isEmptyRaster(stroke)) return;
    const next = combineRasters(mask.data, stroke, op);
    if (isEmptyRaster(next)) {
      lf.masks.splice(index, 1);
      ctx.state.set("selectedMaskIdx", null);
      touched(ctx, lf);
      return;
    }
    const target: SegmentationMask = mask instanceof PredictedSegmentationMask ? mask.toUser(false) : mask;
    target.rleCounts = encodeRle(next, mask.height, mask.width);
    lf.masks[index] = target;
    ctx.state.set("selectedMaskIdx", index);
    touched(ctx, lf);
  },
};

/**
 * Delete a mask. Params: `index`.
 *
 * The frame is kept even when this was the last thing on it, as DeleteBbox
 * does, so the deletion is journaled by the incremental autosave.
 */
export const DeleteMask: Command = {
  name: "DeleteMask",
  topics: TOPICS,
  execute(ctx, params) {
    const lf = currentFrame(ctx);
    const index = Number(params?.index);
    if (!lf || !Number.isInteger(index) || !lf.masks[index]) return;
    lf.masks.splice(index, 1);
    ctx.state.set("selectedMaskIdx", null);
    touched(ctx, lf);
  },
};

/** The mask at `params.index` on the current frame. */
function targetMask(ctx: CommandContext, params?: Record<string, unknown>) {
  const lf = currentFrame(ctx);
  const index = Number(params?.index);
  const mask = lf && Number.isInteger(index) ? lf.masks[index] : undefined;
  return lf && mask ? { lf, mask, index } : null;
}

/**
 * Set a mask's name, category, track or linked instance. Params: `index`, and
 * any of `name` (string), `category` (string), `track` (Track | null),
 * `instance` (Instance | null). Linking an instance also takes its track
 * unless `track` is given.
 */
export const SetMaskProps: Command = {
  name: "SetMaskProps",
  topics: TOPICS,
  execute(ctx, params) {
    const t = targetMask(ctx, params);
    if (!t || !params) return;
    const mask = t.mask;
    if (typeof params.category === "string") {
      const category = params.category.trim();
      // An automatic instance name follows the category ("mouse 1" moved to
      // "fly" becomes the frame's next fly); a name typed by hand stays.
      if (category !== mask.category && isInstanceName(mask.name, mask.category)) {
        mask.name = nextInstanceName(t.lf.masks.filter((m) => m !== mask), category);
      }
      mask.category = category;
    }
    if (typeof params.name === "string") mask.name = params.name.trim();
    if ("instance" in params) {
      mask.instance = (params.instance as Instance | null) ?? null;
      if (mask.instance && !("track" in params)) mask.track = mask.instance.track ?? null;
    }
    if ("track" in params) mask.track = (params.track as Track | null) ?? null;
    touched(ctx, t.lf);
  },
};

/** Accept a predicted mask: it becomes a user mask in place. Params: `index`. */
export const AcceptMask: Command = {
  name: "AcceptMask",
  topics: TOPICS,
  execute(ctx, params) {
    const t = targetMask(ctx, params);
    if (!t || !(t.mask instanceof PredictedSegmentationMask)) return;
    t.lf.masks[t.index] = t.mask.toUser(false);
    touched(ctx, t.lf);
  },
};

/**
 * Add the mask SAM segmented inside a box, as a predicted mask carrying SAM's
 * score, on the frame the box is on. Params: `box` (the box object, which must
 * still be on that frame), `video` / `frameIdx` (that frame; default the
 * current one), `raster` (binary, `height` x `width`, the frame's displayed
 * grid), `offset` (source position of the grid's top-left, e.g. a crop's
 * origin) and `score`.
 *
 * SAM answers in the background (lib/sam/samQueue.ts), so the user may have
 * moved on: the edit then lands on the box's frame, not the one on screen, with
 * its own single-frame undo step (undo goes back there). On the current frame
 * the mask is selected, so Shift / Alt polygons refine it straight away.
 *
 * The mask takes the box's instance, track, category and name, so the box and
 * its mask stay paired (there is no direct box-mask link in SLP).
 */
export const SegmentBoxWithSAM: Command = {
  name: "SegmentBoxWithSAM",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    const video = (params?.video as Video | undefined) ?? ctx.state.video;
    const frameIdx = params?.frameIdx !== undefined ? Number(params.frameIdx) : ctx.state.frameIdx;
    const lf = labels && video ? (labels.find({ video, frameIdx })[0] ?? null) : null;
    const box = params?.box as BoundingBox | undefined;
    const raster = params?.raster;
    const height = Math.round(Number(params?.height));
    const width = Math.round(Number(params?.width));
    if (!lf || !box || !lf.bboxes.includes(box)) return;
    if (!(raster instanceof Uint8Array) || !(height > 0) || !(width > 0) || raster.length !== height * width) return;
    if (isEmptyRaster(raster)) {
      toast.info(`SAM found nothing inside a box on frame ${frameIdx + 1}.`);
      return;
    }
    const off = params?.offset as [number, number] | undefined;
    const offset: [number, number] =
      off && Number.isFinite(off[0]) && Number.isFinite(off[1]) ? [off[0], off[1]] : [0, 0];
    const score = Number(params?.score);
    const snapshot = ctx.takeFrameSnapshot("SegmentBoxWithSAM", video, frameIdx);
    lf.masks.push(
      new PredictedSegmentationMask({
        rleCounts: encodeRle(raster, height, width),
        height,
        width,
        offset,
        score: Number.isFinite(score) ? score : 0,
        instance: box.instance && lf.instances.includes(box.instance) ? box.instance : null,
        track: box.track ?? null,
        category: box.category ?? "",
        name: box.name ?? "",
        source: "sam3",
      }),
    );
    ctx.pushUndoSnapshot(snapshot);
    if (video === ctx.state.video && frameIdx === ctx.state.frameIdx) {
      ctx.state.set("selectedMaskIdx", lf.masks.length - 1);
      touched(ctx, lf);
    } else {
      ctx.state.bumpOverlayVersion();
      ctx.state.markChanged();
    }
  },
};

/**
 * Add a category to the project's list (`Labels.categories`, saved with the
 * project), so it can be picked for masks on any frame. Params: `name`. Not an
 * undo step (it only adds a name to choose from); it marks the project changed
 * and has the next autosave write it in full.
 */
export const AddCategory: Command = {
  name: "AddCategory",
  topics: [UpdateTopic.Labels],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    if (!labels || typeof params?.name !== "string") return;
    if (!addCategory(labels, params.name)) return;
    dirtyFrameTracker.markStructural();
    ctx.state.markChanged();
  },
};

/**
 * Put a mask on a new track ("Track N"), as sam3-segmenter starts a new
 * object. Params: `index`. Adds to the project's tracks, so (like AddTrack)
 * it's a structural edit for the incremental autosave.
 */
export const AddMaskTrack: Command = {
  name: "AddMaskTrack",
  topics: [UpdateTopic.Tracks, ...TOPICS],
  execute(ctx, params) {
    const t = targetMask(ctx, params);
    const labels = ctx.state.labels;
    if (!t || !labels) return;
    const track = new Track(`Track ${labels.tracks.length + 1}`);
    labels.tracks.push(track);
    t.mask.track = track;
    touched(ctx, t.lf);
  },
};

/**
 * Masks from Poses: a mask around every pose instance that has no mask yet,
 * grown from its keypoints as Python sleap-io's `Instance.to_mask` does (see
 * poseMasks.ts), on the current frame (`scope: "frame"`, default) or every
 * frame (`scope: "project"`). One undo step.
 *
 * Params: `settings` (`PoseMaskSettings`: method, node / edge / hull radius,
 * quadSegs), `scope`, `includePredicted` (also predicted instances, as
 * predicted masks with the pose's score; default false). Each video's masks
 * cover its displayed frame (a cropped video's crop window); a video whose
 * size isn't known yet uses `frameSize` (`[width, height]` of the frame on
 * screen) when it's the current video, and is skipped otherwise.
 *
 * Like BboxesFromPoses: the current frame takes a single-frame snapshot (a
 * frame-level edit for the autosave), the whole project an all-frames one
 * (structural).
 */
export const MasksFromPoses: Command = {
  name: "MasksFromPoses",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels, video } = ctx.state;
    if (!labels) return;
    const settings = normalizePoseMaskSettings(params?.settings as Partial<PoseMaskSettings> | undefined);
    const problem = poseMaskSettingsProblem(settings);
    if (problem) {
      toast.info(problem);
      return;
    }
    const includePredicted = params?.includePredicted === true;
    const project = params?.scope === "project";
    const fs = params?.frameSize as [number, number] | undefined;
    const fallback = fs && Number.isFinite(fs[0]) && Number.isFinite(fs[1]) ? fs : null;
    const frames = project ? labels.labeledFrames : [currentFrame(ctx)].filter((f): f is LabeledFrame => !!f);

    // Work out the masks first, so nothing is snapshotted when there are none.
    const grids = new Map<unknown, ReturnType<typeof maskGridFor>>();
    const gridOfVideo = (v: LabeledFrame["video"]) => {
      if (!grids.has(v)) grids.set(v, maskGridFor(v, v === video ? fallback : null));
      return grids.get(v) ?? null;
    };
    const adds: Array<{ lf: LabeledFrame; masks: SegmentationMask[] }> = [];
    let n = 0;
    let unsized = 0;
    for (const lf of frames) {
      const grid = gridOfVideo(lf.video);
      if (!grid) {
        unsized++;
        continue;
      }
      const made = derivePoseMasks(lf, settings, grid, { includePredicted });
      if (made.length === 0) continue;
      adds.push({ lf, masks: made.map((m) => m.mask) });
      n += made.length;
    }
    if (n === 0) {
      toast.info(
        unsized > 0
          ? "No masks added: the frame size of these videos isn't known yet. Open one of their frames first."
          : includePredicted
            ? "Every instance already has a mask."
            : "Every user instance already has a mask.",
      );
      return;
    }
    const snapshot = project
      ? ctx.takeAllFramesSnapshot("MasksFromPoses")
      : ctx.takeSnapshot("MasksFromPoses");
    for (const { lf, masks } of adds) lf.masks.push(...masks);
    ctx.pushUndoSnapshot(snapshot);
    ctx.state.set("selectedMaskIdx", null);
    touched(ctx, ctx.state.labeledFrame ?? currentFrame(ctx));
    toast.success(`Added ${n} mask${n === 1 ? "" : "s"} from poses`);
  },
};
