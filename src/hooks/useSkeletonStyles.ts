/**
 * Per-skeleton overlay styles for the open project (see `skeletonStyle.ts`),
 * recomputed when instances or skeletons change. Empty on single-skeleton
 * projects, so they draw exactly as before.
 */
import { useMemo } from "react";
import type { Skeleton } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { NO_STYLE_OVERRIDES, useSkeletonOverlayStore } from "@/stores/skeletonOverlayStore";
import { resolveProjectKey } from "@/lib/trackColorOverrides";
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

/** The open project's key for per-project picks (same as track colours'). */
export function useProjectKey(): string {
  const projectPath = useAppStore((s) => s.projectPath);
  const filename = useAppStore((s) => s.filename);
  return resolveProjectKey(projectPath, filename);
}

export function useSkeletonStyles(): Map<Skeleton, SkeletonStyle> {
  const labels = useAppStore((s) => s.labels);
  // Instances change on edits (editSeq) and undo (overlayVersion); the
  // skeleton list on Add / cleanup.
  const editSeq = useAppStore((s) => s.editSeq);
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const skeletonObjects = useAppStore((s) => s.labels?.skeletons.length ?? 0);
  const colorBySkeleton = useSkeletonOverlayStore((s) => s.colorBySkeleton);
  const projectKey = useProjectKey();
  const overrides = useSkeletonOverlayStore((s) => s.styleOverrides[projectKey] ?? NO_STYLE_OVERRIDES);
  return useMemo(
    () =>
      // One skeleton object: nothing to tell apart, skip the instance scan.
      skeletonObjects < 2
        ? new Map()
        : skeletonStyles(labels, skeletonColorMode(colorBySkeleton), overrides),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, editSeq, overlayVersion, skeletonObjects, colorBySkeleton, overrides],
  );
}
