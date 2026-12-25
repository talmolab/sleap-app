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
 *
 * Once frames are marked done for a skeleton (doneFrames.ts), its check uses
 * the marks instead: the expected count comes from the frames done for it, and
 * only those frames are checked (a frame not done for it is still being
 * labeled; one done with none of it was marked empty on purpose). This also
 * applies with a single skeleton, which otherwise uses the pooled check.
 */
import type { Skeleton } from "@talmolab/sleap-io.js";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";
import { isDoneFor, skeletonTargetName } from "@/lib/doneFrames";
import { isIncompleteFrame, medianCount } from "./labelQcRules";

interface FrameLike {
  userInstances: readonly { skeleton: Skeleton }[];
  metadata?: Record<string, unknown> | null;
}

/**
 * The per-skeleton incomplete check for one video's frames, given its
 * reference frames (the labeled, non-negative ones). Returns null when they
 * use one skeleton (identical copies count once) with no done marks: the
 * pooled check applies.
 * Otherwise a function giving a frame's shortfall message, or null.
 */
export function perSkeletonIncomplete(
  reference: readonly FrameLike[],
  /** Skeleton names any frame of the project is marked done for. */
  markedSkeletons: ReadonlySet<string> = new Set(),
): ((lf: FrameLike) => string | null) | null {
  const groups: Skeleton[] = [];
  const find = (sk: Skeleton) => groups.findIndex((g) => sameSkeletonStructure(g, sk));
  for (const f of reference) {
    for (const inst of f.userInstances) if (find(inst.skeleton) < 0) groups.push(inst.skeleton);
  }
  // Each group's done-mark name, when the project has marks for it.
  const marked = groups.map((sk) => {
    const n = skeletonTargetName(sk);
    return n && markedSkeletons.has(n) ? n : null;
  });
  if (groups.length === 0 || (groups.length === 1 && !marked[0])) return null;
  const doneFor = (f: FrameLike, g: number) =>
    marked[g] === null || isDoneFor(f, { kind: "skeleton", name: marked[g] as string });

  const counts = (f: FrameLike) => {
    const c = groups.map(() => 0);
    for (const inst of f.userInstances) {
      const g = find(inst.skeleton);
      if (g >= 0) c[g]++;
    }
    return c;
  };
  const perFrame = reference.map(counts);
  const expected = groups.map((_, g) =>
    medianCount(perFrame.filter((_c, i) => doneFor(reference[i], g)).map((c) => c[g]).filter((n) => n > 0)),
  );
  const name = (sk: Skeleton, g: number) => sk.name?.trim() || `skeleton ${g + 1}`;

  return (lf) => {
    const c = counts(lf);
    const short = groups.flatMap((sk, g) =>
      c[g] > 0 && doneFor(lf, g) && Number.isFinite(expected[g]) && isIncompleteFrame(c[g], expected[g])
        ? [`${c[g]} ${name(sk, g)} instance(s); expected ~${expected[g]}`]
        : [],
    );
    return short.length > 0 ? `${short.join(", ")} for this video` : null;
  };
}
