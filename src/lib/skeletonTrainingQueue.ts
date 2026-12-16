/**
 * Training on a project with several skeletons (e.g. a mouse pose skeleton and
 * a 1-node pellet skeleton): sleap-nn trains one skeleton per model, so one
 * Train action queues one run per skeleton, in project order. Each run trains
 * on a copy of the project with only that skeleton's instances
 * (`labelsForSkeleton`), and its run name and monitor labels carry the
 * skeleton's name so the models and the queue say which skeleton they are for.
 */

import type { Labels, Skeleton } from "@talmolab/sleap-io.js";
import type { ModelProgress } from "@/stores/trainingStore";
import { exportableSkeletons } from "@/lib/exportSkeletonChoice";
import { skeletonFileTag, skeletonLabel } from "@/lib/multiSkeletonInference";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";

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
}

/** A skeleton the Training panel can queue, with why it can't train (if so). */
export interface SkeletonQueueEntry {
  skeleton: Skeleton;
  name: string;
  tag: string;
  /** User instances of this skeleton, and the frames holding them. */
  userInstances: number;
  userFrames: number;
  /** Why this skeleton can't train with the chosen model type, or null. */
  problem: string | null;
}

/** Model types whose heads need skeleton edges (Part Affinity Fields). */
const NEEDS_EDGES = new Set(["bottom_up", "bottom_up_id"]);
/** Model types that learn identities from tracks. */
const NEEDS_TRACKS = new Set(["top_down_id", "bottom_up_id", "top_down_bbox_id"]);
/** Box detectors train on the project's boxes, which belong to no skeleton. */
const BOX_TYPES = new Set(["bbox", "top_down_bbox", "top_down_bbox_id"]);

/**
 * The skeletons a multi-skeleton project can train, in project order (one per
 * structurally distinct skeleton in use), with their user-labeled counts and
 * whether `modelType` fits each one.
 */
export function buildSkeletonTrainingQueue(
  labels: Pick<Labels, "labeledFrames" | "skeletons">,
  modelType: string,
): SkeletonQueueEntry[] {
  return exportableSkeletons(labels).map((skeleton) => {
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
    let problem: string | null = null;
    if (BOX_TYPES.has(modelType)) {
      problem = "Box models train on the whole project, not per skeleton (not supported yet).";
    } else if (userInstances === 0) {
      problem = "No user-labeled instances.";
    } else if (NEEDS_EDGES.has(modelType) && skeleton.edges.length === 0) {
      problem = "Bottom-up needs skeleton edges; this skeleton has none.";
    } else if (NEEDS_TRACKS.has(modelType) && tracked === 0) {
      problem = "ID models need tracked instances; none of this skeleton's are.";
    }
    return { skeleton, name, tag: skeletonFileTag(name), userInstances, userFrames, problem };
  });
}

/** The queue's runs for the picked entries (in project order). */
export function skeletonRunsFor(entries: readonly SkeletonQueueEntry[]): SkeletonRun[] {
  return entries.map((e, index) => ({
    skeleton: e.skeleton,
    name: e.name,
    tag: e.tag,
    index,
    total: entries.length,
  }));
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
