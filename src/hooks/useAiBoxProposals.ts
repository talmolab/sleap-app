/**
 * The AI apps' pending new-box proposals on the frame on screen, and their
 * ghosts for the canvas (boxGhost.ts). Outdated or decided ones aren't
 * included.
 */
import { useMemo } from "react";
import { useAppStore } from "@/stores/appStore";
import { boxOp, boxPicked, pendingBoxes, useAiChangeStore, waitsOnCategory, type AiChange } from "@/stores/aiChangeStore";
import { toImageCoords } from "@/lib/cropTransform";
import { categoryColor } from "@/lib/boxCategories";
import type { BoxGhost } from "@/canvas/boxGhost";
import type { Labels, Video } from "@/types";

/** Boxes with no category: the canvas's untracked-box blue. */
const NO_CATEGORY_COLOR = "#38bdf8";

/** A proposed box's color: its category's (a new one gets the color it would be added with). */
export function proposedBoxColor(c: AiChange, labels: Labels | null): string {
  const op = boxOp(c);
  if (!op?.category) return NO_CATEGORY_COLOR;
  const pendingColor = useAiChangeStore
    .getState()
    .changes.find((x) => x.kind === "box_category" && x.ops[0]?.op === "add_box_category" && x.ops[0].name === op.category);
  const own = pendingColor?.ops[0]?.op === "add_box_category" ? pendingColor.ops[0].color : undefined;
  return own ?? categoryColor(labels, op.category);
}

/** One proposal's ghost, in image coords. */
export function boxGhost(c: AiChange, labels: Labels, video: Video, threshold: number, picks: Record<string, boolean>): BoxGhost | null {
  const op = boxOp(c);
  if (!op) return null;
  const [ax, ay] = toImageCoords(video, op.box[0], op.box[1]);
  const [bx, by] = toImageCoords(video, op.box[2], op.box[3]);
  const conf = c.boxConfidence !== undefined ? ` ${c.boxConfidence.toFixed(2)}` : "";
  const waits = waitsOnCategory(c, labels);
  return {
    id: c.id,
    rect: [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)],
    color: proposedBoxColor(c, labels),
    caption: `${op.category || "(no category)"}${waits ? " (new)" : ""}${conf}`,
    picked: boxPicked(c, threshold, picks),
  };
}

export function useAiBoxProposals(): BoxGhost[] {
  const changes = useAiChangeStore((s) => s.changes);
  const threshold = useAiChangeStore((s) => s.threshold);
  const picks = useAiChangeStore((s) => s.boxPicks);
  const labels = useAppStore((s) => s.labels);
  const video = useAppStore((s) => s.video);
  const frameIdx = useAppStore((s) => s.frameIdx);
  // An edit can make a proposal outdated.
  const editSeq = useAppStore((s) => s.editSeq);
  return useMemo(() => {
    if (changes.length === 0 || !labels || !video) return [];
    return pendingBoxes(changes)
      .filter((c) => c.video === video && c.frameIdx === frameIdx)
      .map((c) => boxGhost(c, labels, video, threshold, picks))
      .filter((g): g is BoxGhost => g !== null);
    // editSeq isn't read, but an edit changes what changeState sees.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes, threshold, picks, labels, video, frameIdx, editSeq]);
}
