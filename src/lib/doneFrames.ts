/**
 * Per-target "done" frames.
 *
 * A project can label several targets: skeletons (a mouse, a pellet) and box
 * categories. A frame-wide negative mark (`isNegative`) can't say "this frame
 * is complete for the mouse but nobody labeled the pellet yet", so a model of
 * one target couldn't tell a frame with no pellet from a frame where the
 * pellet wasn't labeled. A frame's "done for" marks list the targets it is
 * complete for: every instance (or box) of that target on it is labeled, and
 * none means the target isn't there (the per-target version of a negative
 * frame).
 *
 * Stored in the frame's own metadata (`LabeledFrame.metadata`, SLP format 3.0
 * `/frames/metadata`) under {@link DONE_FOR_KEY}, as a JSON string:
 * `{"skeletons":["mouse"],"categories":["pellet"]}` (names can hold any
 * character, commas included). Skeletons and categories are kept apart, so a
 * skeleton and a box category may share a name. Python reads it with
 * `json.loads(frame.metadata["sleap_app.done_for"])`.
 *
 * Training rule (see {@link labelsForSkeleton} in multiSkeletonInference.ts and
 * {@link labelsForBoxDetector}): a model of one target trains only on frames
 * done for it, once any frame of the project is marked done for it. Before
 * that, today's rule stands (frames holding at least one of its labels).
 *
 * Pure (no store / Tauri imports).
 */
import { LabeledFrame, Labels, PredictedInstance, type Skeleton } from "@talmolab/sleap-io.js";
import { copyMetadata, copySourceMark } from "@/lib/slpFormat";
import { ignoreCategory, projectCategories } from "@/lib/boxCategories";

/** The frame metadata key holding a frame's done-for marks (app-owned). */
export const DONE_FOR_KEY = "sleap_app.done_for";

export type DoneTargetKind = "skeleton" | "category";

/** A labeling target: a skeleton or a box category, by name. */
export interface DoneTarget {
  kind: DoneTargetKind;
  name: string;
}

/** A frame's done-for marks. */
export interface DoneMarks {
  skeletons: string[];
  categories: string[];
}

type FrameMeta = { metadata?: Record<string, unknown> | null };

const listOf = (marks: DoneMarks, kind: DoneTargetKind) =>
  kind === "skeleton" ? marks.skeletons : marks.categories;

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === "string" && s.length > 0))] : [];

/** A frame's marks (empty when it has none or the value can't be read). */
export function readDoneMarks(lf: FrameMeta | null | undefined): DoneMarks {
  const raw = lf?.metadata?.[DONE_FOR_KEY];
  if (typeof raw !== "string" || raw === "") return { skeletons: [], categories: [] };
  try {
    const parsed = JSON.parse(raw) as { skeletons?: unknown; categories?: unknown } | null;
    if (!parsed || typeof parsed !== "object") return { skeletons: [], categories: [] };
    return { skeletons: strings(parsed.skeletons), categories: strings(parsed.categories) };
  } catch {
    return { skeletons: [], categories: [] };
  }
}

/** Whether the frame has any done-for mark. */
export function hasDoneMarks(lf: FrameMeta | null | undefined): boolean {
  const m = readDoneMarks(lf);
  return m.skeletons.length > 0 || m.categories.length > 0;
}

/** Whether the frame is marked done for `target`. */
export function isDoneFor(lf: FrameMeta | null | undefined, target: DoneTarget): boolean {
  return listOf(readDoneMarks(lf), target.kind).includes(target.name);
}

/**
 * Write `marks` onto the frame, dropping the key when there are none (so a
 * frame that only held marks can be pruned). Other metadata is kept. Assigns a
 * new metadata object (undo snapshots hold the old one).
 */
export function writeDoneMarks(lf: { metadata: Record<string, string | number | boolean> }, marks: DoneMarks): void {
  const { [DONE_FOR_KEY]: _old, ...rest } = lf.metadata ?? {};
  void _old;
  const skeletons = [...new Set(marks.skeletons)];
  const categories = [...new Set(marks.categories)];
  lf.metadata =
    skeletons.length > 0 || categories.length > 0
      ? { ...rest, [DONE_FOR_KEY]: JSON.stringify({ skeletons, categories }) }
      : rest;
}

