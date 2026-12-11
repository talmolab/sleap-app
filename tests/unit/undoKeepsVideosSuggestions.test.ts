/**
 * Adding/removing a video and editing suggestions aren't undo steps (legacy
 * SLEAP has no undo at all). Every undo snapshot used to carry the video and
 * suggestion lists and put them back, so undoing an instance edit dropped a
 * video added or suggestions generated after it, and the next save kept the
 * loss. Now only a step that changes those lists (a merge, the edit-list
 * label shift) records and restores them.
 */

import { describe, it, expect, beforeEach } from "../bun-test";
import { Labels, LabeledFrame, PredictedInstance, Skeleton, SuggestionFrame, Video } from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import { AddInstance, MergePredictions } from "@/commands/editCommands";
import { installSkeletonUndoInterceptor } from "@/commands/skeletonCommands";
import { useAppStore } from "@/stores/appStore";
import { ApplyAiEdits, planEdits } from "@/automation/edits";

const skeleton = new Skeleton({ nodes: ["a", "b"], edges: [["a", "b"]] });

function video(name: string): Video {
  const v = new Video({ filename: name, openBackend: false });
  (v as unknown as { shape: number[] }).shape = [100, 64, 64, 1];
  return v;
}

let ctx: CommandContext;
let labels: Labels;
let v1: Video;

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  ctx = new CommandContext();
  installSkeletonUndoInterceptor(ctx);
  v1 = video("v1.mp4");
  labels = new Labels({ videos: [v1], skeletons: [skeleton] });
  useAppStore.getState().setLabels(labels, "test.slp");
  useAppStore.setState({ video: v1, frameIdx: 0, labeledFrame: null, instance: null, skeleton });
});

/** What the Videos panel's Add Videos and the Suggestions panel do. */
function addVideoAndSuggestions(): Video {
  const v2 = video("v2.mp4");
  labels.addVideo(v2);
  labels.reindex();
  labels.suggestions = [new SuggestionFrame({ video: v2, frameIdx: 3 })];
  return v2;
}

describe("undo leaves videos and suggestions alone", () => {
  it("undoing an edit keeps a video and suggestions added after it", async () => {
    await ctx.execute(AddInstance);
    expect(labels.labeledFrames[0]?.instances.length).toBe(1);
    const v2 = addVideoAndSuggestions();

    ctx.undo();
    expect(labels.labeledFrames[0]?.instances.length ?? 0).toBe(0);
    expect(labels.videos).toEqual([v1, v2]);
    expect(labels.suggestions.map((s) => s.video)).toEqual([v2]);

    ctx.redo();
    expect(labels.labeledFrames[0]?.instances.length).toBe(1);
    expect(labels.videos).toEqual([v1, v2]);
    expect(labels.suggestions).toHaveLength(1);
  });

  it("undoing an edit doesn't bring back cleared suggestions", async () => {
    labels.suggestions = [new SuggestionFrame({ video: v1, frameIdx: 5 })];
    await ctx.execute(AddInstance);
    labels.suggestions = [];
    ctx.undo();
    expect(labels.suggestions).toEqual([]);
  });

  // AI edits are one undo step; one that adds suggestions records them.
  it("undoing AI edits that added suggestions removes them, and keeps a video added after", async () => {
    const plan = planEdits(labels, [{ op: "add_suggestions", video: 0, frames: [4, 9] }]);
    expect(plan.changesSuggestions).toBe(true);
    await ctx.execute(ApplyAiEdits, { plan, label: "AI: add suggestions" });
    expect(labels.suggestions.map((s) => s.frameIdx)).toEqual([4, 9]);
    const v2 = video("v2.mp4");
    labels.addVideo(v2);

    ctx.undo();
    expect(labels.suggestions).toEqual([]);
    expect(labels.videos).toEqual([v1, v2]);
    ctx.redo();
    expect(labels.suggestions.map((s) => s.frameIdx)).toEqual([4, 9]);
  });

  // A merge does change the lists, so its undo still removes what it added.
  it("undoing Merge Predictions still removes a video the merge added", async () => {
    const v3 = video("v3.mp4");
    const predictions = new Labels({
      videos: [v3],
      skeletons: [skeleton],
      labeledFrames: [
        new LabeledFrame({
          video: v3,
          frameIdx: 2,
          instances: [PredictedInstance.fromNumpy({ pointsData: [[1, 1], [2, 2]], skeleton, score: 0.9 })],
        }),
      ],
    });
    await ctx.execute(MergePredictions, { predictions, mode: "keep" });
    const added = labels.videos.length > 1;
    ctx.undo();
    expect(labels.videos).toEqual([v1]);
    // Only meaningful if the merge appended the video (no basename match).
    expect(added).toBe(true);
  });
});
