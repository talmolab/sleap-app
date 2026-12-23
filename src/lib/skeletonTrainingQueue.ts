/**
 * Training a project with several targets: skeletons (a mouse pose skeleton,
 * a 1-node pellet skeleton) and the drawn boxes (a pellet box detector).
 * sleap-nn trains one target per model, so one Train action queues one run
 * per ticked target ("row"), in the order the user set (not saved). Each row
 * has its own settings (Task, Approach, Identity, configs, hyperparameters;
 * `trainingStore.skeletonSettings`, keyed by the row's tag), and each run
 * trains on a copy of the project with only that target's labels
 * (`trainingCopyForTarget`); its run name and monitor labels carry the
 * target's name so the models and the queue say which target they are for.
 *
 * A box row learns the drawn boxes' categories (all of them, or a subset the
 * user picks: sleap-nn's fixed `categories`, so boxes of other categories are
 * skipped).
 *
 * A skeleton row can add a Re-ID run (sleap-nn's `embedding` model, an
 * appearance vector per animal crop): a sub-row of its own (`reidFor` = the
 * row's tag, tag `<tag>.reid`) with its own settings, trained on the same
 * copy right BEFORE its row's run, so that run's post-training predictions
 * can be tracked by appearance with it (`reidTrackArgs`). Identity models
 * (Top-Down + ID, ...) need no extra run: they are the row's own Identity.
 */