/** Mark (or unmark) the frame done for `target`. Returns whether it changed. */
export function setDoneFor(
  lf: { metadata: Record<string, string | number | boolean> },
  target: DoneTarget,
  done: boolean,
): boolean {
  const marks = readDoneMarks(lf);
  const list = listOf(marks, target.kind);
  const has = list.includes(target.name);
  if (has === done) return false;
  const next = done ? [...list, target.name] : list.filter((n) => n !== target.name);
  writeDoneMarks(lf, target.kind === "skeleton" ? { ...marks, skeletons: next } : { ...marks, categories: next });
  return true;
}

/** A skeleton's target name: its trimmed name, or null when it has none. */
export function skeletonTargetName(sk: Pick<Skeleton, "name"> | null | undefined): string | null {
  const name = sk?.name?.trim();
  return name ? name : null;
}

/**
 * The project's targets: its named skeletons (one per name), then its box
 * categories other than the ignore-region one.
 */
export function projectTargets(labels: Labels | null | undefined): DoneTarget[] {
  if (!labels) return [];
  const out: DoneTarget[] = [];
  const seen = new Set<string>();
  for (const sk of labels.skeletons ?? []) {
    const name = skeletonTargetName(sk);
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push({ kind: "skeleton", name });
    }
  }
  const ignore = ignoreCategory(labels);
  for (const name of projectCategories(labels)) {
    if (name !== ignore) out.push({ kind: "category", name });
  }
  return out;
}

/** Whether the project has more than one target (the done-for marks only show then). */
export function isMultiTarget(labels: Labels | null | undefined): boolean {
  return projectTargets(labels).length > 1;
}

/** A stable string for a target (`skeleton:mouse`), for keys and sets. */
export function targetKey(t: DoneTarget): string {
  return `${t.kind}:${t.name}`;
}

/** The targets any frame of the project is marked done for (by {@link targetKey}). */
export function markedTargets(labels: { labeledFrames: readonly FrameMeta[] } | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const lf of labels?.labeledFrames ?? []) {
    const m = readDoneMarks(lf);
    for (const n of m.skeletons) out.add(targetKey({ kind: "skeleton", name: n }));
    for (const n of m.categories) out.add(targetKey({ kind: "category", name: n }));
  }
  return out;
}

/** Whether any frame of the project is marked done for `target`. */
export function hasMarksFor(
  labels: { labeledFrames: readonly FrameMeta[] } | null | undefined,
  target: DoneTarget,
): boolean {
  return (labels?.labeledFrames ?? []).some((lf) => isDoneFor(lf, target));
}

/**
 * Rename a target in every frame's marks (a renamed skeleton or category).
 * Renaming onto a name a frame already has merges the two. Returns how many
 * frames changed.
 */
export function renameDoneTarget(
  labels: { labeledFrames: readonly LabeledFrame[] },
  kind: DoneTargetKind,
  from: string,
  to: string,
): number {
  if (!from || !to || from === to) return 0;
  let n = 0;
  for (const lf of labels.labeledFrames) {
    const marks = readDoneMarks(lf);
    const list = listOf(marks, kind);
    if (!list.includes(from)) continue;
    const next = [...new Set(list.map((x) => (x === from ? to : x)))];
    writeDoneMarks(lf, kind === "skeleton" ? { ...marks, skeletons: next } : { ...marks, categories: next });
    n++;
  }
  return n;
}

/**
 * Drop marks naming a target the project no longer has (a removed skeleton
 * or category). A frame left with no marks loses the key. Returns how many
 * frames changed.
 */
export function pruneDoneMarks(labels: Labels): number {
  const skeletons = new Set(labels.skeletons.map(skeletonTargetName).filter((n): n is string => !!n));
  const categories = new Set(projectCategories(labels));
  let n = 0;
  for (const lf of labels.labeledFrames) {
    const marks = readDoneMarks(lf);
    if (marks.skeletons.length === 0 && marks.categories.length === 0) continue;
    const next = {
      skeletons: marks.skeletons.filter((s) => skeletons.has(s)),
      categories: marks.categories.filter((c) => categories.has(c)),
    };
    if (next.skeletons.length === marks.skeletons.length && next.categories.length === marks.categories.length) continue;
    writeDoneMarks(lf, next);
    n++;
  }
  return n;
}

