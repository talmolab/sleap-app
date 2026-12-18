/**
 * Bounding-box edit commands (#488). Each is one undo step: they act on the
 * current frame, so the default single-frame snapshot (which keeps
 * `LabeledFrame.bboxes`) covers them, and they're frame-level edits for the
 * incremental autosave.
 *
 * Boxes are addressed by index into the current frame's `bboxes` (indices
 * survive undo, which restores clones rather than the original objects).
 * Coordinates are source (full-frame) pixels.
 */
import {
  Category,
  LabeledFrame,
  type Labels,
  PredictedBoundingBox,
  PredictedInstance,
  UserBoundingBox,
  type BoundingBox,
  type Instance,
  type Track,
} from "@talmolab/sleap-io.js";
import { toast } from "@/lib/notify";
import { UpdateTopic } from "../types";
import type { Command } from "./types";
import type { CommandContext } from "./CommandContext";
import { frameHasContent } from "@/lib/frameLabeling";
import { derivePoseBboxes, normalizeBboxPadding, poseBoxesUseLabeledPoints } from "@/lib/poseBboxes";
import { baseName } from "@/lib/boxTools";
import { CATEGORY_COLOR_KEY, CATEGORY_IGNORE_KEY, collapseRepeatedCategories, newCategoryColor } from "@/lib/boxCategories";
import { acceptPredictedBoxes, toUserBbox } from "@/lib/acceptPredictions";
import { usedPredictedBoxes } from "@/lib/usedPredictions";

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

/** The box at `params.index` on the current frame. */
function targetBox(ctx: CommandContext, params?: Record<string, unknown>) {
  const lf = currentFrame(ctx);
  const index = Number(params?.index);
  const box = lf && Number.isInteger(index) ? lf.bboxes[index] : undefined;
  return lf && box ? { lf, box, index } : null;
}

function finite(...v: unknown[]): boolean {
  return v.every((x) => typeof x === "number" && Number.isFinite(x));
}

/** Refresh the canvas and mark the project edited. */
function touched(ctx: CommandContext, lf: LabeledFrame | null): void {
  ctx.state.setLabeledFrame(lf && frameHasContent(lf) ? lf : null);
  ctx.state.bumpOverlayVersion();
  ctx.state.markChanged();
}

/**
 * Add a user box to the current frame and select it.
 *
 * Params: `x1, y1, x2, y2` (any order), optional `instance` (linked pose
 * instance; its track is used unless `track` is given), `track`, `category`.
 */
export const AddBbox: Command = {
  name: "AddBbox",
  topics: TOPICS,
  execute(ctx, params) {
    const { x1, y1, x2, y2 } = (params ?? {}) as Record<string, number>;
    if (!finite(x1, y1, x2, y2)) return;
    const lf = currentFrame(ctx, true);
    if (!lf) return;
    const instance = (params?.instance as Instance | null | undefined) ?? null;
    const track = (params?.track as Track | null | undefined) ?? instance?.track ?? null;
    const box = new UserBoundingBox({
      x1: Math.min(x1, x2),
      y1: Math.min(y1, y2),
      x2: Math.max(x1, x2),
      y2: Math.max(y1, y2),
      instance,
      track,
      category: typeof params?.category === "string" ? params.category : "",
    });
    lf.bboxes.push(box);
    ctx.state.set("selectedBboxIdx", lf.bboxes.length - 1);
    touched(ctx, lf);
  },
};

/**
 * Move or resize a box. Params: `index`, `x1, y1, x2, y2` (the pre-rotation
 * extent; a rotated box keeps its angle). A predicted box is left alone, as a
 * predicted pose is: accept it first.
 */
export const SetBboxGeometry: Command = {
  name: "SetBboxGeometry",
  topics: TOPICS,
  execute(ctx, params) {
    const t = targetBox(ctx, params);
    const { x1, y1, x2, y2 } = (params ?? {}) as Record<string, number>;
    // A predicted box keeps the model's shape (and score) until it is accepted.
    if (!t || t.box.isPredicted || !finite(x1, y1, x2, y2)) return;
    t.box.x1 = Math.min(x1, x2);
    t.box.y1 = Math.min(y1, y2);
    t.box.x2 = Math.max(x1, x2);
    t.box.y2 = Math.max(y1, y2);
    touched(ctx, t.lf);
  },
};

