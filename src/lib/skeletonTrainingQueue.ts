/**
 * Training on a project with several skeletons (e.g. a mouse pose skeleton and
 * a 1-node pellet skeleton): sleap-nn trains one skeleton per model, so one
 * Train action queues one run per ticked skeleton, in the order the user set
 * (not saved). Each skeleton has its own settings (model type, configs, data,
 * hyperparameters; `trainingStore.skeletonSettings`), and each run trains on a
 * copy of the project with only that skeleton's instances
 * (`labelsForSkeleton`); its run name and monitor labels carry the skeleton's
 * name so the models and the queue say which skeleton they are for.
 */

import type { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { getConfigSlots, type ModelProgress, type ModelType, type TrainingConfig } from "@/stores/trainingStore";
import { exportableSkeletons } from "@/lib/exportSkeletonChoice";
import { skeletonFileTag, skeletonLabel } from "@/lib/multiSkeletonInference";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";
import { hasMarksFor, isDoneFor, skeletonTargetName } from "@/lib/doneFrames";

/** One skeleton's run in a queue (what `startTraining` gets as `skeletonRun`). */
export interface SkeletonRun {
  skeleton: Skeleton;
  /** Display name (`mouse`, or `Skeleton 2` when unnamed). */
  name: string;
  /** Filename-safe tag for run names (`mouse`, `Skeleton_2`). */
  tag: string;
  /** Position in the queue (0-based) and the queue's length. */
  index: number;
  total: number;
  /** This skeleton's own settings; absent: the panel's (one shared set). */
  config?: TrainingConfig;
}

/** A skeleton the Training panel can queue, with why it can't train (if so). */
export interface SkeletonQueueEntry {
  skeleton: Skeleton;
  name: string;
  tag: string;
  nodeCount: number;
  /** The model type this skeleton trains with. */
  modelType: string;
  /** User instances of this skeleton, and the frames holding them. */
  userInstances: number;
  userFrames: number;
  /**
   * Frames marked done for this skeleton (doneFrames.ts), when any are: then
   * it trains on those only (the counts above are of them), and
   * `labeledNotDone` frames with its user instances are left out. Null when
   * no frame is marked done for it.
   */
  done: { frames: number; labeledNotDone: number } | null;
  /** Why this skeleton can't train with its model type, or null. */
  problem: string | null;
  /** A fit worth a second look (a 1-node skeleton with a model that needs a body), or null. */
  warning: string | null;
}

/** What one skeleton trains with, as far as the queue's checks go. */
export interface SkeletonEntrySettings {
  modelType: string;
  /** Its box models read drawn boxes (`bbox_source: bboxes`), which belong to no skeleton. */
  drawnBoxes?: boolean;
}

/** Model type names as the Training panel lists them. */
export const TRAINING_MODEL_TYPE_LABELS: Record<ModelType, string> = {
  single_animal: "Single Animal",
  top_down: "Top-Down",
  bottom_up: "Bottom-Up",
  top_down_id: "Top-Down + ID",
  bottom_up_id: "Bottom-Up + ID",
  bbox: "Box Detector",
  top_down_bbox: "Top-Down (Box Crops)",
  top_down_bbox_id: "Top-Down + ID (Box Crops)",
  embedding: "Re-ID Embedding",
  centroid: "Centroid only",
};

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
 * or each skeleton's own (by tag).
 */
export function buildSkeletonTrainingQueue(
  labels: Pick<Labels, "labeledFrames" | "skeletons">,
  settings: string | ((tag: string) => SkeletonEntrySettings),
): SkeletonQueueEntry[] {
  return exportableSkeletons(labels).map((skeleton) => {
    let userInstances = 0;
    let userFrames = 0;
    let tracked = 0;
    // Once frames are marked done for it, it trains on those only.
    const target = skeletonTargetName(skeleton);
    const marked = !!target && hasMarksFor(labels, { kind: "skeleton", name: target });
    let doneFrames = 0;
    let labeledNotDone = 0;
    for (const lf of labels.labeledFrames) {
      const done = marked && isDoneFor(lf, { kind: "skeleton", name: target as string });
      if (done) doneFrames++;
      let here = 0;
      let hereTracked = 0;
      for (const inst of lf.userInstances) {
        if (!sameSkeletonStructure(inst.skeleton, skeleton)) continue;
        here++;
        if (inst.track) hereTracked++;
      }
      if (marked && !done && !lf.isNegative) {
        if (here > 0) labeledNotDone++;
        continue;
      }
      tracked += hereTracked;
      userInstances += here;
      if (here > 0) userFrames++;
    }
    const name = skeletonLabel(skeleton, labels.skeletons);
    const tag = skeletonFileTag(name);
    const own = typeof settings === "string" ? { modelType: settings } : settings(tag);
    const modelType = own.modelType;
    const nodeCount = skeleton.nodes.length;
    let problem: string | null = null;
    if (BOX_TYPES.has(modelType) && own.drawnBoxes) {
      problem = "Drawn boxes belong to no skeleton: set Training boxes to boxes around poses.";
    } else if (userInstances === 0) {
      problem = marked
        ? "No frame marked done for it holds one of its instances."
        : "No user-labeled instances.";
    } else if (NEEDS_EDGES.has(modelType) && skeleton.edges.length === 0) {
      problem = "Bottom-up needs skeleton edges; this skeleton has none.";
    } else if (NEEDS_TRACKS.has(modelType) && tracked === 0) {
      problem = "ID models need tracked instances; none of this skeleton's are.";
    }
    const warning = problem
      ? null
      : nodeCount === 1 && NEEDS_BODY.has(modelType)
        ? `${trainingModelTypeLabel(modelType)} crops or boxes each animal's body; a 1-node skeleton has none. Centroid only predicts its point.`
        : nodeCount > 1 && modelType === "centroid"
          ? `Centroid only predicts one point per animal, not its ${nodeCount} nodes; the Inference panel runs it only for 1-node skeletons.`
          : null;
    const done = marked ? { frames: doneFrames, labeledNotDone } : null;
    return { skeleton, name, tag, nodeCount, modelType, userInstances, userFrames, done, problem, warning };
  });
}

/**
 * The queue's runs for the picked entries, in the given order, each with
 * its own settings when `configFor` gives them.
 */
export function skeletonRunsFor(
  entries: readonly SkeletonQueueEntry[],
  configFor?: (tag: string) => TrainingConfig | undefined,
): SkeletonRun[] {
  return entries.map((e, index) => ({
    skeleton: e.skeleton,
    name: e.name,
    tag: e.tag,
    index,
    total: entries.length,
    ...(configFor?.(e.tag) ? { config: configFor(e.tag) } : {}),
  }));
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
export function anchorPartForSkeleton(anchorPart: string | null, skeleton: Skeleton): string | null {
  if (anchorPart === null) return null;
  return skeleton.nodeNames.includes(anchorPart) ? anchorPart : null;
}

/** "mouse · Centroid" — the monitor label of one model of a skeleton's run. */
export function skeletonModelLabel(run: Pick<SkeletonRun, "name"> | null | undefined, stage: string): string {
  return run ? `${run.name} · ${stage}` : stage;
}

export type SkeletonQueueRunStatus = "pending" | "running" | "completed" | "failed" | "skipped";

/** One skeleton's run in the queue, and what it left once over. */
export interface SkeletonQueueRunState {
  name: string;
  tag: string;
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
  const head = `${models} model${models === 1 ? "" : "s"} for ${done.length} skeleton${done.length === 1 ? "" : "s"} trained.`;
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
