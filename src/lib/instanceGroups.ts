/**
 * Instance-list grouping for projects that use several skeletons (e.g. mice
 * with a mouse skeleton and pellets with a 1-node centroid skeleton): which
 * rows belong to which skeleton, so the Instances panel can label them.
 *
 * "Several" means instances use two or more structurally DIFFERENT skeletons
 * anywhere in the project. Identical copies (old files) and unused skeletons
 * don't count, so single-skeleton projects keep today's flat list.
 * Pure: no UI or store imports.
 */

import type { Instance, Labels, Skeleton } from "@talmolab/sleap-io.js";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";
import { skeletonDisplayName } from "@/lib/multiSkeleton";

type LabelsLike = Pick<Labels, "skeletons"> & {
  labeledFrames: { instances: Instance[] }[];
};

/**
 * How the Instances panel shows skeletons (dev switch `instanceGrouping` for
 * the hand test): `groups` = a header row per skeleton with its rows under
 * it; `column` = a Skeleton column, rows in frame order.
 */
export const INSTANCE_GROUPINGS = ["groups", "column"] as const;
export type InstanceGrouping = (typeof INSTANCE_GROUPINGS)[number];

/** Whether instances in the project use 2+ structurally different skeletons. */
export function projectUsesSeveralSkeletons(labels: LabelsLike | null | undefined): boolean {
  if (!labels || labels.skeletons.length < 2) return false;
  let first: Skeleton | null = null;
  for (const lf of labels.labeledFrames) {
    for (const inst of lf.instances) {
      const sk = inst.skeleton;
      if (!sk || sk === first) continue;
      if (!first) first = sk;
      else if (!sameSkeletonStructure(first, sk)) return true;
    }
  }
  return false;
}

export interface InstanceGroup {
  /** The group's skeleton (the first, when identical copies share a group). */
  skeleton: Skeleton;
  /** Display name. */
  name: string;
  /** Indices into the frame's `instances`, in frame order. */
  indices: number[];
}

/**
 * Group a frame's instances by skeleton, groups in `labels.skeletons` order
 * (identical copies together; a skeleton not in the list goes last).
 */
export function groupInstancesBySkeleton(
  instances: readonly Instance[],
  skeletons: readonly Skeleton[],
): InstanceGroup[] {
  const groups: InstanceGroup[] = [];
  instances.forEach((inst, i) => {
    const sk = inst.skeleton;
    let g = groups.find((x) => x.skeleton === sk || sameSkeletonStructure(x.skeleton, sk));
    if (!g) {
      g = { skeleton: sk, name: skeletonDisplayName(sk, skeletons), indices: [] };
      groups.push(g);
    }
    g.indices.push(i);
  });
  const rank = (sk: Skeleton) => {
    const r = skeletons.indexOf(sk);
    return r < 0 ? Number.MAX_SAFE_INTEGER : r;
  };
  return groups.sort((a, b) => rank(a.skeleton) - rank(b.skeleton));
}

/**
 * Indices covered by a shift-click from `from` to `to`, following the rows as
 * shown (`rowOrder`), from `from` toward `to` inclusive.
 */
export function rangeInRowOrder(rowOrder: readonly number[], from: number, to: number): number[] {
  const a = rowOrder.indexOf(from);
  const b = rowOrder.indexOf(to);
  if (a < 0 || b < 0) return [to];
  const out: number[] = [];
  const step = b >= a ? 1 : -1;
  for (let p = a; p !== b + step; p += step) out.push(rowOrder[p]);
  return out;
}