/**
 * Delete a box. Params: `index`.
 *
 * The frame is kept even when this was the last thing on it, as Delete
 * Instance does. This is a frame-level edit for the incremental autosave, which
 * journals frames that still exist: removing the frame meant the deletion was
 * never journaled, and the box came back after crash recovery. An empty frame
 * counts as unlabeled (`frameHasContent`).
 */
export const DeleteBbox: Command = {
  name: "DeleteBbox",
  topics: TOPICS,
  execute(ctx, params) {
    const t = targetBox(ctx, params);
    if (!t) return;
    t.lf.bboxes.splice(t.index, 1);
    ctx.state.set("selectedBboxIdx", null);
    touched(ctx, t.lf);
  },
};

/**
 * Set a box's category, track or linked instance. Params: `index`, and any of
 * `category` (string), `track` (Track | null), `instance` (Instance | null).
 * Linking an instance also takes its track unless `track` is given.
 */
export const SetBboxProps: Command = {
  name: "SetBboxProps",
  topics: TOPICS,
  execute(ctx, params) {
    const t = targetBox(ctx, params);
    if (!t || !params) return;
    const box: BoundingBox = t.box;
    if (typeof params.category === "string") box.category = params.category.trim();
    if ("instance" in params) {
      box.instance = (params.instance as Instance | null) ?? null;
      if (box.instance && !("track" in params)) box.track = box.instance.track ?? null;
    }
    if ("track" in params) box.track = (params.track as Track | null) ?? null;
    touched(ctx, t.lf);
  },
};

/**
 * Give several boxes, on any frames, one category: the boxes waiting in the SAM
 * queue when a category is picked after drawing them, so their masks come back
 * with it. Params: `boxes` (box objects), `category`. Boxes no longer in the
 * project are skipped. One undo step.
 */
export const SetBoxesCategory: Command = {
  name: "SetBoxesCategory",
  topics: TOPICS,
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    const want = new Set((Array.isArray(params?.boxes) ? params.boxes : []) as BoundingBox[]);
    const category = typeof params?.category === "string" ? params.category.trim() : "";
    if (!labels || want.size === 0) return;
    const frames = labels.labeledFrames.filter((lf) => lf.bboxes.some((b) => want.has(b) && (b.category ?? "") !== category));
    if (frames.length === 0) return;
    const snapshot =
      frames.length === 1
        ? ctx.takeFrameSnapshot("SetBoxesCategory", frames[0].video, frames[0].frameIdx)
        : ctx.takeAllFramesSnapshot("SetBoxesCategory");
    // The snapshot copies the boxes, so set the category after it, on the live ones.
    for (const lf of frames) for (const b of lf.bboxes) if (want.has(b)) b.category = category;
    ctx.pushUndoSnapshot(snapshot);
    touched(ctx, ctx.state.labeledFrame);
  },
};

/** Re-exported: accepting predictions lives in lib/acceptPredictions.ts. */
export { toUserBbox };

/** Score of a predicted box, -Infinity for anything else. */
const scoreOf = (b: BoundingBox) =>
  b instanceof PredictedBoundingBox && Number.isFinite(b.score) ? b.score : -Infinity;

/**
 * Accept predicted boxes on one frame: each gets a user copy right before it,
 * and stays in the frame hidden behind it (as accepted poses do; see
 * lib/usedPredictions). Boxes a label already took over are skipped. Returns
 * how many were accepted.
 */
function acceptOnFrame(lf: LabeledFrame, minScore: number, onlyIndex?: number): number {
  const taken = usedPredictedBoxes(lf);
  const want = lf.bboxes.filter((b, i) =>
    b instanceof PredictedBoundingBox && !taken.has(b) && (onlyIndex !== undefined ? i === onlyIndex : scoreOf(b) >= minScore),
  );
  // A box and the pose linked to it are one detection: the pose is accepted too.
  return acceptPredictedBoxes(lf, want).length;
}

/** Accept one predicted box (a user copy of it goes in before it). Params: `index`. */
export const AcceptBbox: Command = {
  name: "AcceptBbox",
  topics: TOPICS,
  execute(ctx, params) {
    const t = targetBox(ctx, params);
    if (!t || !(t.box instanceof PredictedBoundingBox)) return;
    acceptOnFrame(t.lf, -Infinity, t.index);
    touched(ctx, t.lf);
  },
};

