import { describe, it, expect } from "../bun-test";
import { buildRemoteTrackSpecs, type RemoteTrackSpecContext } from "@/lib/remoteTrackSpec";
import { buildPostTrainingInferenceConfig } from "@/stores/trainingStore";
import type { InferenceConfig } from "@/stores/inferenceStore";

function makeConfig(frameRange: InferenceConfig["frameRange"], videoIndex: number | "all" = "all") {
  return {
    ...buildPostTrainingInferenceConfig({
      modelType: "single_animal",
      modelPaths: ["/worker/model"],
      inferenceTarget: typeof frameRange === "string" ? frameRange : "all_videos",
      videoIndex,
    }),
    frameRange,
  };
}

function makeCtx(overrides: Partial<RemoteTrackSpecContext> = {}): RemoteTrackSpecContext {
  return {
    dataPath: "/worker/labels.slp",
    pathMappings: {},
    videoFrameCounts: [100, 100, 100],
    currentFrameIdx: 5,
    activeVideoFrameCount: 100,
    ...overrides,
  };
}

describe("buildRemoteTrackSpecs — unrestricted (allowedVideoIndices omitted, existing behavior)", () => {
  it("'all_videos': one spec per video, pinned by video_index with no frames, so each predicts every frame", () => {
    const specs = buildRemoteTrackSpecs(makeConfig("all_videos"), makeCtx());
    expect(specs.map((s) => s.video_index)).toEqual([0, 1, 2]);
    expect(specs.every((s) => s.frames === undefined && s.frame_filter === undefined)).toBe(true);
  });

  it("'all_videos' track-only keeps one bare spec: retracking needs only the existing instances", () => {
    const specs = buildRemoteTrackSpecs({ ...makeConfig("all_videos"), trackOnly: true }, makeCtx());
    expect(specs).toHaveLength(1);
    expect(specs[0].video_index).toBeUndefined();
  });

  it("'suggestions': one spec, frame_filter 'suggested', no video_index", () => {
    const specs = buildRemoteTrackSpecs(makeConfig("suggestions"), makeCtx());
    expect(specs).toHaveLength(1);
    expect(specs[0].frame_filter).toBe("suggested");
    expect(specs[0].video_index).toBeUndefined();
  });

  it("'video': one spec pinned to the current video index", () => {
    const specs = buildRemoteTrackSpecs(makeConfig("video", 1), makeCtx());
    expect(specs).toEqual([expect.objectContaining({ video_index: 1 })]);
  });

  it("'frame': one spec with the current frame and video index", () => {
    const specs = buildRemoteTrackSpecs(makeConfig("frame", 2), makeCtx({ currentFrameIdx: 42 }));
    expect(specs).toEqual([expect.objectContaining({ video_index: 2, frames: "42" })]);
  });

  it("'random': one spec per non-empty video, each with sampled frames", () => {
    const specs = buildRemoteTrackSpecs(
      makeConfig("random"),
      makeCtx({ videoFrameCounts: [10, 0, 10], random: () => 0.5 }),
    );
    expect(specs.map((s) => s.video_index)).toEqual([0, 2]); // video 1 skipped (empty)
  });

  it("a frame-range object target: one spec with 'start-end' frames pinned to the current video", () => {
    const specs = buildRemoteTrackSpecs(makeConfig({ start: 10, end: 20 }, 0), makeCtx());
    expect(specs).toEqual([expect.objectContaining({ video_index: 0, frames: "10-20" })]);
  });
});

