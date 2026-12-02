/**
 * Region-of-interest (ROI) edit commands. Each is one undo step.
 *
 * An ROI is either **static** (`labels.staticRois`: applies to every frame of
 * its video, e.g. an arena or a water spout) or on **this frame**
 * (`LabeledFrame.rois`). Commands address one with an {@link RoiRef}: its scope
 * plus its index into that list (the project's static ROIs, or the current
 * frame's ROIs). Indices survive undo, which restores clones rather than the
 * original objects. Geometry is in source (full-frame) pixels and is always
 * replaced, never edited in place (undo snapshots share it).
 *
 * Undo: frame-ROI edits use the single-frame snapshot (which keeps
 * `LabeledFrame.rois`) and are frame-level for the incremental autosave.
 * Anything touching a static ROI snapshots the static list too
 * (`takeStaticRoiSnapshot`) under {@link STATIC_ROI_SNAPSHOT}, which the
 * autosave treats as structural (a full save), since static ROIs live outside
 * every frame.
 */
import {
  LabeledFrame,
  PredictedROI,
  UserROI,
  type Geometry,
  type ROI,
  type Track,
} from "@talmolab/sleap-io.js";
import { UpdateTopic } from "../types";
import type { Command } from "./types";
import type { CommandContext } from "./CommandContext";
import { frameHasContent } from "@/lib/frameLabeling";

/** Whole-video (static) or this-frame ROI. */
export type RoiScope = "static" | "frame";

/** Which ROI a command acts on: its scope and index into that list. */
export interface RoiRef {
  scope: RoiScope;
  index: number;
}

/**
 * Snapshot name for any step that touches static ROIs. Not a frame-level
 * command, so the incremental autosave does a full save for it.
 */
export const STATIC_ROI_SNAPSHOT = "EditStaticRoi";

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

function isRef(v: unknown): v is RoiRef {
  const r = v as RoiRef | undefined;
  return !!r && (r.scope === "static" || r.scope === "frame") && Number.isInteger(r.index) && r.index >= 0;
}

/** The ROI `ref` names, with the list holding it. */
function resolve(ctx: CommandContext, ref: unknown): { list: ROI[]; roi: ROI; lf: LabeledFrame | null } | null {
  if (!isRef(ref)) return null;
  const { labels } = ctx.state;
  if (!labels) return null;
  if (ref.scope === "static") {
    const roi = labels._staticRois[ref.index];
    return roi ? { list: labels._staticRois, roi, lf: null } : null;
  }
  const lf = currentFrame(ctx);
  const roi = lf?.rois[ref.index];
  return lf && roi ? { list: lf.rois, roi, lf } : null;
}

/** Take this step's undo snapshot: with the static list when it's involved. */
function snapshot(ctx: CommandContext, name: string, label: string, touchesStatic: boolean) {
  const snap = touchesStatic ? ctx.takeStaticRoiSnapshot(STATIC_ROI_SNAPSHOT) : ctx.takeSnapshot(name);
  snap.label = label;
  return snap;
}

/** Refresh the canvas and mark the project edited. */
function touched(ctx: CommandContext): void {
  const lf = currentFrame(ctx);
  ctx.state.setLabeledFrame(lf && frameHasContent(lf) ? lf : null);
  ctx.state.bumpOverlayVersion();
  ctx.state.markChanged();
}

function validGeometry(g: unknown): g is Geometry {
  const geo = g as Geometry | undefined;
  if (!geo || typeof geo !== "object") return false;
  if (geo.type === "Point") return geo.coordinates.length >= 2 && geo.coordinates.every(Number.isFinite);
  if (geo.type === "Polygon") {
    const ring = geo.coordinates[0];
    return !!ring && ring.length >= 4 && ring.every((c) => c.every(Number.isFinite));
  }
  return typeof geo.type === "string";
}

/**
 * A copy of `roi` with `overrides`: of the same kind (user / predicted), or a
 * user ROI when `asUser` is set (an accepted prediction).
 */
function copyRoi(roi: ROI, overrides: Partial<{ video: ROI["video"]; geometry: Geometry }> = {}, asUser = false): ROI {
  const opts = {
    geometry: overrides.geometry ?? roi.geometry,
    name: roi.name,
    category: roi.category,
    source: roi.source,
    video: "video" in overrides ? (overrides.video ?? null) : roi.video,
    track: roi.track,
    trackingScore: roi.trackingScore,
    instance: roi.instance,
  };
  const copy =
    roi instanceof PredictedROI && !asUser ? new PredictedROI({ ...opts, score: roi.score }) : new UserROI(opts);
  copy.identity = roi.identity ?? null;
  copy.identityScore = roi.identityScore ?? null;
  copy.categoryScore = roi.categoryScore ?? null;
  return copy;
}

/**
 * Add a user ROI and select it. Params: `geometry` (source px), `scope`
 * (default "frame"), optional `name`, `category`, `track`. A static ROI
 * belongs to the current video; a frame ROI to the current frame (created
 * when the frame had no labels yet).
 */