/** Accept every predicted box on the current frame scoring ≥ `minScore` (default 0). */
export const AcceptFrameBboxes: Command = {
  name: "AcceptFrameBboxes",
  topics: TOPICS,
  execute(ctx, params) {
    const lf = currentFrame(ctx);
    if (!lf) return;
    const minScore = Number(params?.minScore ?? 0);
    const n = acceptOnFrame(lf, Number.isFinite(minScore) ? minScore : 0);
    if (n > 0) touched(ctx, lf);
  },
};

/**
 * Accept predicted boxes scoring ≥ `minScore` across the whole project (or one
 * `video` when given). One undo step.
 */
export const AcceptAllBboxes: Command = {
  name: "AcceptAllBboxes",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    if (!labels) return;
    const minScore = Number(params?.minScore ?? 0);
    const snapshot = ctx.takeAllFramesSnapshot("AcceptAllBboxes");
    let n = 0;
    for (const lf of labels.labeledFrames) {
      n += acceptOnFrame(lf, Number.isFinite(minScore) ? minScore : 0);
    }
    if (n === 0) {
      toast.info("No predicted boxes to accept.");
      return;
    }
    ctx.pushUndoSnapshot(snapshot);
    touched(ctx, ctx.state.labeledFrame);
    toast.success(`Accepted ${n} predicted box${n === 1 ? "" : "es"}`);
  },
};

/**
 * Delete predicted boxes scoring below `maxScore` (default: all predicted
 * boxes) across the project. Frames left empty are removed. One undo step.
 */
export const DeletePredictedBboxes: Command = {
  name: "DeletePredictedBboxes",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    if (!labels) return;
    const raw = params?.maxScore;
    const maxScore = raw === undefined || raw === null ? Infinity : Number(raw);
    const snapshot = ctx.takeAllFramesSnapshot("DeletePredictedBboxes");
    let n = 0;
    for (const lf of labels.labeledFrames) {
      const before = lf.bboxes.length;
      lf.bboxes = lf.bboxes.filter(
        (b) => !(b instanceof PredictedBoundingBox) || !(scoreOf(b) < maxScore),
      );
      n += before - lf.bboxes.length;
    }
    if (n === 0) {
      toast.info("No predicted boxes to delete.");
      return;
    }
    labels.labeledFrames = labels.labeledFrames.filter(frameHasContent);
    labels.reindex();
    ctx.pushUndoSnapshot(snapshot);
    ctx.state.set("selectedBboxIdx", null);
    const { video, frameIdx } = ctx.state;
    const cur = video ? labels.find({ video, frameIdx })[0] ?? null : null;
    touched(ctx, cur);
    toast.success(`Deleted ${n} predicted box${n === 1 ? "" : "es"}`);
  },
};

/**
 * Boxes "Boxes from Poses" would add to a frame (not yet added): see
 * `derivePoseBboxes` for the rules, which match sleap-nn's.
 */
export function posesToBboxes(lf: LabeledFrame, padding: number, includePredicted = false, labeledPoints = false): BoundingBox[] {
  return derivePoseBboxes(lf, { padding, includePredicted, labeledPoints }).map((d) => d.box);
}

/**
 * Add a padded box around every pose instance that isn't boxed yet (see
 * `derivePoseBboxes`: a box detector's predicted box doesn't count), on the current frame (`scope: "frame"`, default) or every frame
 * (`scope: "project"`). These are the same boxes sleap-nn derives at train
 * time with `bbox_source: instances`, but saved and editable. One undo step.
 * Params: `padding` (px, default 0, at least 0), `scope`, `includePredicted`
 * (also box predicted instances, as predicted boxes; default false).
 */
export const BboxesFromPoses: Command = {
  name: "BboxesFromPoses",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    if (!labels) return;
    const pad = normalizeBboxPadding(params?.padding ?? 0);
    const includePredicted = params?.includePredicted === true;
    const project = params?.scope === "project";
    const frames = project ? labels.labeledFrames : [currentFrame(ctx)].filter((f): f is LabeledFrame => !!f);
    const snapshot = project
      ? ctx.takeAllFramesSnapshot("BboxesFromPoses")
      : ctx.takeSnapshot("BboxesFromPoses");
    let n = 0;
    for (const lf of frames) {
      const add = posesToBboxes(lf, pad, includePredicted, poseBoxesUseLabeledPoints(labels));
      lf.bboxes.push(...add);
      n += add.length;
    }
    if (n === 0) {
      toast.info(
        includePredicted ? "Every instance already has a box." : "Every user instance already has a box.",
      );
      return;
    }
    ctx.pushUndoSnapshot(snapshot);
    touched(ctx, ctx.state.labeledFrame ?? currentFrame(ctx));
    toast.success(`Added ${n} box${n === 1 ? "" : "es"} from poses`);
  },
};

