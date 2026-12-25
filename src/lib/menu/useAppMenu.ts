/**
 * `useAppMenu()`: the app menu (`buildAppMenu`) for the current state,
 * rebuilt when anything it shows changes.
 */

import { PredictedInstance } from "@talmolab/sleap-io.js";
import { instancesToShow } from "@/lib/usedPredictions";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAppStore, type AppState } from "@/stores/appStore";
import { commandContext } from "@/commands";
import { isTauri } from "@/lib/platform";
import { usageDataEnabled } from "@/lib/analytics/consent";
import { buildAppMenu, type MenuSnapshot } from "./appMenu";
import { withUserShortcuts, withoutShortcuts } from "./menuShortcuts";
import { isDoneFor } from "@/lib/doneFrames";
import { currentDoneTarget, doneTargetLabel } from "@/lib/frameDoneUi";
import type { AppMenu } from "./types";

/**
 * The store fields the menus depend on — raw values and object references
 * only, so `useShallow` can tell when one changed (derived arrays built here
 * would be new on every call). `hasChanges`, `editSeq` and `overlayVersion`
 * carry no menu text themselves: they change when the undo stack, the
 * skeleton or the frame's instances do, which aren't store fields.
 *
 * The frame on screen is NOT an input, only what the menus say about it
 * (`frameIsNegative`): the menus used to be rebuilt on every frame step and
 * every frame of playback, which on a long project was most of a step's cost.
 */
export function pickInputs(s: AppState) {
  return {
    projectLoaded: s.projectLoaded,
    projectPath: s.projectPath,
    recentProjects: s.recentProjects,
    labels: s.labels,
    frameIsNegative: s.labeledFrame?.isNegative ?? false,
    // Replaced on every done mark (see doneFrames.ts), so the check follows.
    frameMetadata: s.labeledFrame?.metadata ?? null,
    defaultBboxCategory: s.defaultBboxCategory,
    hasChanges: s.hasChanges,
    editSeq: s.editSeq,
    overlayVersion: s.overlayVersion,
    instance: s.instance,
    selectedBboxIdx: s.selectedBboxIdx,
    clipboardInstance: s.clipboardInstance,
    skeleton: s.skeleton,
    navigationDomain: s.navigationDomain,
    sidebarCollapsed: s.sidebarCollapsed,
    fit: s.fit,
    followSelection: s.followSelection,
    actualSize: s.actualSize,
    defaultToPan: s.defaultToPan,
    labelingMode: s.labelingMode,
    showInstances: s.showInstances,
    showNonVisibleNodes: s.showNonVisibleNodes,
    showOnlySelectedInstance: s.showOnlySelectedInstance,
    nonVisibleNodesScope: s.nonVisibleNodesScope,
    showLabels: s.showLabels,
    showTrackNames: s.showTrackNames,
    showEdges: s.showEdges,
    bboxDrawMode: s.bboxDrawMode,
    showInset: s.showInset,
    colorPredicted: s.colorPredicted,
    hiddenPanels: s.hiddenPanels,
    instanceInitMethod: s.instanceInitMethod,
    frameRange: s.frameRange,
    overlayModelPaths: s.overlayModelPaths,
    overlayModelOutputs: s.overlayModelOutputs,
    propagateTrackLabels: s.propagateTrackLabels,
    seekbarHeaderGraph: s.seekbarHeaderGraph,
    showSeekbarHeader: s.showSeekbarHeader,
    shareUsageData: s.shareUsageData,
    shortcutOverrides: s.shortcutOverrides,
    shortcutCaptureActive: s.shortcutCaptureActive,
  };
}

type MenuInputs = ReturnType<typeof pickInputs>;

function videoName(v: { filename: string | string[] }, idx: number): string {
  const first = Array.isArray(v.filename) ? v.filename[0] : v.filename;
  return first?.split("/").pop() || `Video ${idx + 1}`;
}

/** The last instance count of each project, and the edit it was counted at. */
const instanceTotals = new WeakMap<object, { editSeq: number; frames: number; total: number }>();

/**
 * Instances in the project, not counting accepted predictions (they stay on
 * their frames, hidden). Counted once per edit: it walks every labeled frame,
 * and the menus are rebuilt far more often than the labels change.
 */
function totalInstances(labels: MenuInputs["labels"], editSeq: number): number {
  if (!labels) return 0;
  const frames = labels.labeledFrames;
  const cached = instanceTotals.get(labels);
  if (cached && cached.editSeq === editSeq && cached.frames === frames.length) {
    return cached.total;
  }
  let total = 0;
  for (const lf of frames) {
    // Only a frame with a user pose can have an accepted prediction.
    total += lf.instances.some((inst) => !(inst instanceof PredictedInstance))
      ? instancesToShow(lf).length
      : lf.instances.length;
  }
  instanceTotals.set(labels, { editSeq, frames: frames.length, total });
  return total;
}

