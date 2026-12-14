/**
 * Box inference (#659): "Poses on Boxes" (sleap-nn 0.4 `predict --boxes`),
 * the rescore threshold, a DETR's inference input size, trimming instance
 * slots, Connect fields, and box detectors (saved with no skeleton) in
 * multi-skeleton plans.
 */
import { describe, it, expect } from "../bun-test";
import {
  Instance,
  LabeledFrame,
  Labels,
  PredictedBoundingBox,
  PredictedInstance,
  Skeleton,
  UserBoundingBox,
  Video,
} from "@talmolab/sleap-io.js";
import {
  buildInferenceArgs,
  framesExcludingUserLabeled,
  givenBoxesArg,
  listsFramesItself,
  perVideoProjectTarget,
  projectTargetFrames,
  userLabeledFramesOf,
} from "@/platform/inferenceArgs";
import { buildPostTrainingInferenceConfig } from "@/stores/trainingStore";
import { boxInferenceProblem, linkPosesToDrawnBoxes, projectWithSeedBoxes, restoreSeedBoxes, seedBoxCount, seedEmbedPairs, snapshotSeedBoxes } from "@/lib/boxInference";
import { relinkMergedAnnotations, repairAllBboxLinks } from "@/lib/bboxLinks";
import { dropPredictionsOnUserLabeledFrames, knownPredictionVideos } from "@/lib/predictionVideoMatch";
import { mergeOptionsFor } from "@/stores/inferenceStore";
import { MergePredictions } from "@/commands/editCommands";
import { CommandContext } from "@/commands/CommandContext";
import { useAppStore } from "@/stores/appStore";
import { headTypeMatches } from "@/lib/bboxModels";
import { pipelineModelsProblem } from "@/lib/modelDiscovery";
import { buildRemoteTrackSpecs } from "@/lib/remoteTrackSpec";
import { remoteIgnoredSettings } from "@/lib/remoteInferenceSupport";
import { planMultiSkeletonInference, pickModelsForSkeletons, type ModelInfo } from "@/lib/multiSkeletonInference";
import { sanitizeSavedInferenceSettings } from "@/lib/inferenceSettings";

const base = buildPostTrainingInferenceConfig({ modelType: "top_down_bbox", modelPaths: ["/m/ci"], inferenceTarget: "user_labeled", videoIndex: 0 });
const args = (over: Record<string, unknown>) => buildInferenceArgs({ ...base, ...over }, { dataPath: "/p.slp", outputPath: "/o.slp" });

function project() {
  const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, 480, 640, 1] }, openBackend: false });
  const inst = Instance.fromArray([[10, 10], [40, 30]], sk);
  const lf0 = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
  lf0.bboxes.push(new UserBoundingBox({ x1: 5, y1: 5, x2: 45, y2: 35, category: "mouse", instance: inst }));
  lf0.bboxes.push(new PredictedBoundingBox({ x1: 6, y1: 6, x2: 44, y2: 34, score: 0.8 }));
  const lf3 = new LabeledFrame({ video, frameIdx: 3 });
  lf3.bboxes.push(new UserBoundingBox({ x1: 100, y1: 100, x2: 150, y2: 140 }));
  const labels = new Labels({ labeledFrames: [lf0, lf3], skeletons: [sk], videos: [video] });
  return { labels, lf0, lf3, sk, video };
}