/** Does this box come from `sleap-nn detect-boxes`? (It sets `metadata.match_iou` on every box it adds.) */
export function isDetectBoxesBox(b: BoundingBox): boolean {
  return b.isPredicted && !!b.metadata && Object.prototype.hasOwnProperty.call(b.metadata, "match_iou");
}

/**
 * Merge the boxes `sleap-nn detect-boxes` added to `detected` (a copy of the
 * saved project) into `labels`, in place:
 *  - only the new boxes are added, as predicted boxes keeping score, category,
 *    source and metadata. New means carrying `metadata.match_iou`, or (when
 *    `detectorId` is given) having that `source` and not already being in the
 *    project: sleap-nn leaves `match_iou` empty for a detection it matched to
 *    no labeled pose, and the empty value doesn't survive the file;
 *  - a box matched to a labeled pose is linked to the same instance here
 *    (same frame, same position among the frame's instances, same node count);
 *  - predicted boxes an earlier run of the same detector (`source`) added are
 *    replaced, and with `replacePredicted` every predicted box goes first, as
 *    sleap-nn did in its copy.
 * Videos are matched by position (the copy keeps the project's order), falling
 * back to the file name. Returns how many boxes were added and linked.
 */
export function mergeDetectedBboxes(
  labels: import("@talmolab/sleap-io.js").Labels,
  detected: import("@talmolab/sleap-io.js").Labels,
  opts: { replacePredicted?: boolean; detectorId?: string | null } = {},
): { added: number; linked: number; removed: number } {
  const fileName = (v: { filename: string | string[] }) =>
    baseName(Array.isArray(v.filename) ? (v.filename[0] ?? "") : v.filename);
  const videoFor = (dv: import("@talmolab/sleap-io.js").Video) => {
    const i = detected.videos.indexOf(dv);
    const byIndex = i >= 0 ? labels.videos[i] : undefined;
    if (byIndex && fileName(byIndex) === fileName(dv)) return byIndex;
    return labels.videos.find((v) => fileName(v) === fileName(dv)) ?? byIndex ?? null;
  };

  // The project's own predicted boxes, which the copy still holds.
  const r = (v: number) => Math.round(v * 1000);
  const boxKey = (videoName: string, frameIdx: number, b: BoundingBox) =>
    `${videoName}|${frameIdx}|${b.source ?? ""}|${r(b.x1)},${r(b.y1)},${r(b.x2)},${r(b.y2)}`;
  const existing = new Set(
    labels.labeledFrames.flatMap((lf) => lf.bboxes.filter((b) => b.isPredicted).map((b) => boxKey(fileName(lf.video), lf.frameIdx, b))),
  );
  const isNew = (lf: LabeledFrame, b: BoundingBox) =>
    isDetectBoxesBox(b) ||
    (!!opts.detectorId && b.isPredicted && b.source === opts.detectorId && !existing.has(boxKey(fileName(lf.video), lf.frameIdx, b)));
  const newBoxes = detected.labeledFrames.flatMap((lf) => lf.bboxes.filter((b) => isNew(lf, b)).map((b) => ({ lf, b })));
  const sources = new Set(newBoxes.map(({ b }) => b.source).filter((x) => !!x));
  let removed = 0;
  for (const lf of labels.labeledFrames) {
    const before = lf.bboxes.length;
    // `source` (not match_iou) marks an earlier run: the project's own saves
    // write SLP 2.x, which keeps a box's source but drops its metadata.
    lf.bboxes = lf.bboxes.filter((b) => !b.isPredicted || (!opts.replacePredicted && !(b.source && sources.has(b.source))));
    removed += before - lf.bboxes.length;
  }

  let added = 0;
  let linked = 0;
  for (const { lf: dlf, b } of newBoxes) {
    const video = videoFor(dlf.video);
    if (!video) continue;
    let lf = labels.find({ video, frameIdx: dlf.frameIdx })[0];
    if (!lf) {
      lf = new LabeledFrame({ video, frameIdx: dlf.frameIdx });
      labels.append(lf);
    }
    let instance: Instance | null = null;
    if (b.instance) {
      const idx = dlf.instances.indexOf(b.instance);
      const candidate = idx >= 0 ? lf.instances[idx] : undefined;
      if (candidate && !(candidate instanceof PredictedInstance) && candidate.points.length === b.instance.points.length) instance = candidate;
    }
    const box = new PredictedBoundingBox({
      x1: b.x1,
      y1: b.y1,
      x2: b.x2,
      y2: b.y2,
      angle: b.angle,
      score: (b as PredictedBoundingBox).score,
      category: b.category,
      name: b.name,
      source: b.source,
      metadata: { ...(b.metadata ?? {}) },
      instance,
    });
    lf.bboxes.push(box);
    added++;
    if (instance) linked++;
  }
  labels.labeledFrames = labels.labeledFrames.filter(frameHasContent);
  // The detector's class joins the project's categories (Labels ▸ Box Categories).
  for (const name of new Set(newBoxes.map(({ b }) => b.category).filter((c) => !!c))) {
    if (!labels.categories.some((c) => c.name === name)) labels.categories = [...labels.categories, new Category({ name })];
  }
  return { added, linked, removed };
}

