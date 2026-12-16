/**
 * Label QC's incomplete-frame check on a project with several skeletons
 * (e.g. three mice and two pellets per frame): each skeleton gets its own
 * expected count per video, so mice and pellets aren't pooled into one
 * "expected ~5".
 *
 * A frame with none of a skeleton means that skeleton isn't labeled there
 * (pellet-only frames, frames with only predictions), not that it is
 * missing: only a partial count (some, but fewer than expected) is flagged,
 * and the expected count is the median over the frames that have it. The
 * cost: a frame whose pellet is labeled but whose mice were all forgotten
 * is not flagged.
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
  const expected = groups.map((_, g) => medianCount(perFrame.map((c) => c[g]).filter((n) => n > 0)));
  const name = (sk: Skeleton, g: number) => sk.name?.trim() || `skeleton ${g + 1}`;

  return (lf) => {
    const c = counts(lf);
    const short = groups.flatMap((sk, g) =>
      c[g] > 0 && Number.isFinite(expected[g]) && isIncompleteFrame(c[g], expected[g])
        ? [`${c[g]} ${name(sk, g)} instance(s); expected ~${expected[g]}`]
        : [],
    );
    return short.length > 0 ? `${short.join(", ")} for this video` : null;
  };
}