/** Done-for counts of one target over a project. */
export interface TargetDoneSummary {
  /** Frames marked done for the target. */
  done: number;
  /** Of those, frames with none of it (the per-target negatives). */
  doneEmpty: number;
  /** Frames with a user label of the target that aren't marked done. */
  labeledNotDone: number;
}

/** How many frames are done for `target` (and how many labeled ones aren't). */
export function targetDoneSummary(labels: Labels | null | undefined, target: DoneTarget): TargetDoneSummary {
  const out: TargetDoneSummary = { done: 0, doneEmpty: 0, labeledNotDone: 0 };
  for (const lf of labels?.labeledFrames ?? []) {
    const has = frameHasUserLabelOf(lf, target);
    if (isDoneFor(lf, target)) {
      out.done++;
      if (!has) out.doneEmpty++;
    } else if (has) {
      out.labeledNotDone++;
    }
  }
  return out;
}

/** Whether the frame holds a user instance of the skeleton named, or a user box of the category. */
export function frameHasUserLabelOf(lf: LabeledFrame, target: DoneTarget): boolean {
  if (target.kind === "skeleton") {
    return lf.userInstances.some((i) => skeletonTargetName(i.skeleton) === target.name);
  }
  return lf.bboxes.some((b) => !b.isPredicted && b.category === target.name);
}

// ── Training copies ────────────────────────────────────────────────────────

/**
 * Which of a skeleton's frames a training copy keeps, given the frame's
 * instances of that skeleton (`instances`, user and predicted):
 *  - "keep": as today;
 *  - "negative": done for the skeleton but none of it is labeled, so the copy
 *    holds it as a negative (background) frame for this skeleton;
 *  - "drop": left out.
 *
 * `marked` says whether the project has marks for the skeleton at all: without
 * any, today's rule stands (frames with one of its instances, or a negative
 * frame).
 */
export function skeletonFrameRule(
  lf: Pick<LabeledFrame, "isNegative"> & FrameMeta,
  instances: readonly object[],
  skeletonName: string | null,
  marked: boolean,
): "keep" | "negative" | "drop" {
  if (lf.isNegative) return "keep";
  if (!marked || !skeletonName) return instances.length > 0 ? "keep" : "drop";
  if (!isDoneFor(lf, { kind: "skeleton", name: skeletonName })) return "drop";
  const user = instances.filter((i) => !(i instanceof PredictedInstance)).length;
  return user > 0 ? "keep" : "negative";
}

/**
 * A detector's training copy, or null when its frames need no filtering (no
 * frame is marked done for any of its classes: today's rule).
 *
 * `classes` are the detector's classes (its fixed ones, or the drawn boxes'
 * categories). A frame is kept when it is a negative frame, or is done for
 * every class that has marks: a frame done for the pellet but not the cup
 * could hide an unboxed cup. A kept frame with no user box and no user pose
 * becomes a negative frame. Videos, tracks, suggestions, skeletons and the
 * category list are shared.
 */
export function labelsForBoxDetector(labels: Labels, classes: readonly string[]): Labels | null {
  const marked = markedTargets(labels);
  const markedClasses = classes.filter((c) => marked.has(targetKey({ kind: "category", name: c })));
  if (markedClasses.length === 0) return null;
  const frames: LabeledFrame[] = [];
  for (const lf of labels.labeledFrames) {
    const keep =
      lf.isNegative || markedClasses.every((c) => isDoneFor(lf, { kind: "category", name: c }));
    if (!keep) continue;
    const userBoxes = lf.bboxes.some((b) => !b.isPredicted);
    const frame = new LabeledFrame({
      video: lf.video,
      frameIdx: lf.frameIdx,
      instances: lf.instances,
      isNegative: lf.isNegative || (!userBoxes && lf.userInstances.length === 0),
      centroids: lf.centroids,
      bboxes: lf.bboxes,
      masks: lf.masks,
      labelImages: lf.labelImages,
      rois: lf.rois,
    });
    copyMetadata(lf, frame);
    copySourceMark(lf, frame);
    frames.push(frame);
  }
  return new Labels({
    videos: labels.videos,
    skeletons: labels.skeletons,
    tracks: labels.tracks,
    suggestions: labels.suggestions,
    labeledFrames: frames,
    categories: labels.categories,
  });
}