/**
 * Add the boxes from a `sleap-nn detect-boxes` run (Predict ▸ Detect Boxes…)
 * to the project: see `mergeDetectedBboxes`. Params: `detected` (the loaded
 * output labels), `replacePredicted`, `detectorId` (the boxes' `source`: the
 * detector folder's name, sleap-nn's default). One undo step.
 */
export const AddDetectedBboxes: Command = {
  name: "AddDetectedBboxes",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    const detected = params?.detected as import("@talmolab/sleap-io.js").Labels | undefined;
    if (!labels || !detected) return;
    const snapshot = ctx.takeAllFramesSnapshot("AddDetectedBboxes");
    const { added, linked } = mergeDetectedBboxes(labels, detected, {
      replacePredicted: params?.replacePredicted === true,
      detectorId: typeof params?.detectorId === "string" ? params.detectorId : null,
    });
    if (added === 0) {
      toast.info("The detector added no boxes (none scored above the threshold).");
      return;
    }
    labels.reindex();
    ctx.pushUndoSnapshot(snapshot);
    ctx.state.set("selectedBboxIdx", null);
    const { video, frameIdx } = ctx.state;
    touched(ctx, video ? labels.find({ video, frameIdx })[0] ?? null : null);
    toast.success(`Added ${added} detected box${added === 1 ? "" : "es"}, ${linked} linked to labeled poses`);
  },
};

// ── Box categories (#659) ─────────────────────────────────────────

/** The catalog entry named `name`, added (with the next palette color) when missing. */
function ensureCategory(labels: Labels, name: string): Category {
  const found = labels.categories.find((c) => c.name === name);
  if (found) return found;
  const entry = new Category({ name, metadata: { [CATEGORY_COLOR_KEY]: newCategoryColor(labels, name) } });
  labels.categories = [...labels.categories, entry];
  return entry;
}

/** Category edits change the canvas and the project; refresh both. */
function categoriesTouched(ctx: CommandContext): void {
  ctx.state.bumpOverlayVersion();
  ctx.state.markChanged();
}

/** Add a category to the project's list. Params: `name`, optional `color` (`#rrggbb`). One undo step. */
export const AddBoxCategory: Command = {
  name: "AddBoxCategory",
  topics: [UpdateTopic.Labels],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    const name = String(params?.name ?? "").trim();
    if (!labels || !name || labels.categories.some((c) => c.name === name)) return;
    const snapshot = ctx.takeSnapshot("AddBoxCategory");
    collapseRepeatedCategories(labels);
    const entry = ensureCategory(labels, name);
    if (typeof params?.color === "string") entry.metadata = { ...entry.metadata, [CATEGORY_COLOR_KEY]: params.color };
    ctx.pushUndoSnapshot(snapshot);
    categoriesTouched(ctx);
  },
};

/**
 * Rename a category: the list entry and every box (and instance) that names it.
 * Renaming to a category that already exists merges the two. Params: `from`,
 * `to`. One undo step.
 */
