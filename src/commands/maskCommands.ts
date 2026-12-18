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
import { markSamMaskEdited } from "@/lib/sam/samEdits";
import {
  combineRasters,
  isEmptyRaster,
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

function gridOf(mask: SegmentationMask): MaskGrid {
  return { height: mask.height, width: mask.width, scale: mask.scale, offset: mask.offset };
}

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
 * One brush or eraser stroke. Params: `points` (the stroke's path, source
 * coordinates), `radius` (source pixels; half the side of a square tip),
 * `shape` ("round", the default, | "square"), `op` ("add" | "cut"), `index`
 * (the mask to paint, or null), and for a new mask the displayed frame's
 * `height` / `width` / `offset` and its `category` (the mask is then named as
 * that category's next instance on the frame, e.g. "mouse 2").
 *
 * Painting ("add") with no mask given starts a new user mask, selected so the
 * next strokes add to it. Painting or erasing a predicted mask makes it a user
 * mask, as editing a predicted pose does, except a SAM mask waiting for review:
 * it stays a prediction, marked edited (lib/sam/samEdits.ts), so it stays in
 * the AI labeling panel's review. Erasing a mask down to nothing deletes it.
 * One undo step per stroke.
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
    const samReview = mask instanceof PredictedSegmentationMask && mask.source === "sam3";
    const target: SegmentationMask = mask instanceof PredictedSegmentationMask && !samReview ? mask.toUser(false) : mask;
    target.rleCounts = encodeRle(next, mask.height, mask.width);
    if (samReview) markSamMaskEdited(target);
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

/** A predicted mask's score, -Infinity when it has none. */
const maskScore = (m: PredictedSegmentationMask) => (Number.isFinite(m.score) ? m.score : -Infinity);

/**
 * Accept predicted masks scoring at least `minScore` (default 0) on every
 * frame: each becomes a user mask in place, as Accept in the Masks list does.
 * One with no name takes its category's next instance name ("mouse 2"), as
 * the SAM review does. One undo step.
 */
export const AcceptPredictedMasks: Command = {
  name: "AcceptPredictedMasks",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    if (!labels) return;
    const raw = Number(params?.minScore ?? 0);
    const minScore = Number.isFinite(raw) ? raw : 0;
    const want = (m: SegmentationMask): m is PredictedSegmentationMask =>
      m instanceof PredictedSegmentationMask && maskScore(m) >= minScore;
    if (!labels.labeledFrames.some((lf) => lf.masks.some(want))) {
      toast.info("No predicted masks to accept.");
      return;
    }
    const snapshot = ctx.takeAllFramesSnapshot("AcceptPredictedMasks");
    let n = 0;
    for (const lf of labels.labeledFrames) {
      lf.masks.forEach((mask, i) => {
        if (!want(mask)) return;
        const user = mask.toUser(false);
        if (!user.name && user.category) {
          user.name = nextInstanceName(lf.masks.filter((_, j) => j !== i), user.category);
        }
        lf.masks[i] = user;
        n++;
      });
    }
    ctx.pushUndoSnapshot(snapshot);
    touched(ctx, ctx.state.labeledFrame);
    toast.success(`Accepted ${n} predicted mask${n === 1 ? "" : "s"}`);
  },
};

/**
 * Delete predicted masks scoring below `maxScore` (default: every predicted
 * mask) on every frame. Frames left empty are removed. One undo step.
 */
export const DeletePredictedMasks: Command = {
  name: "DeletePredictedMasks",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    if (!labels) return;
    const raw = params?.maxScore;
    const maxScore = raw === undefined || raw === null ? Infinity : Number(raw);
    const doomed = (m: SegmentationMask) => m instanceof PredictedSegmentationMask && maskScore(m) < maxScore;
    if (!labels.labeledFrames.some((lf) => lf.masks.some(doomed))) {
      toast.info("No predicted masks to delete.");
      return;
    }
    const snapshot = ctx.takeAllFramesSnapshot("DeletePredictedMasks");
    let n = 0;
    for (const lf of labels.labeledFrames) {
      const before = lf.masks.length;
      lf.masks = lf.masks.filter((m) => !doomed(m));
      n += before - lf.masks.length;
    }
    labels.labeledFrames = labels.labeledFrames.filter(frameHasContent);
    labels.reindex();
    ctx.pushUndoSnapshot(snapshot);
    ctx.state.set("selectedMaskIdx", null);
    const { video, frameIdx } = ctx.state;
    touched(ctx, video ? (labels.find({ video, frameIdx })[0] ?? null) : null);
    toast.success(`Deleted ${n} predicted mask${n === 1 ? "" : "s"}`);
  },
};