import type { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { getConfigSlots, type ModelProgress, type ModelType, type TrainingConfig } from "@/stores/trainingStore";
import { exportableSkeletons } from "@/lib/exportSkeletonChoice";
import { skeletonFileTag, skeletonLabel } from "@/lib/multiSkeletonInference";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";
import { TRAINING_MODEL_TYPE_LABELS, pipelineForModelType } from "@/lib/models/pipelines";
import { boxTargetCounts, boxTargetClasses } from "@/lib/targetTrainingCopy";

/** What a queue row trains: a skeleton's poses, or the drawn boxes (a detector). */
export type TargetKind = "skeleton" | "boxes";

/** The box row's name and tag (a skeleton of that name gets `boxes_2`, see `buildTargetTrainingQueue`). */
export const BOX_TARGET_NAME = "Boxes";
export const BOX_TARGET_TAG = "boxes";

/** One target's run in a queue (what `startTraining` gets as `targetRun`). */
export interface TargetRun {
  kind: TargetKind;
  /** The skeleton of a skeleton row; null for the box row. */
  skeleton: Skeleton | null;
  /**
   * The box row's classes (sleap-nn's fixed `categories`); null for a
   * skeleton row, or for a box row that learns every drawn category.
   */
  categories: string[] | null;
  /** Display name (`mouse`, `Boxes`, or `Skeleton 2` when unnamed). */
  name: string;
  /** Filename-safe tag for run names (`mouse`, `boxes`, `Skeleton_2`). */
  tag: string;
  /** Position in the queue (0-based) and the queue's length. */
  index: number;
  total: number;
  /** This target's own settings; absent: the panel's (one shared set). */
  config?: TrainingConfig;
  /** A Re-ID run: the tag of the row it is for (it trains on that row's copy). */
  reidFor?: string;
  /**
   * A pose run whose target has a Re-ID run: that run's trained model folder,
   * filled by the queue once it is trained (its predictions are then tracked
   * with it); null when it didn't train.
   */
  reidModelDir?: string | null;
}

/** A target the Training panel can queue, with why it can't train (if so). */
export interface TargetQueueEntry {
  kind: TargetKind;
  /** The skeleton of a skeleton row; null for the box row. */
  skeleton: Skeleton | null;
  name: string;
  tag: string;
  /** The skeleton's node count (0 for the box row). */
  nodeCount: number;
  /** The model type this target trains with. */
  modelType: string;
  /** "Poses · Top-Down + ID": its Task and Approach (lib/models/pipelines.ts). */
  pipelineLabel: string;
  /** Box row: the classes the drawn boxes give (first seen, minus the ignore category); [] for a skeleton row. */
  classes: string[];
  /** Box row: the classes picked (null = all); null for a skeleton row. */
  categories: string[] | null;
  /** User instances (box row: drawn boxes of its classes), and the frames holding them. */
  userInstances: number;
  userFrames: number;
  /** Why this target can't train with its model type, or null. */
  problem: string | null;
  /** A fit worth a second look (a 1-node skeleton with a model that needs a body), or null. */
  warning: string | null;
  /** A Re-ID sub-row: the tag of the row it is for (it is ticked with that row); absent otherwise. */
  reidFor?: string;
  /** A skeleton row: whether it has a Re-ID run (its sub-row follows it). */
  reid?: boolean;
}

/** @deprecated The old name of {@link TargetQueueEntry} (kept for branches still using it). */
export type SkeletonQueueEntry = TargetQueueEntry;

/** What one target trains with, as far as the queue's checks go. */
export interface SkeletonEntrySettings {
  modelType: string;
  /** Its box models read drawn boxes (`bbox_source: bboxes`), which belong to no skeleton. */
  drawnBoxes?: boolean;
  /** Box row: the classes picked (null/absent = all). */
  categories?: string[] | null;
  /** Skeleton row: it also trains a Re-ID model (a sub-row with its own settings, `reidTagFor`). */
  reid?: boolean;
  /** Re-ID sub-row: its objective learns from tracks (every Positives scope but augmented views). */
  needsTracks?: boolean;
}

/** The settings tag of a row's Re-ID run (`mouse.reid`; a skeleton tag has no "."). */
export function reidTagFor(tag: string): string {
  return `${tag}.reid`;
}

/** Whether `tag` is a Re-ID run's settings tag. */
export function isReidTag(tag: string): boolean {
  return tag.endsWith(".reid");
}

/** The row a queue entry is ticked with: itself, or a Re-ID sub-row's row. */
export function pickTagOf(e: Pick<TargetQueueEntry, "tag" | "reidFor">): string {
  return e.reidFor ?? e.tag;
}

/** A Re-ID run's name: "mouse · Re-ID". */
export function reidRunName(name: string): string {
  return `${name} · Re-ID`;
}

const TASK_LABELS: Record<string, string> = { poses: "Poses", boxes: "Boxes", masks: "Masks", embeddings: "Embeddings" };

/** "Poses · Top-Down + ID": a model type's Task and Approach (+ Identity), from the registry. */
export function targetPipelineLabel(modelType: string): string {
  const p = pipelineForModelType(modelType as ModelType);
  if (!p) return modelType;
  return `${TASK_LABELS[p.task] ?? p.task} · ${p.label}`;
}

/** Model type names as the Training panel lists them. */
export { TRAINING_MODEL_TYPE_LABELS };

export function trainingModelTypeLabel(modelType: string): string {
  return TRAINING_MODEL_TYPE_LABELS[modelType as ModelType] ?? modelType;
}

/** How many models a skeleton of this model type trains (Top-Down: 2). */
export function modelCountFor(modelType: string): number {
  return getConfigSlots(modelType as ModelType).length;
}

/** Model types whose heads need skeleton edges (Part Affinity Fields). */
const NEEDS_EDGES = new Set(["bottom_up", "bottom_up_id"]);
/** Model types that learn identities from tracks. */
const NEEDS_TRACKS = new Set(["top_down_id", "bottom_up_id", "top_down_bbox_id"]);
/** Box models: per skeleton they train on boxes around its poses. */
const BOX_TYPES = new Set(["bbox", "top_down_bbox", "top_down_bbox_id"]);
/** Model types that crop or box an animal's body: little use on a 1-node skeleton. */
const NEEDS_BODY = new Set(["top_down", "top_down_id", ...BOX_TYPES]);

/**
 * The skeletons a multi-skeleton project can train, in project order (one per
 * structurally distinct skeleton in use), with their user-labeled counts and
 * whether each one's model type fits it. `settings`: one model type for all,
 * or each skeleton's own (by tag). `drawnBoxesProblem`: a skeleton's box model
 * may not read drawn boxes (several skeletons: they belong to none of them).
 */
export function buildSkeletonTrainingQueue(
  labels: Pick<Labels, "labeledFrames" | "skeletons">,
  settings: string | ((tag: string) => SkeletonEntrySettings),
  drawnBoxesProblem = true,
): TargetQueueEntry[] {
  return exportableSkeletons(labels).flatMap((skeleton): TargetQueueEntry[] => {
    let userInstances = 0;
    let userFrames = 0;
    let tracked = 0;
    for (const lf of labels.labeledFrames) {
      let here = 0;
      for (const inst of lf.userInstances) {
        if (!sameSkeletonStructure(inst.skeleton, skeleton)) continue;
        here++;
        if (inst.track) tracked++;
      }
      userInstances += here;
      if (here > 0) userFrames++;
    }
    const name = skeletonLabel(skeleton, labels.skeletons);
    const tag = skeletonFileTag(name);
    const own = typeof settings === "string" ? { modelType: settings } : settings(tag);
    const modelType = own.modelType;
    const nodeCount = skeleton.nodes.length;
    let problem: string | null = null;
    if (drawnBoxesProblem && BOX_TYPES.has(modelType) && own.drawnBoxes) {
      problem = "Drawn boxes belong to no skeleton: set Training boxes to boxes around poses.";
    } else if (userInstances === 0) {
      problem = "No user-labeled instances.";
    } else if (NEEDS_EDGES.has(modelType) && skeleton.edges.length === 0) {
      problem = "Bottom-up needs skeleton edges; this skeleton has none.";
    } else if (NEEDS_TRACKS.has(modelType) && tracked === 0) {
      problem = "ID models need tracked instances; none of this skeleton's are.";
    }
    const warning = problem
      ? null
      : nodeCount === 1 && NEEDS_BODY.has(modelType)
        ? `${trainingModelTypeLabel(modelType)} crops or boxes each animal's body; a 1-node skeleton has none. Centroid Only predicts its point.`
        : nodeCount > 1 && modelType === "centroid"
          ? `Centroid Only predicts one point per animal, not its ${nodeCount} nodes; the Inference panel runs it only for 1-node skeletons.`
          : null;
    // A Re-ID run of its own only beside a pose model (an Embeddings row is one).
    const reid = !!own.reid && pipelineForModelType(modelType as ModelType)?.task !== "embeddings";
    const row: TargetQueueEntry = {
      kind: "skeleton" as const,
      skeleton,
      name,
      tag,
      nodeCount,
      modelType,
      pipelineLabel: targetPipelineLabel(modelType),
      classes: [],
      categories: null,
      userInstances,
      userFrames,
      problem,
      warning,
      reid,
    };
    if (!reid) return [row];
    const reidTag = reidTagFor(tag);
    const reidOwn = typeof settings === "string" ? { modelType: "embedding" } : settings(reidTag);
    const reidType = reidOwn.modelType;
    const reidProblem =
      pipelineForModelType(reidType as ModelType)?.task !== "embeddings"
        ? `A Re-ID run trains a Re-ID Embedding model, not ${trainingModelTypeLabel(reidType)}.`
        : userInstances === 0
          ? "No user-labeled instances."
          : (reidOwn.needsTracks ?? true) && tracked === 0
            ? "Re-ID learns from tracks; none of this skeleton's instances are tracked (or set Positives to augmented views)."
            : null;
    return [
      row,
      {
        kind: "skeleton" as const,
        skeleton,
        name: reidRunName(name),
        tag: reidTag,
        nodeCount,
        modelType: reidType,
        pipelineLabel: targetPipelineLabel(reidType),
        classes: [],
        categories: null,
        userInstances,
        userFrames,
        problem: reidProblem,
        warning: null,
        reidFor: tag,
      },
    ];
  });
}

/**
 * The box row: the drawn boxes as a target of their own (a detector), when
 * the project has drawn boxes outside the ignore category; else null.
 * `tag` is the row's tag (`boxes`, or `boxes_2` beside a skeleton tagged so).
 */
export function buildBoxTargetEntry(
  labels: Labels,
  own: SkeletonEntrySettings,
  tag: string = BOX_TARGET_TAG,
): TargetQueueEntry | null {
  const classes = boxTargetClasses(labels);
  if (classes.length === 0) return null;
  // A picked class no box has any more drops out; none left = all.
  const kept = own.categories?.filter((c) => classes.includes(c)) ?? null;
  const categories = kept && kept.length > 0 && kept.length < classes.length ? kept : null;
  const { boxes, frames } = boxTargetCounts(labels, categories ?? classes);
  const modelType = own.modelType;
  const task = pipelineForModelType(modelType as ModelType)?.task;
  const problem =
    task !== "boxes"
      ? `The box row trains a box detector, not ${trainingModelTypeLabel(modelType)}.`
      : boxes === 0
        ? "No drawn boxes of the picked categories."
        : null;
  return {
    kind: "boxes",
    skeleton: null,
    name: BOX_TARGET_NAME,
    tag,
    nodeCount: 0,
    modelType,
    pipelineLabel: targetPipelineLabel(modelType),
    classes,
    categories,
    userInstances: boxes,
    userFrames: frames,
    problem,
    warning: null,
  };
}

/**
 * Every target a project can train, in project order: one row per skeleton
 * in use, then the box row (when there are drawn boxes). With one skeleton,
 * its box models may read the drawn boxes (they can only be its animals').
 */
export function buildTargetTrainingQueue(
  labels: Labels,
  settings: (tag: string) => SkeletonEntrySettings,
): TargetQueueEntry[] {
  const skeletonRows = exportableSkeletons(labels).length;
  const rows = buildSkeletonTrainingQueue(labels, settings, skeletonRows > 1);
  const tags = new Set(rows.map((r) => r.tag));
  let tag = BOX_TARGET_TAG;
  for (let n = 2; tags.has(tag); n++) tag = `${BOX_TARGET_TAG}_${n}`;
  const box = buildBoxTargetEntry(labels, settings(tag), tag);
  return box ? [...rows, box] : rows;
}

/**
 * Whether the Training panel trains by rows: several skeletons in use, or one
 * skeleton with user instances next to drawn boxes (a box row of its own).
 */
export function hasSeveralTargets(entries: readonly TargetQueueEntry[]): boolean {
  const skeletons = entries.filter((e) => e.kind === "skeleton" && !e.reidFor);
  return skeletons.length > 1 || (entries.some((e) => e.kind === "boxes") && skeletons.some((e) => e.userInstances > 0));
}

/**
 * The queue's runs for the picked entries, in the given order, each with
 * its own settings when `configFor` gives them. A Re-ID run trains right
 * before its row's run (whose predictions it then tracks), wherever its
 * sub-row is listed.
 */
export function targetRunsFor(
  entries: readonly TargetQueueEntry[],
  configFor?: (tag: string) => TrainingConfig | undefined,
): TargetRun[] {
  const reidOf = new Map(entries.filter((e) => e.reidFor).map((e) => [e.reidFor!, e]));
  const ordered: TargetQueueEntry[] = [];
  for (const e of entries) {
    if (e.reidFor && entries.some((r) => r.tag === e.reidFor)) continue; // placed before its row
    const reid = reidOf.get(e.tag);
    if (reid) ordered.push(reid);
    ordered.push(e);
  }
  return ordered.map((e, index) => ({
    kind: e.kind,
    skeleton: e.skeleton,
    categories: e.kind === "boxes" ? e.categories : null,
    name: e.name,
    tag: e.tag,
    index,
    total: ordered.length,
    ...(configFor?.(e.tag) ? { config: configFor(e.tag) } : {}),
    ...(e.reidFor ? { reidFor: e.reidFor } : {}),
  }));
}

/**
 * `entries` (rows in training order) with each Re-ID sub-row right under its
 * row: the sub-rows aren't in the saved order (they move with their row).
 */
export function withReidRowsUnderTheirRows<T extends { tag: string; reidFor?: string }>(entries: readonly T[]): T[] {
  const rows = entries.filter((e) => !e.reidFor);
  const subs = entries.filter((e) => e.reidFor);
  const out: T[] = [];
  for (const r of rows) {
    out.push(r);
    out.push(...subs.filter((s) => s.reidFor === r.tag));
  }
  // A sub-row whose row isn't listed: last.
  out.push(...subs.filter((s) => !rows.some((r) => r.tag === s.reidFor)));
  return out;
}

/** `entries` in training order (`order`: tags, top first; unknown ones last, in project order). */
export function orderedEntries<T extends { tag: string }>(entries: readonly T[], order: readonly string[]): T[] {
  const pos = (t: string) => {
    const i = order.indexOf(t);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) => pos(a.e.tag) - pos(b.e.tag) || a.i - b.i)
    .map(({ e }) => e);
}