export const AddRoi: Command = {
  name: "AddRoi",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels, video } = ctx.state;
    if (!labels || !video || !validGeometry(params?.geometry)) return;
    const scope: RoiScope = params?.scope === "static" ? "static" : "frame";
    const snap = snapshot(ctx, AddRoi.name, "Add ROI", scope === "static");
    const roi = new UserROI({
      geometry: params.geometry as Geometry,
      name: typeof params.name === "string" ? params.name : "",
      category: typeof params.category === "string" ? params.category : "",
      source: "",
      video,
      track: (params.track as Track | null | undefined) ?? null,
    });
    let index: number;
    if (scope === "static") {
      labels.addStaticRoi(roi);
      index = labels._staticRois.length - 1;
    } else {
      const lf = currentFrame(ctx, true);
      if (!lf) return;
      lf.rois.push(roi);
      index = lf.rois.length - 1;
    }
    ctx.pushUndoSnapshot(snap);
    ctx.state.set("selectedRoi", { scope, index });
    touched(ctx);
  },
};

/** Replace an ROI's geometry (move it). Params: `ref`, `geometry` (source px). */
export const SetRoiGeometry: Command = {
  name: "SetRoiGeometry",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.ref);
    if (!t || !validGeometry(params?.geometry)) return;
    const snap = snapshot(ctx, SetRoiGeometry.name, "Move ROI", t.lf === null);
    t.roi.geometry = params!.geometry as Geometry;
    ctx.pushUndoSnapshot(snap);
    touched(ctx);
  },
};

/**
 * Delete an ROI. Params: `ref`. A frame left empty is kept, as Delete Box
 * does (an empty frame counts as unlabeled), so the autosave journals it.
 */
export const DeleteRoi: Command = {
  name: "DeleteRoi",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.ref);
    if (!t) return;
    const snap = snapshot(ctx, DeleteRoi.name, "Delete ROI", t.lf === null);
    t.list.splice(t.list.indexOf(t.roi), 1);
    ctx.pushUndoSnapshot(snap);
    ctx.state.set("selectedRoi", null);
    touched(ctx);
  },
};

/**
 * Set an ROI's name, category or track. Params: `ref`, and any of `name`,
 * `category` (strings, trimmed), `track` (Track | null).
 */
export const SetRoiProps: Command = {
  name: "SetRoiProps",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.ref);
    if (!t || !params) return;
    const snap = snapshot(ctx, SetRoiProps.name, "Edit ROI", t.lf === null);
    if (typeof params.name === "string") t.roi.name = params.name.trim();
    if (typeof params.category === "string") t.roi.category = params.category.trim();
    if ("track" in params) t.roi.track = (params.track as Track | null) ?? null;
    ctx.pushUndoSnapshot(snap);
    touched(ctx);
  },
};

/**
 * Turn a predicted ROI into a user ROI in place (keeping everything but its
 * score). Params: `ref`.
 */
export const AcceptRoi: Command = {
  name: "AcceptRoi",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.ref);
    if (!t || !(t.roi instanceof PredictedROI)) return;
    const snap = snapshot(ctx, AcceptRoi.name, "Accept ROI", t.lf === null);
    t.list[t.list.indexOf(t.roi)] = copyRoi(t.roi, {}, true);
    ctx.pushUndoSnapshot(snap);
    touched(ctx);
  },
};

/**
 * Move an ROI between static (every frame of its video) and this frame.
 * Params: `ref`, `scope` (the new one). The ROI keeps its kind, geometry,
 * name, category and track; it is selected at its new place. A frame ROI made
 * static drops its pose-instance link (static ROIs belong to no frame).
 */
export const SetRoiScope: Command = {
  name: "SetRoiScope",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const t = resolve(ctx, params?.ref);
    const scope: RoiScope | null = params?.scope === "static" ? "static" : params?.scope === "frame" ? "frame" : null;
    const { labels, video } = ctx.state;
    if (!t || !scope || !labels || !video) return;
    const from: RoiScope = t.lf ? "frame" : "static";
    if (from === scope) return;
    const snap = snapshot(ctx, SetRoiScope.name, scope === "static" ? "Make ROI static" : "Pin ROI to this frame", true);
    t.list.splice(t.list.indexOf(t.roi), 1);
    const moved = copyRoi(t.roi, { video: t.roi.video ?? video });
    let index: number;
    if (scope === "static") {
      moved.instance = null;
      labels._staticRois.push(moved);
      index = labels._staticRois.length - 1;
    } else {
      const lf = currentFrame(ctx, true);
      if (!lf) return;
      lf.rois.push(moved);
      index = lf.rois.length - 1;
    }
    ctx.pushUndoSnapshot(snap);
    ctx.state.set("selectedRoi", { scope, index });
    touched(ctx);
  },
};

/** ROI command names whose frame-scope snapshot edits only the current frame (incremental autosave). */
export const ROI_FRAME_COMMANDS = [
  AddRoi.name,
  SetRoiGeometry.name,
  DeleteRoi.name,
  SetRoiProps.name,
  AcceptRoi.name,
];

/** Static ROIs that apply to `video` (their own video, or none = every video). */
export function staticRoisFor(rois: readonly ROI[], video: unknown): { roi: ROI; index: number }[] {
  const out: { roi: ROI; index: number }[] = [];
  rois.forEach((roi, index) => {
    if (roi.video === null || roi.video === undefined || roi.video === video) out.push({ roi, index });
  });
  return out;
}