describe("Poses on Boxes: command line", () => {
  it("passes the seed boxes, never a video index or frame filter", () => {
    const gt = args({ pipeline: "pose-from-boxes", givenBoxes: "gt", excludeUserLabeled: true });
    expect(gt.slice(gt.indexOf("--boxes"), gt.indexOf("--boxes") + 2)).toEqual(["--boxes", "gt"]);
    for (const flag of ["--video_index", "--only_labeled_frames", "--exclude_user_labeled", "--frames"]) expect(gt).not.toContain(flag);
    const file = args({ pipeline: "pose-from-boxes", givenBoxes: "drawn", givenBoxesPath: "/tmp/seeds.slp", boxScoreThreshold: 0.3 });
    expect(file).toContain("/tmp/seeds.slp");
    expect(file[file.indexOf("--box_score_threshold") + 1]).toBe("0.3");
    expect(() => args({ pipeline: "pose-from-boxes", givenBoxes: "predicted" })).toThrow(/seed boxes/);
    expect(givenBoxesArg({ givenBoxes: "gt" })).toBe("gt");
  });

  it("sends the rescore threshold, a DETR input size and the trim opt-out where they apply", () => {
    const a = args({ pipeline: "top-down-bbox", modelPaths: ["/d", "/c"], rescore: true, rescoreThreshold: 0.3, inferMaxHeight: 480, inferMaxWidth: 640, trimInstances: false, precision: "fp16-encoder" });
    expect(a[a.indexOf("--rescore_threshold") + 1]).toBe("0.3");
    expect(a[a.indexOf("--max_height") + 1]).toBe("480");
    expect(a).toContain("--no-trim_instances");
    expect(a[a.indexOf("--precision") + 1]).toBe("fp16-encoder");
    const pose = args({ pipeline: "top-down", modelPaths: ["/c", "/ci"], inferMaxHeight: 480, trimInstances: false, rescoreThreshold: 0.3 });
    for (const flag of ["--max_height", "--no-trim_instances", "--rescore_threshold"]) expect(pose).not.toContain(flag);
  });

  it("remembers the box options, but not a run's seed file", () => {
    const saved = sanitizeSavedInferenceSettings({ givenBoxes: "drawn", boxScoreThreshold: 0.2, trimInstances: false, givenBoxesPath: "/tmp/x.slp" });
    expect(saved.givenBoxes).toBe("drawn");
    expect(saved.trimInstances).toBe(false);
    expect("givenBoxesPath" in saved).toBe(false);
  });
});

describe("Poses on Boxes: seed boxes", () => {
  it("seeds a copy of the project: predicted boxes as they are, drawn boxes as score-1 predicted copies", () => {
    const { labels, lf0 } = project();
    expect(projectWithSeedBoxes(labels, "predicted")).toBe(labels);
    const drawn = projectWithSeedBoxes(labels, "drawn");
    expect(drawn).not.toBe(labels);
    expect(drawn.videos).toBe(labels.videos);
    const f0 = drawn.labeledFrames[0];
    // The user box stays, the old predicted box is left out, a predicted copy of the drawn box is added.
    expect(f0.bboxes.map((b) => [b.isPredicted, b.isPredicted ? (b as PredictedBoundingBox).score : null, b.x1] as const)).toEqual([[false, null, 5], [true, 1, 5]]);
    expect(f0.instances[0]).toBe(lf0.instances[0]);
    // The project itself is unchanged.
    expect(lf0.bboxes).toHaveLength(2);
    expect(drawn.labeledFrames[1].bboxes.filter((b) => b.isPredicted)).toHaveLength(1);
    expect([seedBoxCount(labels, "predicted"), seedBoxCount(labels, "drawn"), seedBoxCount(labels, "gt")]).toEqual([1, 2, 1]);
  });

  it("re-embeds only frames whose images live in the project", () => {
    const { labels } = project();
    // A video with a file of its own stays a reference.
    expect(seedEmbedPairs(labels)).toBe(false);
  });

  it("merges a copy run's videos by position", () => {
    const { video } = project();
    const other = new Video({ filename: "/tmp/sleap_inference_boxes_1.slp", backendMetadata: { shape: [10, 480, 640, 1] }, openBackend: false });
    expect(knownPredictionVideos([other], [video], "copy").get(other)).toBe(video);
    expect(knownPredictionVideos([other], [video], "project").size).toBe(0);
  });

  it("hands each pose seeded by a drawn box to that box, and drops the copy", () => {
    const { labels, lf3, sk } = project();
    const pose = PredictedInstance.fromArray([[110, 110], [140, 130]], sk, 0.9);
    lf3.instances.push(pose);
    lf3.bboxes.push(new PredictedBoundingBox({ x1: 100, y1: 100, x2: 150, y2: 140, score: 1, instance: pose }));
    expect(linkPosesToDrawnBoxes(labels)).toBe(1);
    expect(lf3.bboxes).toHaveLength(1);
    expect(lf3.bboxes[0].isPredicted).toBe(false);
    expect(lf3.bboxes[0].instance).toBe(pose);
    // Other predicted boxes stay.
    expect(labels.labeledFrames[0].bboxes.filter((b) => b.isPredicted)).toHaveLength(1);
  });

  it("refuses what can't run", () => {
    expect(boxInferenceProblem({ pipeline: "pose-from-boxes", givenBoxes: "drawn" }, { remote: true, sleapNnVersion: "0.4.0a3" })).toMatch(/this computer/);
    expect(boxInferenceProblem({ pipeline: "pose-from-boxes", givenBoxes: "predicted" }, { remote: false, sleapNnVersion: "0.4.0a3", seedCount: 0 })).toMatch(/no predicted boxes/);
    expect(boxInferenceProblem({ pipeline: "pose-from-boxes", givenBoxes: "gt" }, { remote: false, sleapNnVersion: "0.4.0a3", seedCount: 2, exportedModel: true })).toMatch(/exported/);
    expect(boxInferenceProblem({ pipeline: "top-down-bbox", trimInstances: false }, { remote: false, sleapNnVersion: "0.4.0a2" })).toMatch(/0\.4\.0a3/);
    expect(boxInferenceProblem({ pipeline: "top-down-bbox", trimInstances: false }, { remote: false, sleapNnVersion: "0.4.0a3" })).toBeNull();
  });

  it("needs one box-crop pose model", () => {
    const box = { headKey: "centered_instance", cropMode: "bbox" as const };
    const fixed = { headKey: "centered_instance", cropMode: "fixed" as const };
    expect(headTypeMatches("box_crop_model", box)).toBe(true);
    expect(headTypeMatches("box_crop_model", { headKey: "multi_class_topdown", cropMode: "bbox" as const })).toBe(true);
    expect(headTypeMatches("box_crop_model", { ...fixed, centroidMethod: "bbox_center" })).toBe(true);
    expect(headTypeMatches("box_crop_model", fixed)).toBe(false);
    expect(pipelineModelsProblem("pose-from-boxes", [box])).toBeNull();
    expect(pipelineModelsProblem("pose-from-boxes", [fixed])).toMatch(/Missing: Box-crop pose model/);
  });

  // sleap-nn: "pass only the crop model, not the bbox_detr model too".
  it("refuses a box detector (or a second pose model) next to the crop model", () => {
    const box = { headKey: "centered_instance", cropMode: "bbox" as const };
    const detector = { headKey: "bbox_detr" };
    expect(pipelineModelsProblem("pose-from-boxes", [detector, box])).toMatch(/Remove Box Detector/);
    expect(pipelineModelsProblem("pose-from-boxes", [box, box])).toMatch(/Remove a second pose model/);
    // The detector alone is still reported as the missing pose model.
    expect(pipelineModelsProblem("pose-from-boxes", [detector])).toMatch(/Missing: Box-crop pose model/);
  });
});

