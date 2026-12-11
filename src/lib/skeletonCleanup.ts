/**
 * Find skeleton clutter in a project: skeletons no instance uses, and used
 * skeletons that are identical copies of another used one (#99 item 1).
 *
 * Several DIFFERENT skeletons in one project are intended (e.g. mice labeled
 * with a mouse skeleton plus pellets with a 1-node centroid skeleton), so a
 * skeleton any instance uses is never "clutter". What old files carry instead
 * is leftovers: a skeleton loaded and then replaced (legacy "Load Skeleton"
 * appended instead of replacing, talmolab/sleap#713), or two identical copies
 * with instances split between them. This is a port of the cleanup script in
 * talmolab/sleap#1090 (re-point identical copies, drop unused skeletons).
 *
 * Pure: no UI or store imports.
 */

import { PredictedInstance } from "@talmolab/sleap-io.js";
import type { Instance, Labels, Skeleton } from "@talmolab/sleap-io.js";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";

type LabelsLike = Pick<Labels, "skeletons"> & {
  labeledFrames: { instances: Instance[] }[];
};

/** How many instances of each kind use a skeleton. */
export interface SkeletonUse {
  user: number;
  predicted: number;
}

/** A used skeleton that is an identical copy of another: fold it in. */
export interface DuplicateSkeleton {
  skeleton: Skeleton;
  /** The skeleton its instances move to (the first identical one in the list). */
  into: Skeleton;
  instances: number;
}

export interface SkeletonCleanupPlan {
  /** Skeletons no instance uses, in `labels.skeletons` order. */
  unused: Skeleton[];
  /** Identical copies whose instances move to another skeleton. */
  duplicates: DuplicateSkeleton[];
  /** Instances per skeleton (every skeleton in the project has an entry). */
  use: Map<Skeleton, SkeletonUse>;
}

/** Count the instances that use each skeleton. */
export function skeletonUse(labels: LabelsLike): Map<Skeleton, SkeletonUse> {
  const use = new Map<Skeleton, SkeletonUse>();
  for (const sk of labels.skeletons) use.set(sk, { user: 0, predicted: 0 });
  for (const lf of labels.labeledFrames) {
    for (const inst of lf.instances) {
      const sk = inst.skeleton;
      if (!sk) continue;
      let entry = use.get(sk);
      if (!entry) {
        // An instance whose skeleton isn't in the list: still "used".
        entry = { user: 0, predicted: 0 };
        use.set(sk, entry);
      }
      if (inst instanceof PredictedInstance) entry.predicted += 1;
      else entry.user += 1;
    }
  }
  return use;
}

/** Total instances (user + predicted) in a {@link SkeletonUse}. */
export function instanceTotal(u: SkeletonUse | undefined): number {
  return u ? u.user + u.predicted : 0;
}

/**
 * What a cleanup would do. Never removes a skeleton an instance uses, never
 * the `keep` skeleton (the active one, when the user may have just added it
 * and not labeled it yet), and never empties the project: when nothing is
 * used yet, the first skeleton stays.
 */
export function planSkeletonCleanup(
  labels: LabelsLike | null | undefined,
  keep?: Skeleton | null,
): SkeletonCleanupPlan {
  if (!labels) return { unused: [], duplicates: [], use: new Map() };
  const use = skeletonUse(labels);
  if (labels.skeletons.length <= 1) return { unused: [], duplicates: [], use };
  const used = labels.skeletons.filter((sk) => instanceTotal(use.get(sk)) > 0);

  // Identical copies among the USED skeletons: the first in list order keeps
  // its instances; later copies move theirs to it.
  const duplicates: DuplicateSkeleton[] = [];
  const canonical: Skeleton[] = [];
  for (const sk of used) {
    const into = canonical.find((c) => sameSkeletonStructure(c, sk));
    if (into) duplicates.push({ skeleton: sk, into, instances: instanceTotal(use.get(sk)) });
    else canonical.push(sk);
  }

  const kept =
    keep && labels.skeletons.includes(keep)
      ? keep
      : used.length === 0
        ? labels.skeletons[0]
        : null;
  const unused = labels.skeletons.filter(
    (sk) => sk !== kept && instanceTotal(use.get(sk)) === 0,
  );
  return { unused, duplicates, use };
}

/**
 * Restrict a plan to the skeletons the user ticked. Anything not in the plan
 * (now used, or no longer an identical copy) is ignored.
 */
export function selectFromPlan(
  plan: SkeletonCleanupPlan,
  chosen: readonly Skeleton[],
): SkeletonCleanupPlan {
  const pick = new Set(chosen);
  return {
    unused: plan.unused.filter((sk) => pick.has(sk)),
    duplicates: plan.duplicates.filter((d) => pick.has(d.skeleton)),
    use: plan.use,
  };
}

/** Number of skeletons a cleanup would take out of the project. */
export function cleanupRemovalCount(plan: SkeletonCleanupPlan): number {
  return plan.unused.length + plan.duplicates.length;
}

/**
 * Whether to offer the cleanup when a project opens: only when some skeleton
 * is in use (a project mid-setup, with skeletons added but not labeled yet,
 * isn't prompted) and there is something to remove.
 */
export function shouldOfferCleanupOnOpen(plan: SkeletonCleanupPlan): boolean {
  if (cleanupRemovalCount(plan) === 0) return false;
  for (const u of plan.use.values()) if (instanceTotal(u) > 0) return true;
  return false;
}

/**
 * Apply a plan in place: move duplicates' instances to their canonical
 * skeleton, then drop unused and duplicate skeletons from `labels.skeletons`.
 * Returns the removed skeletons. Callers own undo (snapshot first).
 */
export function applySkeletonCleanup(
  labels: LabelsLike,
  plan: SkeletonCleanupPlan,
): Skeleton[] {
  const moveTo = new Map(plan.duplicates.map((d) => [d.skeleton, d.into] as const));
  if (moveTo.size > 0) {
    for (const lf of labels.labeledFrames) {
      for (const inst of lf.instances) {
        const into = moveTo.get(inst.skeleton);
        if (into) inst.skeleton = into;
      }
    }
  }
  const remove = new Set<Skeleton>([...plan.unused, ...moveTo.keys()]);
  const removed = labels.skeletons.filter((sk) => remove.has(sk));
  // Reassign (not splice): undo snapshots hold the old array.
  labels.skeletons = labels.skeletons.filter((sk) => !remove.has(sk));
  return removed;
}
