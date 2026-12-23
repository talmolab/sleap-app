/**
 * Remove skeleton clutter (#99 item 1): skeletons no instance uses, and
 * identical copies of a used skeleton (their instances move to the copy that
 * stays). Undoable in one step. Never touches a skeleton that a DIFFERENT
 * kind of instance uses — several distinct skeletons in a project are fine.
 */

import { UpdateTopic } from "../types";
import type { Command } from "./types";
import type { CommandContext } from "./CommandContext";
import {
  applySkeletonCleanup,
  cleanupRemovalCount,
  planSkeletonCleanup,
  selectFromPlan,
} from "@/lib/skeletonCleanup";
import type { Skeleton } from "@talmolab/sleap-io.js";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { pruneDoneMarks } from "@/lib/doneFrames";

export const REMOVE_UNUSED_SKELETONS = "RemoveUnusedSkeletons";

/**
 * Params: { skeletons?: Skeleton[] } — the ones the user ticked in the
 * cleanup dialog. Each is re-checked: a skeleton that has gained instances
 * since (or stopped being an identical copy) is left alone. Without the
 * param, everything the plan finds goes (keeping the active skeleton).
 */
export const RemoveUnusedSkeletonsCommand: Command = {
  name: REMOVE_UNUSED_SKELETONS,
  topics: [UpdateTopic.Skeleton, UpdateTopic.Labels, UpdateTopic.Frame],
  skipAutoSnapshot: true,
  execute(ctx: CommandContext, params?: Record<string, unknown>) {
    const { labels, skeleton } = ctx.state;
    if (!labels) return;
    // Re-plan now: the project may have changed since the dialog showed it.
    const chosen = params?.skeletons as Skeleton[] | undefined;
    const plan = chosen
      ? selectFromPlan(planSkeletonCleanup(labels, null), chosen)
      : planSkeletonCleanup(labels, skeleton);
    if (cleanupRemovalCount(plan) === 0) return;

    // Folding duplicates re-points instances on any frame, so snapshot them
    // all; the snapshot also restores `labels.skeletons` on undo.
    ctx.pushUndoSnapshot(ctx.takeAllFramesSnapshot(REMOVE_UNUSED_SKELETONS));
    applySkeletonCleanup(labels, plan);
    // Done marks for a removed skeleton go with it.
    pruneDoneMarks(labels);
    dirtyFrameTracker.markStructural();
    // The active skeleton may be gone: fall back to the first one left.
    ctx.state.reconcileActiveSkeleton();
    ctx.state.markChanged();
    ctx.state.bumpOverlayVersion();
  },
};
