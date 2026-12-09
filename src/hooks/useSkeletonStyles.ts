/**
 * Per-skeleton overlay styles for the open project (see `skeletonStyle.ts`),
 * recomputed when instances or skeletons change. Empty on single-skeleton
 * projects, so they draw exactly as before.
 */
import { useMemo } from "react";
import type { Skeleton } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useSkeletonOverlayStore } from "@/stores/skeletonOverlayStore";
import {
  SKELETON_COLOR_MODES,
  skeletonStyles,
  type SkeletonColorMode,
  type SkeletonStyle,
} from "@/lib/skeletonStyle";
import { devSwitch } from "@/lib/devSwitch";

/** The colour mode in effect: the dev switch's choice, or shapes only when off. */
export function skeletonColorMode(colorBySkeleton: boolean): SkeletonColorMode {
  if (!colorBySkeleton) return "shape";
  return devSwitch("skeletonColors", SKELETON_COLOR_MODES);
}

export function useSkeletonStyles(): Map<Skeleton, SkeletonStyle> {
  const labels = useAppStore((s) => s.labels);
  // Instances change on edits (editSeq) and undo (overlayVersion); the
  // skeleton list on Add / cleanup.
  const editSeq = useAppStore((s) => s.editSeq);
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const skeletonObjects = useAppStore((s) => s.labels?.skeletons.length ?? 0);
  const colorBySkeleton = useSkeletonOverlayStore((s) => s.colorBySkeleton);
  return useMemo(
    () =>
      // One skeleton object: nothing to tell apart, skip the instance scan.
      skeletonObjects < 2
        ? new Map()
        : skeletonStyles(labels, skeletonColorMode(colorBySkeleton)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, editSeq, overlayVersion, skeletonObjects, colorBySkeleton],
  );
}
