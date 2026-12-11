/**
 * Pick the skeleton(s) an export is for, instead of silently using
 * `skeletons[0]` (#99 item 4). Formats that lay data out on one skeleton
 * (Analysis HDF5 / CSV via sleap-io.js) export one skeleton per file.
 */

import type { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { choiceDialog } from "@/stores/choiceStore";
import {
  distinctProjectSkeletons,
  labelsForSkeleton,
  skeletonFileTag,
  skeletonLabel,
  skeletonsInUse,
} from "@/lib/multiSkeletonInference";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";

/**
 * The skeletons instances use, one per structurally distinct skeleton (an
 * identical copy counts once), in project order. Unused skeletons are left out.
 */
export function exportableSkeletons(labels: Pick<Labels, "labeledFrames" | "skeletons">): Skeleton[] {
  const used = skeletonsInUse(labels);
  return distinctProjectSkeletons(labels.skeletons, used).filter((sk) => used.includes(sk));
}

/** Choice key for "one file per skeleton". */
export const EACH_SKELETON = "__each__";

/**
 * Which skeletons to export. `[]` = the project uses one skeleton (or none):
 * export as before. One skeleton in use next to unused ones: that one, no
 * prompt. Several: ask (one skeleton, or each into its own file); null when
 * the user cancels.
 */
export async function chooseExportSkeletons(
  labels: Labels,
  what: string,
): Promise<Skeleton[] | null> {
  if (labels.skeletons.length < 2) return [];
  const candidates = exportableSkeletons(labels);
  if (candidates.length === 0) return [];
  if (candidates.length === 1) {
    // Only one skeleton has instances: export it, not whatever is first.
    return labels.skeletons[0] === candidates[0] ? [] : candidates;
  }
  const names = candidates.map((sk) => skeletonLabel(sk, labels.skeletons));
  const counts = instanceCounts(labels, candidates);
  // A stacked list: a row of one button per skeleton wraps untidily past two.
  const key = await choiceDialog({
    title: "Which skeleton?",
    message: `${what} holds one skeleton per file. Export one skeleton, or each into its own file.`,
    layout: "list",
    options: [
      ...candidates.map((_, i) => ({
        key: String(i),
        label: names[i],
        detail: `${counts[i].toLocaleString("en-US")} instance${counts[i] === 1 ? "" : "s"}`,
      })),
      { key: EACH_SKELETON, label: "Each skeleton", detail: `${candidates.length} files, one per skeleton` },
    ],
  });
  if (key === null) return null;
  if (key === EACH_SKELETON) return candidates;
  const picked = candidates[Number(key)];
  return picked ? [picked] : null;
}

/** Instances (user + predicted) of each skeleton; identical copies count with it. */
function instanceCounts(labels: Pick<Labels, "labeledFrames" | "skeletons">, skeletons: Skeleton[]): number[] {
  const counts = skeletons.map(() => 0);
  for (const lf of labels.labeledFrames) {
    for (const inst of lf.instances) {
      let i = skeletons.indexOf(inst.skeleton);
      if (i < 0) i = skeletons.findIndex((sk) => sameSkeletonStructure(sk, inst.skeleton));
      if (i >= 0) counts[i]++;
    }
  }
  return counts;
}

/** The labels to export for `skeleton` (null = the whole project). */
export function labelsToExport(labels: Labels, skeleton: Skeleton | null): Labels {
  return skeleton ? labelsForSkeleton(labels, skeleton) : labels;
}

/** Filename tag for a skeleton's export, e.g. `mouse`. */
export function exportSkeletonTag(skeleton: Skeleton, skeletons: readonly Skeleton[]): string {
  return skeletonFileTag(skeletonLabel(skeleton, skeletons));
}