/** The Mark Frame Done item's target and check, for a project with several targets. */
function doneTargetFields(i: MenuInputs): Pick<MenuSnapshot, "doneTargetLabel" | "frameDoneForTarget"> {
  const target = currentDoneTarget(i);
  if (!target) return { doneTargetLabel: null, frameDoneForTarget: false };
  return { doneTargetLabel: doneTargetLabel(target), frameDoneForTarget: isDoneFor({ metadata: i.frameMetadata }, target) };
}

/** What the menus show, from the store's current inputs. */
export function snapshotFrom(i: MenuInputs): MenuSnapshot {
  const canUndo = commandContext.canUndo;
  const canRedo = commandContext.canRedo;
  return {
    isTauri,
    shareUsageData: usageDataEnabled(i.shareUsageData),
    projectLoaded: i.projectLoaded,
    hasProjectPath: !!i.projectPath,
    recentProjects: i.recentProjects,
    videoNames: i.labels?.videos.map(videoName) ?? [],
    trackNames: i.labels?.tracks.map((t) => t.name) ?? [],
    hasInstance: !!i.instance,
    hasBox: i.selectedBboxIdx !== null,
    hasClipboardInstance: !!i.clipboardInstance,
    // Instances need a skeleton with at least one node (a node-less skeleton
    // would yield a null instance).
    skeletonHasNodes: (i.skeleton?.nodes?.length ?? 0) > 0,
    undoLabel: canUndo ? `Undo ${commandContext.undoLabel ?? ""}` : null,
    redoLabel: canRedo ? `Redo ${commandContext.redoLabel ?? ""}` : null,
    navigationDomain: i.navigationDomain,
    sidebarCollapsed: i.sidebarCollapsed,
    fit: i.fit,
    followSelection: i.followSelection,
    actualSize: i.actualSize,
    defaultToPan: i.defaultToPan,
    placementMode: i.labelingMode === "place",
    showInstances: i.showInstances,
    showNonVisibleNodes: i.showNonVisibleNodes,
    showOnlySelectedInstance: i.showOnlySelectedInstance,
    nonVisibleNodesScope: i.nonVisibleNodesScope,
    showLabels: i.showLabels,
    showTrackNames: i.showTrackNames,
    showEdges: i.showEdges,
    bboxDrawMode: i.bboxDrawMode,
    showInset: i.showInset,
    colorPredicted: i.colorPredicted,
    hiddenPanels: i.hiddenPanels,
    instanceInitMethod: i.instanceInitMethod,
    frameIsNegative: i.frameIsNegative,
    ...doneTargetFields(i),
    hasFrameRange: i.frameRange !== null,
    totalLabeled: i.labels?.labeledFrames.length ?? 0,
    totalInstances: totalInstances(i.labels, i.editSeq),
    overlayModelCount: i.overlayModelPaths.length,
    overlayModelOutputs: i.overlayModelOutputs,
    propagateTrackLabels: i.propagateTrackLabels,
    seekbarHeaderGraph: i.seekbarHeaderGraph,
    showSeekbarHeader: i.showSeekbarHeader,
  };
}

/** The menus for these inputs, showing the user's keyboard shortcuts. */
function menuFrom(i: MenuInputs): AppMenu {
  const menu = buildAppMenu(snapshotFrom(i));
  // While the Shortcuts dialog captures a key, no menu item may own one.
  return i.shortcutCaptureActive ? withoutShortcuts(menu) : withUserShortcuts(menu, i.shortcutOverrides);
}

/** The menus for the current state (for one-off reads outside React). */
export function currentAppMenu(): AppMenu {
  return menuFrom(pickInputs(useAppStore.getState()));
}

// Recent projects opened in another window reach this one's menus through the
// app store's cross-window sync (`followOtherWindows` in appStore).

export function useAppMenu(): AppMenu {
  const inputs = useAppStore(useShallow(pickInputs));
  return useMemo(() => menuFrom(inputs), [inputs]);
}

/** Subscribe to the menus outside React (the native menu); returns unsubscribe. */
export function subscribeAppMenu(onChange: (menu: AppMenu) => void): () => void {
  let last = pickInputs(useAppStore.getState());
  onChange(menuFrom(last));
  return useAppStore.subscribe((state) => {
    const next = pickInputs(state);
    const keys = Object.keys(next) as (keyof MenuInputs)[];
    if (keys.every((k) => Object.is(next[k], last[k]))) return;
    last = next;
    onChange(menuFrom(next));
  });
}