/** `order` with `tag` moved one place up (-1) or down (+1). */
export function moveInOrder(order: readonly string[], tag: string, by: -1 | 1): string[] {
  const i = order.indexOf(tag);
  const j = i + by;
  if (i < 0 || j < 0 || j >= order.length) return [...order];
  const next = [...order];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

/**
 * A per-skeleton run name. The default `<timestamp>.<model>.n=<frames>` gets
 * the skeleton after the timestamp (`<timestamp>.pellet.centroid.n=12`), so
 * runs sort by time and read by skeleton; a name the user typed gets it as a
 * suffix (`myrun.pellet`), so two skeletons never share a folder.
 */
export function skeletonRunName(base: string, tag: string, userTyped: boolean): string {
  if (userTyped) return `${base}.${tag}`;
  const dot = base.indexOf(".");
  return dot < 0 ? `${base}.${tag}` : `${base.slice(0, dot)}.${tag}${base.slice(dot)}`;
}

/**
 * The anchor part for this skeleton's run: kept when the skeleton has that
 * node, else null (sleap-nn then centers on the instance's midpoint) — e.g. a
 * mouse "thorax" anchor on a 1-node pellet skeleton.
 */
export function anchorPartForSkeleton(anchorPart: string | null, skeleton: Skeleton | null): string | null {
  if (anchorPart === null || !skeleton) return null;
  return skeleton.nodeNames.includes(anchorPart) ? anchorPart : null;
}

/** "mouse · Centroid" — the monitor label of one model of a skeleton's run. */
export function skeletonModelLabel(run: Pick<TargetRun, "name"> | null | undefined, stage: string): string {
  return run ? `${run.name} · ${stage}` : stage;
}

export type SkeletonQueueRunStatus = "pending" | "running" | "completed" | "failed" | "skipped";

/** One skeleton's run in the queue, and what it left once over. */
export interface SkeletonQueueRunState {
  name: string;
  tag: string;
  /** What the run trains (absent: a skeleton). */
  kind?: TargetKind;
  /** A Re-ID run: the tag of the row it is for. */
  reidFor?: string;
  status: SkeletonQueueRunStatus;
  /** Trained model folders (local runs; empty for remote ones). */
  modelDirs: string[];
  /** The run's whole pipeline (trained + reused) for Export, in pipeline order. */
  pipelineDirs: string[];
  /** The run's models (labels, epochs, loss curves) once it is over. */
  models: ModelProgress[];
}

/** The queue the Training panel shows above the current run's monitor. */
export interface SkeletonQueueState {
  runs: SkeletonQueueRunState[];
  /** Index of the run going now (or the last one when the queue is over). */
  current: number;
}

/** One skeleton's models for the results area, with their index in the flat list. */
export interface SkeletonModelGroup {
  name: string;
  tag: string;
  status: SkeletonQueueRunStatus;
  models: ModelProgress[];
  /** Index of this group's first model in `flattenModelGroups`. */
  offset: number;
}

/**
 * Every skeleton's models in queue order: a finished run's saved models, the
 * current run's live ones (`liveModels`), nothing for a run not started.
 */
export function skeletonQueueModelGroups(
  queue: SkeletonQueueState,
  liveModels: readonly ModelProgress[],
): SkeletonModelGroup[] {
  let offset = 0;
  return queue.runs.map((r, j) => {
    const models = j === queue.current ? [...liveModels] : r.models;
    const group = { name: r.name, tag: r.tag, status: r.status, models, offset };
    offset += models.length;
    return group;
  });
}

export function flattenModelGroups(groups: readonly SkeletonModelGroup[]): ModelProgress[] {
  return groups.flatMap((g) => g.models);
}

/**
 * The results banner after a queue: "4 models for 2 skeletons trained." —
 * plus the skeletons that didn't train ("pellet was not trained.").
 */
export function skeletonQueueSummary(queue: SkeletonQueueState, liveModels: readonly ModelProgress[]): string {
  const groups = skeletonQueueModelGroups(queue, liveModels);
  const done = groups.filter((g) => g.status === "completed");
  const models = done.reduce((n, g) => n + g.models.filter((m) => m.status === "completed").length, 0);
  const noun = queue.runs.some((r) => r.kind === "boxes") ? "target" : "skeleton";
  // A Re-ID run's models count, but it is its row's target, not one more.
  const reidRun = new Set(queue.runs.filter((r) => r.reidFor).map((r) => r.tag));
  const targets = done.filter((g) => !reidRun.has(g.tag)).length;
  const head = `${models} model${models === 1 ? "" : "s"} for ${targets} ${noun}${targets === 1 ? "" : "s"} trained.`;
  const left = groups.filter((g) => g.status !== "completed").map((g) => g.name);
  if (left.length === 0) return head;
  return `${head} ${joinNames(left)} ${left.length === 1 ? "was" : "were"} not trained.`;
}

function joinNames(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Stop Early during a queue asks only when the model going is its
 * skeleton's last one and another skeleton is queued after it: then the
 * answer decides whether the queue goes on. Returns that next skeleton's
 * name, or null (Stop Early then just stops the current model).
 */
export function stopEarlyNextSkeleton(
  queue: SkeletonQueueState | null,
  currentModelIndex: number,
  modelCount: number,
): string | null {
  if (!queue || modelCount === 0 || currentModelIndex !== modelCount - 1) return null;
  const next = queue.runs.slice(queue.current + 1).find((r) => r.status === "pending");
  return next?.name ?? null;
}