export const RenameBoxCategory: Command = {
  name: "RenameBoxCategory",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    const from = String(params?.from ?? "");
    const to = String(params?.to ?? "").trim();
    if (!labels || !from || !to || from === to) return;
    const snapshot = ctx.takeAllFramesSnapshot("RenameBoxCategory");
    collapseRepeatedCategories(labels);
    const merging = labels.categories.some((c) => c.name === to) && labels.categories.some((c) => c.name === from);
    let n = 0;
    for (const lf of labels.labeledFrames) {
      for (const b of lf.bboxes) if (b.category === from) { b.category = to; n++; }
      for (const inst of lf.instances) {
        const holder = inst as unknown as { category?: string };
        if (holder.category === from) holder.category = to;
      }
    }
    if (merging) {
      labels.categories = labels.categories.filter((c) => c.name !== from);
    } else {
      const entry = labels.categories.find((c) => c.name === from);
      if (entry) entry.name = to;
      else ensureCategory(labels, to);
    }
    ctx.pushUndoSnapshot(snapshot);
    categoriesTouched(ctx);
    if (ctx.state.defaultBboxCategory === from) ctx.state.set("defaultBboxCategory", to);
    // The brush's category is the same choice (lib/newCategory.ts).
    if (ctx.state.maskCategory === from) ctx.state.set("maskCategory", to);
    toast.success(merging ? `Merged "${from}" into "${to}" (${n} box${n === 1 ? "" : "es"})` : `Renamed "${from}" to "${to}"`);
  },
};

/** Set a category's color. Params: `name`, `color` (`#rrggbb`). One undo step. */
export const SetBoxCategoryColor: Command = {
  name: "SetBoxCategoryColor",
  topics: [UpdateTopic.Labels],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    const name = String(params?.name ?? "");
    const color = String(params?.color ?? "");
    if (!labels || !name || !/^#[0-9a-f]{6}$/i.test(color)) return;
    const snapshot = ctx.takeSnapshot("SetBoxCategoryColor");
    collapseRepeatedCategories(labels);
    const entry = ensureCategory(labels, name);
    entry.metadata = { ...entry.metadata, [CATEGORY_COLOR_KEY]: color };
    ctx.pushUndoSnapshot(snapshot);
    categoriesTouched(ctx);
  },
};

/**
 * Mark the category whose boxes are ignore regions (or none, `name: null`).
 * At most one category is the ignore category. One undo step.
 */
export const SetIgnoreBoxCategory: Command = {
  name: "SetIgnoreBoxCategory",
  topics: [UpdateTopic.Labels],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    if (!labels) return;
    const name = typeof params?.name === "string" && params.name ? params.name : null;
    const snapshot = ctx.takeSnapshot("SetIgnoreBoxCategory");
    collapseRepeatedCategories(labels);
    if (name) ensureCategory(labels, name);
    for (const c of labels.categories) {
      const { [CATEGORY_IGNORE_KEY]: _drop, ...rest } = c.metadata ?? {};
      void _drop;
      c.metadata = c.name === name ? { ...rest, [CATEGORY_IGNORE_KEY]: "true" } : rest;
    }
    ctx.pushUndoSnapshot(snapshot);
    categoriesTouched(ctx);
  },
};

/**
 * Remove a category from the list; with `clearBoxes`, boxes that name it lose
 * their category. Params: `name`, `clearBoxes`. One undo step.
 */
export const RemoveBoxCategory: Command = {
  name: "RemoveBoxCategory",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels } = ctx.state;
    const name = String(params?.name ?? "");
    if (!labels || !name) return;
    const snapshot = ctx.takeAllFramesSnapshot("RemoveBoxCategory");
    collapseRepeatedCategories(labels);
    labels.categories = labels.categories.filter((c) => c.name !== name);
    if (params?.clearBoxes === true) {
      for (const lf of labels.labeledFrames) for (const b of lf.bboxes) if (b.category === name) b.category = "";
    }
    ctx.pushUndoSnapshot(snapshot);
    categoriesTouched(ctx);
    if (ctx.state.defaultBboxCategory === name) ctx.state.set("defaultBboxCategory", null);
    if (ctx.state.maskCategory === name) ctx.state.set("maskCategory", "");
  },
};

/** Command names that only edit the current frame (for the incremental autosave). */
export const BBOX_FRAME_COMMANDS = [
  AddBbox.name,
  SetBboxGeometry.name,
  DeleteBbox.name,
  SetBboxProps.name,
  AcceptBbox.name,
  AcceptFrameBboxes.name,
];
