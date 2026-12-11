/**
 * Merge-into-Project command (File ▸ Merge into Project…).
 *
 * Folds another already-loaded `Labels` (a user-picked `.slp`) into the current
 * project via sleap-io.js `Labels.merge` — the SAME engine the active-learning
 * merge-back ({@link MergePredictions}) uses. The dialog
 * ({@link file://./../components/dialogs/MergeProjectDialog.tsx}) owns the
 * file-pick, the non-mutating `Labels.match` preview, and the skeleton-mismatch
 * block; this command is the thin, undoable apply step.
 *
 * Matchers come from {@link mergeIntoProjectMatchers}: videos by path, falling
 * back to an unambiguous filename (a donor may reference the same videos under
 * another path, or embed them in a pkg.slp); tracks by name, so shared
 * identities collapse instead of duplicating under io's IDENTITY default. The
 * frame conflict strategy comes from the dialog's radio.
 */

import type { Labels } from "@talmolab/sleap-io.js";
import { UpdateTopic } from "../types";
import type { Command } from "./types";
import type { CommandContext } from "./CommandContext";
import { toast } from "@/lib/notify";
import {
  mergeStrategyToFrameStrategy,
  mergeResultSummary,
  type MergeStrategyChoice,
} from "@/lib/mergeProject";
import { mergeIntoProjectMatchers } from "@/lib/mergeVideoMatch";

export const MergeIntoProjectCommand: Command = {
  name: "MergeIntoProject",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance],
  skipAutoSnapshot: true,
  async execute(ctx: CommandContext, params?: Record<string, unknown>) {
    const { labels } = ctx.state;
    if (!labels) return;

    const other = params?.other as Labels | undefined;
    if (!other) return;

    const choice = (params?.strategy as MergeStrategyChoice) ?? "smart";

    const snapshot = ctx.takeAllFramesSnapshot("MergeIntoProject", { projectLists: true });
    const result = await labels.merge(other, {
      ...mergeIntoProjectMatchers(),
      frame: mergeStrategyToFrameStrategy(choice),
    });
    ctx.pushUndoSnapshot(snapshot);
    ctx.state.markChanged();

    toast.success(mergeResultSummary(result));
  },
};