describe("Merging box predictions", () => {
  // The project has a detector's box; sleap-nn returns the box (bare: no
  // source or category) linked to the pose it predicted in it.
  function run() {
    const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
    const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, 480, 640, 1] }, openBackend: false });
    const user = Instance.fromArray([[10, 10], [40, 30]], sk);
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [user] });
    lf.bboxes.push(new PredictedBoundingBox({ x1: 6, y1: 6, x2: 44, y2: 34, score: 0.8, source: "det.bbox", category: "mouse", instance: user, metadata: { match_iou: 0.7 } }));
    const labels = new Labels({ skeletons: [sk], videos: [video], labeledFrames: [lf] });

    const psk = new Skeleton({ nodes: ["a", "b"], name: "s" });
    const pose = PredictedInstance.fromArray([[11, 11], [39, 29]], psk, 0.8);
    const plf = new LabeledFrame({ video, frameIdx: 0, instances: [pose] });
    plf.bboxes.push(new PredictedBoundingBox({ x1: 6, y1: 6, x2: 44, y2: 34, score: 0.8, instance: pose }));
    const predictions = new Labels({ skeletons: [psk], videos: [video], labeledFrames: [plf] });
    return { labels, predictions, lf };
  }

  async function merge(frame: "replace_predictions" | "keep_both") {
    const { labels, predictions, lf } = run();
    const seeds = snapshotSeedBoxes(labels);
    await labels.merge(predictions, { track: "name", video: "basename", frame });
    relinkMergedAnnotations(labels);
    repairAllBboxLinks(labels);
    restoreSeedBoxes(labels, seeds);
    return lf;
  }

  it("keeps each merged box linked to its merged pose", async () => {
    const lf = await merge("replace_predictions");
    const box = lf.bboxes.find((b) => b.isPredicted)!;
    expect(box.instance).toBeInstanceOf(PredictedInstance);
    expect(lf.instances).toContain(box.instance!);
  });

  it("gives a replaced seed box's source, category and metadata back to its copy", async () => {
    const lf = await merge("replace_predictions");
    expect(lf.bboxes).toHaveLength(1);
    expect(lf.bboxes[0].source).toBe("det.bbox");
    expect(lf.bboxes[0].category).toBe("mouse");
    expect(lf.bboxes[0].metadata).toEqual({ match_iou: 0.7 });
  });

  it("keeps the seed box, not a twin, when predictions are kept", async () => {
    const lf = await merge("keep_both");
    expect(lf.bboxes).toHaveLength(1);
    expect(lf.bboxes[0].source).toBe("det.bbox");
  });
});

