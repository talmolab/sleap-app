/**
 * Label QC's incomplete-frame check on a project with several skeletons
 * (e.g. three mice and two pellets per frame): each skeleton gets its own
 * expected count per video, so a frame missing a pellet is flagged as that,
 * and mice and pellets aren't pooled into one "expected ~5".
 */
import type { Skeleton } from "@talmolab/sleap-io.js";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";
import { isIncompleteFrame, medianCount } from "./labelQcRules";

interface FrameLike {
  userInstances: readonly { skeleton: Skeleton }[];
}

/**
 * The per-skeleton incomplete check for one video's frames, given its
 * reference frames (the labeled, non-negative ones). Returns null when they
 * use one skeleton (identical copies count once): the pooled check applies.
 * Otherwise a function giving a frame's shortfall message, or null.
 */
export function perSkeletonIncomplete(reference: readonly FrameLike[]): ((lf: FrameLike) => string | null) | null {
  const groups: Skeleton[] = [];
  const find = (sk: Skeleton) => groups.findIndex((g) => sameSkeletonStructure(g, sk));
  for (const f of reference) {
    for (const inst of f.userInstances) if (find(inst.skeleton) < 0) groups.push(inst.skeleton);
  }
  if (groups.length <= 1) return null;

  const counts = (f: FrameLike) => {
    const c = groups.map(() => 0);
    for (const inst of f.userInstances) {
      const g = find(inst.skeleton);
      if (g >= 0) c[g]++;
    }
    return c;
  };
  const perFrame = reference.map(counts);
  const expected = groups.map((_, g) => medianCount(perFrame.map((c) => c[g])));
  const name = (sk: Skeleton, g: number) => sk.name?.trim() || `skeleton ${g + 1}`;

  return (lf) => {
    const c = counts(lf);
    const short = groups.flatMap((sk, g) =>
      Number.isFinite(expected[g]) && isIncompleteFrame(c[g], expected[g])
        ? [`${c[g]} ${name(sk, g)} instance(s); expected ~${expected[g]}`]
        : [],
    );
    return short.length > 0 ? `${short.join(", ")} for this video` : null;
  };
}
