/**
 * The AI agents' pending new-instance proposals on the frame on screen, and
 * their ghosts for the canvas (newInstanceGhost.ts). Outdated or decided ones
 * aren't included.
 */
import { useMemo } from "react";
import { useAppStore } from "@/stores/appStore";
import { changeState, hiddenNodes, pickedNodes, unsureNodes, useAiChangeStore, type AiChange } from "@/stores/aiChangeStore";
import { toImageCoords } from "@/lib/cropTransform";
import type { NewInstanceGhost } from "@/canvas/newInstanceGhost";
import type { Labels, Video } from "@/types";

/** Pending new instances proposed for (video, frameIdx). */
export function pendingInstancesOn(changes: readonly AiChange[], video: Video | null, frameIdx: number): AiChange[] {
  if (!video) return [];
  return changes.filter((c) => c.kind === "instance" && c.video === video && c.frameIdx === frameIdx && changeState(c) === "pending");
}

/**
 * One proposal's ghost (the project's first skeleton, as add_instance uses).
 * With `review`, nodes the user unpicked are marked, and the one they point at.
 */
export function instanceGhost(
  c: AiChange,
  labels: Labels,
  video: Video,
  threshold: number,
  review?: { picks: Record<string, string[]>; hover: { id: string; node: string } | null },
): NewInstanceGhost | null {
  const op = c.ops[0];
  const skeleton = labels.skeletons[0];
  if (op?.op !== "add_instance" || !skeleton) return null;
  const unsure = new Set(unsureNodes(c, threshold));
  const picked = review ? new Set(pickedNodes(c, threshold, review.picks)) : null;
  const hidden = new Set(hiddenNodes(c));
  const nodes = skeleton.nodeNames.map((name) => {
    const v = op.nodes[name];
    if (!v) return null;
    const [x, y] = toImageCoords(video, v[0], v[1]);
    return {
      x,
      y,
      unsure: unsure.has(name),
      ...(hidden.has(name) ? { hidden: true } : {}),
      ...(picked ? { picked: picked.has(name) } : {}),
      ...(review?.hover?.id === c.id && review.hover.node === name ? { hover: true } : {}),
    };
  });
  return { id: c.id, nodes, edges: skeleton.edgeIndices, names: skeleton.nodeNames };
}

export function useAiInstanceProposals(): { proposals: AiChange[]; ghosts: NewInstanceGhost[] } {
  const changes = useAiChangeStore((s) => s.changes);
  const threshold = useAiChangeStore((s) => s.threshold);
  const picks = useAiChangeStore((s) => s.picks);
  const hover = useAiChangeStore((s) => s.hover);
  const labels = useAppStore((s) => s.labels);
  const video = useAppStore((s) => s.video);
  const frameIdx = useAppStore((s) => s.frameIdx);
  // An edit can make a proposal outdated.
  const editSeq = useAppStore((s) => s.editSeq);
  return useMemo(() => {
    if (changes.length === 0 || !labels || !video) return { proposals: [], ghosts: [] };
    const proposals = pendingInstancesOn(changes, video, frameIdx);
    const ghosts = proposals
      .map((c) => instanceGhost(c, labels, video, threshold, { picks, hover }))
      .filter((g): g is NewInstanceGhost => g !== null);
    return { proposals, ghosts };
    // editSeq isn't read, but an edit changes what changeState sees.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes, threshold, picks, hover, labels, video, frameIdx, editSeq]);
}