describe("Connect and multi-skeleton", () => {
  it("sends the box options to a worker, listed as unapplied without full support", () => {
    const cfg = { ...base, pipeline: "top-down-bbox" as const, modelPaths: ["/d", "/c"], rescore: true, rescoreThreshold: 0.3, inferMaxWidth: 640, trimInstances: false };
    const ctx = { dataPath: "/w.slp", pathMappings: {}, videoFrameCounts: [10], currentFrameIdx: 0, activeVideoFrameCount: 10 };
    const spec = buildRemoteTrackSpecs(cfg, ctx)[0];
    expect([spec.rescore_threshold, spec.max_width, spec.trim_instances]).toEqual([0.3, 640, false]);
    expect(remoteIgnoredSettings(cfg)).toEqual(expect.arrayContaining(["Rescore keypoint threshold", "Detector input size", "Trim unused instance slots: off"]));
  });

  it("pairs a detector saved with no skeleton with each skeleton's box-crop model", () => {
    const mouse = new Skeleton({ nodes: ["nose", "tail"], name: "mouse" });
    const pellet = new Skeleton({ nodes: ["center"], name: "pellet" });
    const det: ModelInfo = { path: "/m/det", headKey: "bbox_detr", cropMode: "fixed", nodeNames: [] };
    const ci: ModelInfo = { path: "/m/ci", headKey: "centered_instance", cropMode: "bbox", nodeNames: ["nose", "tail"] };
    const plan = planMultiSkeletonInference([det, ci], [mouse, pellet]);
    expect(plan.problem).toBeNull();
    expect(plan.runs.map((r) => [r.skeletonName, r.pipeline, r.modelPaths])).toEqual([["mouse", "top-down-bbox", ["/m/det", "/m/ci"]]]);
    expect(plan.models.map((m) => [m.path, m.skeletonName])).toEqual([["/m/det", "mouse"], ["/m/ci", "mouse"]]);
    const alone = planMultiSkeletonInference([det], [mouse, pellet]);
    expect(alone.models[0].reason).toMatch(/no skeleton/);
    expect(pickModelsForSkeletons([det, ci], [mouse, pellet])).toEqual(["/m/det", "/m/ci"]);
  });
});

// sleap-nn's --exclude_user_labeled only skips frames with a user pose, so a
// box detector also predicted every frame whose boxes the user drew.
describe("Exclude user-labeled frames on a box detector", () => {
  function project() {
    const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, 480, 640, 1] }, openBackend: false });
    const drawn = new LabeledFrame({ video, frameIdx: 0 });
    drawn.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10 }));
    // A frame with only an earlier run's box: not user-labeled.
    const predictedOnly = new LabeledFrame({ video, frameIdx: 1 });
    predictedOnly.bboxes.push(new PredictedBoundingBox({ x1: 0, y1: 0, x2: 9, y2: 9, score: 0.5 }));
    const labels = new Labels({ videos: [video], labeledFrames: [drawn, predictedOnly] });
    // The output: a box on each of frames 0, 1 and 2, on a video of the same name.
    const pvideo = new Video({ filename: "/worker/main.mp4", backendMetadata: { shape: [10, 480, 640, 1] }, openBackend: false });
    const predictions = new Labels({
      videos: [pvideo],
      labeledFrames: [0, 1, 2].map((frameIdx) => {
        const lf = new LabeledFrame({ video: pvideo, frameIdx });
        lf.bboxes.push(new PredictedBoundingBox({ x1: 1, y1: 1, x2: 11, y2: 11, score: 0.9 }));
        return lf;
      }),
    });
    return { labels, predictions, video };
  }

  it("drops the run's frames the project counts as user-labeled", async () => {
    const { labels, predictions } = project();
    expect(await dropPredictionsOnUserLabeledFrames(predictions, labels, 0)).toBe(1);
    expect(predictions.labeledFrames.map((f) => f.frameIdx)).toEqual([1, 2]);
  });

  it("merges nothing onto a frame with drawn boxes, the rest as usual", async () => {
    useAppStore.setState(useAppStore.getInitialState());
    const { labels, predictions, video } = project();
    useAppStore.getState().setLabels(labels, "t.slp");
    await new CommandContext().execute(MergePredictions, { predictions, mode: "replace", videoTarget: 0, skipUserLabeled: true });
    const boxes = (f: number) => labels.find({ video, frameIdx: f })[0]?.bboxes.map((b) => (b.isPredicted ? `p${(b as PredictedBoundingBox).score}` : "user")) ?? [];
    expect(boxes(0)).toEqual(["user"]);
    expect(boxes(1)).toEqual(["p0.9"]);
    expect(boxes(2)).toEqual(["p0.9"]);
  });

  it("is on only for a box detector run with the option set", () => {
    expect(mergeOptionsFor({ excludeUserLabeled: true, pipeline: "bbox", trackOnly: false }).skipUserLabeled).toBe(true);
    expect(mergeOptionsFor({ excludeUserLabeled: false, pipeline: "bbox", trackOnly: false }).skipUserLabeled).toBe(false);
    // A pose model may still be wanted on a frame with only drawn boxes.
    expect(mergeOptionsFor({ excludeUserLabeled: true, pipeline: "top-down-bbox", trackOnly: false }).skipUserLabeled).toBe(false);
  });
});