describe("buildRemoteTrackSpecs — allowedVideoIndices (PR3a restricted-coverage post-training inference)", () => {
  it("an all-scope target emits one spec per allowed video, each pinned via video_index", () => {
    const specs = buildRemoteTrackSpecs(
      makeConfig("suggestions"),
      makeCtx({ allowedVideoIndices: [0, 2] }),
    );
    expect(specs.map((s) => s.video_index)).toEqual([0, 2]);
    expect(specs.every((s) => s.frame_filter === "suggested")).toBe(true);
  });

  it("an all-scope target with no allowed videos returns no specs", () => {
    const specs = buildRemoteTrackSpecs(makeConfig("all_videos"), makeCtx({ allowedVideoIndices: [] }));
    expect(specs).toEqual([]);
  });

  it("'random' additionally filters out disallowed videos (on top of the existing empty-video filter)", () => {
    const specs = buildRemoteTrackSpecs(
      makeConfig("random"),
      makeCtx({ videoFrameCounts: [10, 10, 10], allowedVideoIndices: [1], random: () => 0.5 }),
    );
    expect(specs.map((s) => s.video_index)).toEqual([1]);
  });

  it("a single-video target whose video is allowed is unchanged", () => {
    const specs = buildRemoteTrackSpecs(
      makeConfig("video", 1),
      makeCtx({ allowedVideoIndices: [0, 1] }),
    );
    expect(specs).toEqual([expect.objectContaining({ video_index: 1 })]);
  });

  it("a single-video target whose video is NOT allowed is dropped entirely", () => {
    const specs = buildRemoteTrackSpecs(
      makeConfig("video", 1),
      makeCtx({ allowedVideoIndices: [0, 2] }),
    );
    expect(specs).toEqual([]);
  });

  it("a frame-range object target on a disallowed video is dropped", () => {
    const specs = buildRemoteTrackSpecs(
      makeConfig({ start: 10, end: 20 }, 1),
      makeCtx({ allowedVideoIndices: [0] }),
    );
    expect(specs).toEqual([]);
  });
});

describe("buildRemoteTrackSpecs — sleap-nn 0.4 / track_options_v2 fields", () => {
  it("preserves DARK refinement, precision, flip_test, rescore, slp_version, and centroid_only (bbox_nms_iou: box pipelines only)", () => {
    const specs = buildRemoteTrackSpecs(
      {
        ...makeConfig("video", 0),
        pipeline: "centroid",
        centroidOutput: "centroid",
        integralRefinement: "dark",
        precision: "bf16",
        uploadBatches: true,
        flipTest: true,
        rescore: true,
        bboxNmsIou: 0.45,
        slpVersion: "v3",
        tracking: true,
      },
      makeCtx(),
    );
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({
      integral_refinement: "dark",
      integral_patch_size: undefined,
      precision: "bf16",
      upload_batches: true,
      flip_test: true,
      rescore: true,
      // A centroid model has no box stage (box pipelines: see bboxPairs.test.ts).
      bbox_nms_iou: undefined,
      slp_version: "v3",
      centroid_only: true,
      centroid_output: "centroid",
      tracker: undefined,
    });
  });

  it("omits all 5 predict_options_v3 fields when unset or at defaults", () => {
    const v3Keys = [
      "bbox_vis_beta",
      "probpose_threshold",
      "chirality_view",
      "pose_nms_oks_threshold",
      "pose_nms_box_iou",
    ] as const;

    const [unsetSpec] = buildRemoteTrackSpecs(makeConfig("video", 0), makeCtx());
    for (const key of v3Keys) {
      expect(key in unsetSpec).toBe(false);
      expect(unsetSpec[key]).toBeUndefined();
    }

    const [defaultSpec] = buildRemoteTrackSpecs(
      {
        ...makeConfig("video", 0),
        bboxVisBeta: 0,
        probposeThreshold: 0,
        chiralityView: "auto",
        poseNmsOksThreshold: null,
        poseNmsBoxIou: 0.6,
      },
      makeCtx(),
    );
    const wire = JSON.parse(JSON.stringify(defaultSpec)) as Record<string, unknown>;
    for (const key of v3Keys) {
      expect(key in defaultSpec).toBe(false);
      expect(key in wire).toBe(false);
    }
  });

  it("forwards exact snake_case predict_options_v3 fields only when non-default", () => {
    const [spec] = buildRemoteTrackSpecs(
      {
        ...makeConfig("video", 0),
        bboxVisBeta: 0.5,
        probposeThreshold: 0.2,
        chiralityView: "negative",
        poseNmsOksThreshold: 0.7,
        poseNmsBoxIou: 0.45,
      },
      makeCtx(),
    );
    expect(spec).toMatchObject({
      bbox_vis_beta: 0.5,
      probpose_threshold: 0.2,
      chirality_view: "negative",
      pose_nms_oks_threshold: 0.7,
      pose_nms_box_iou: 0.45,
    });

    // poseNmsOksThreshold === 0 is valid and forwarded; poseNmsBoxIou === 0.6 stays omitted
    const [zeroSpec] = buildRemoteTrackSpecs(
      {
        ...makeConfig("video", 0),
        poseNmsOksThreshold: 0,
        poseNmsBoxIou: 0.6,
      },
      makeCtx(),
    );
    expect(zeroSpec.pose_nms_oks_threshold).toBe(0);
    expect("pose_nms_box_iou" in zeroSpec).toBe(false);
  });
});