/**
 * Review the SAM masks on the current frame (the AI labeling panel's
 * Segmentation mode): `accept` (mask indices) become user masks, `reject`
 * ones are deleted. One undo step for the frame, so ⌘Z brings them all back
 * for review. An accepted mask with no name takes its category's next
 * instance name ("mouse 2").
 */
export const ReviewSamMasks: Command = {
  name: "ReviewSamMasks",
  topics: TOPICS,
  execute(ctx, params) {
    const lf = currentFrame(ctx);
    if (!lf) return;
    const ids = (v: unknown) =>
      Array.isArray(v) ? v.map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < lf.masks.length) : [];
    const accept = new Set(ids(params?.accept));
    const reject = new Set(ids(params?.reject).filter((i) => !accept.has(i)));
    if (accept.size === 0 && reject.size === 0) return;
    for (const i of accept) {
      const mask = lf.masks[i];
      if (!(mask instanceof PredictedSegmentationMask)) continue;
      const user = mask.toUser(false);
      if (!user.name && user.category) {
        user.name = nextInstanceName(lf.masks.filter((_, j) => j !== i), user.category);
      }
      lf.masks[i] = user;
    }
    for (const i of [...reject].sort((a, b) => b - a)) lf.masks.splice(i, 1);
    ctx.state.set("selectedMaskIdx", null);
    touched(ctx, lf);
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
 * the mask is selected, so the brush and eraser refine it straight away.
 *
 * The mask takes the box's instance, track, category and name, so the box and
 * its mask stay paired (there is no direct box-mask link in SLP). A box with no
 * name gives its mask the category's next instance name ("mouse 2"), as the
 * brush names new masks.
 *
 * `replace`: the box's earlier SAM mask (the box was moved or resized while that
 * mask waited for review). If it is still on the frame as a prediction, the new
 * mask takes its place, keeping the name and category given to it in review.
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
    const old = params?.replace as SegmentationMask | undefined;
    const at = old instanceof PredictedSegmentationMask ? lf.masks.indexOf(old) : -1;
    const others = at >= 0 ? lf.masks.filter((_, i) => i !== at) : lf.masks;
    const category = (at >= 0 && old?.category) || box.category || "";
    const snapshot = ctx.takeFrameSnapshot("SegmentBoxWithSAM", video, frameIdx);
    const mask = new PredictedSegmentationMask({
      rleCounts: encodeRle(raster, height, width),
      height,
      width,
      offset,
      score: Number.isFinite(score) ? score : 0,
      instance: box.instance && lf.instances.includes(box.instance) ? box.instance : null,
      track: box.track ?? null,
      category,
      name: (at >= 0 && old?.name) || box.name || (category ? nextInstanceName(others, category) : ""),
      source: "sam3",
    });
    if (at >= 0) lf.masks[at] = mask;
    else lf.masks.push(mask);
    ctx.pushUndoSnapshot(snapshot);
    if (video === ctx.state.video && frameIdx === ctx.state.frameIdx) {
      ctx.state.set("selectedMaskIdx", at >= 0 ? at : lf.masks.length - 1);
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