// sleap-nn's --exclude_user_labeled counts only frames with a user pose, so a
// box detector run lists the frames itself: the target's frames minus the ones
// with drawn boxes, as --video_index + --frames on the project file.
describe("Exclude user-labeled frames: the app lists a box detector's frames", () => {
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [3000, 480, 640, 1] }, openBackend: false });
  const other = new Video({ filename: "/v/b.mp4", backendMetadata: { shape: [100, 480, 640, 1] }, openBackend: false });
  function project() {
    const drawn = (f: number) => {
      const lf = new LabeledFrame({ video, frameIdx: f });
      lf.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10 }));
      return lf;
    };
    const predictedOnly = new LabeledFrame({ video, frameIdx: 256 });
    predictedOnly.bboxes.push(new PredictedBoundingBox({ x1: 0, y1: 0, x2: 9, y2: 9, score: 0.5 }));
    return {
      labeledFrames: [drawn(0), drawn(128), predictedOnly],
      suggestions: [0, 1, 128, 129, 256, 257].map((frameIdx) => ({ video, frameIdx })).concat([{ video: other, frameIdx: 5 }]),
    } as never;
  }

  it("lists a video's suggested frames without the ones with drawn boxes", () => {
    const labels = project();
    expect([...userLabeledFramesOf(labels, video)].sort((a, b) => a - b)).toEqual([0, 128]);
    const targetFrames = projectTargetFrames(labels, video, "suggestions");
    expect(targetFrames).toEqual([0, 1, 128, 129, 256, 257]);
    expect(
      framesExcludingUserLabeled({ frameRange: "suggestions" }, { nFrames: 3000, userLabeledFrames: userLabeledFramesOf(labels, video), targetFrames }),
    ).toEqual([1, 129, 256, 257]);
    expect(projectTargetFrames(labels, video, "predicted")).toEqual([256]);
    expect(projectTargetFrames(labels, video, "user_labeled")).toEqual([0, 128]);
  });

  it("sends them as --video_index + --frames, without sleap-nn's own frame flags", () => {
    const a = args({ pipeline: "bbox", frameRange: "suggestions", videoIndex: 0, excludeUserLabeled: true });
    const withFrames = buildInferenceArgs(
      { ...base, pipeline: "bbox", frameRange: "suggestions", videoIndex: 0, excludeUserLabeled: true },
      { dataPath: "/p.slp", outputPath: "/o.slp", frames: [1, 129, 256, 257] },
    );
    expect(a).toContain("--only_suggested_frames");
    expect(withFrames).toContain("--frames");
    expect(withFrames[withFrames.indexOf("--frames") + 1]).toBe("1,129,256,257");
    expect(withFrames[withFrames.indexOf("--video_index") + 1]).toBe("0");
    expect(withFrames).not.toContain("--only_suggested_frames");
    expect(withFrames).not.toContain("--exclude_user_labeled");
  });

  it("only for a box detector with the option on; project targets then run per video", () => {
    const cfg = { excludeUserLabeled: true, pipeline: "bbox" as const, trackOnly: false, videoIndex: "all" as const, frameRange: "suggestions" as const };
    expect(listsFramesItself(cfg)).toBe(true);
    expect(perVideoProjectTarget(cfg)).toBe(true);
    expect(perVideoProjectTarget({ ...cfg, frameRange: "video" as never })).toBe(false);
    expect(perVideoProjectTarget({ ...cfg, excludeUserLabeled: false })).toBe(false);
    // Pose models: sleap-nn's own filter already skips frames with user poses.
    expect(listsFramesItself({ ...cfg, pipeline: "top-down" })).toBe(false);
  });
});
