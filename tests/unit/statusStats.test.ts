/**
 * Tests for the status-bar stat helpers (pure logic ported from PyQt
 * updateStatusMessage / get_labeled_frame_count / get_instances_to_show).
 */
import { describe, it, expect } from "../bun-test";
import { instancesToShowCount, computeStatusStats, formatLabeledCount } from "@/lib/statusStats";
import type { Labels, Video, LabeledFrame } from "@/types";
import { Instance, LabeledFrame as RealLabeledFrame, PredictedInstance, Skeleton, Track, Video as RealVideo } from "@talmolab/sleap-io.js";

/** A labeled frame whose getters mimic sleap-io.js semantics. */
function mockLF(opts: {
  video: Video;
  user?: number;
  unusedPred?: number;
  hasUser?: boolean;
  hasPred?: boolean;
  isNegative?: boolean;
}): LabeledFrame {
  return {
    video: opts.video,
    userInstances: new Array(opts.user ?? 0).fill({}),
    unusedPredictions: new Array(opts.unusedPred ?? 0).fill({}),
    hasUserInstances: opts.hasUser ?? (opts.user ?? 0) > 0,
    hasPredictedInstances: opts.hasPred ?? false,
    isNegative: opts.isNegative ?? false,
    // io.js: any user labeling, a negative flag included (matches sleap-io).
    isUserLabeled: (opts.hasUser ?? (opts.user ?? 0) > 0) || (opts.isNegative ?? false),
  } as unknown as LabeledFrame;
}

const vidA = { filename: "a.mp4", shape: [100, 1, 1, 1] } as unknown as Video;
const vidB = { filename: "b.mp4", shape: [50, 1, 1, 1] } as unknown as Video;

function mockLabels(videos: Video[], frames: LabeledFrame[]): Labels {
  return { videos, labeledFrames: frames } as unknown as Labels;
}

describe("instancesToShowCount", () => {
  it("returns 0 for null frame", () => {
    expect(instancesToShowCount(null)).toBe(0);
  });

  // Real frames: the rule is PyQt's get_unused_predictions (lib/usedPredictions).
  const sk = new Skeleton({ nodes: ["a"], name: "s" });
  const v = new RealVideo({ filename: "/v/a.mp4", backendMetadata: { shape: [5, 8, 8, 1] }, openBackend: false });
  const pred = (track?: Track) => {
    const p = PredictedInstance.fromArray([[1, 1]], sk, 0.9);
    if (track) p.track = track;
    return p;
  };
  const user = (from?: PredictedInstance, track?: Track) => {
    const u = new Instance({ skeleton: sk, points: Instance.fromArray([[1, 1]], sk).points, fromPredicted: from ?? null });
    if (track) u.track = track;
    return u;
  };

  it("counts user instances plus unused predictions", () => {
    const lf = new RealLabeledFrame({ video: v, frameIdx: 0, instances: [user(), user(), pred()] });
    expect(instancesToShowCount(lf)).toBe(3);
  });

  it("excludes predictions superseded by a user instance (only unused counted)", () => {
    const p = pred();
    const lf = new RealLabeledFrame({ video: v, frameIdx: 0, instances: [user(p), p] });
    expect(instancesToShowCount(lf)).toBe(1);
  });

  it("counts a tracked prediction no user instance took over", () => {
    // sleap-io.js's own getter counted this one as used (its own track).
    const lf = new RealLabeledFrame({ video: v, frameIdx: 0, instances: [pred(new Track("a"))] });
    expect(instancesToShowCount(lf)).toBe(1);
  });

  it("on a tracked frame, a user instance on a prediction's track takes it over", () => {
    const t = new Track("a");
    const lf = new RealLabeledFrame({ video: v, frameIdx: 0, instances: [user(undefined, t), pred(t), pred(new Track("b"))] });
    expect(instancesToShowCount(lf)).toBe(2);
  });
});

describe("computeStatusStats", () => {
  it("returns zeros / -1 for null labels", () => {
    const s = computeStatusStats(null, null, null);
    expect(s).toEqual({
      videoIndex: -1,
      totalVideos: 0,
      userInVideo: 0,
      userInProject: 0,
      negativeInVideo: 0,
      negativeInProject: 0,
      predictedInVideo: 0,
      predictedPct: 0,
    });
  });

  it("finds the video index by reference identity", () => {
    const labels = mockLabels([vidA, vidB], []);
    expect(computeStatusStats(labels, vidB, 50).videoIndex).toBe(1);
    expect(computeStatusStats(labels, vidA, 100).videoIndex).toBe(0);
    expect(computeStatusStats(labels, vidB, 50).totalVideos).toBe(2);
  });

  it("counts user frames in-video and in-project", () => {
    const frames = [
      mockLF({ video: vidA, user: 1, hasUser: true }),
      mockLF({ video: vidA, user: 1, hasUser: true }),
      mockLF({ video: vidB, user: 1, hasUser: true }),
      mockLF({ video: vidA, user: 0, hasUser: false }), // not user-labeled
    ];
    const labels = mockLabels([vidA, vidB], frames);
    const s = computeStatusStats(labels, vidA, 100);
    expect(s.userInVideo).toBe(2);
    expect(s.userInProject).toBe(3);
  });

  it("counts predicted frames in-video and computes percentage", () => {
    const frames = [
      mockLF({ video: vidA, hasPred: true }),
      mockLF({ video: vidA, hasPred: true }),
      mockLF({ video: vidB, hasPred: true }),
    ];
    const labels = mockLabels([vidA, vidB], frames);
    const s = computeStatusStats(labels, vidA, 100);
    expect(s.predictedInVideo).toBe(2);
    expect(s.predictedPct).toBeCloseTo(2.0, 5); // 2/100*100
  });

  it("predictedPct is 0 when totalFrames is null or 0", () => {
    const labels = mockLabels([vidA], [mockLF({ video: vidA, hasPred: true })]);
    expect(computeStatusStats(labels, vidA, null).predictedPct).toBe(0);
    expect(computeStatusStats(labels, vidA, 0).predictedPct).toBe(0);
  });

  it("counts negative frames as labeled, like SLEAP #2894, and reports how many", () => {
    const frames = [
      mockLF({ video: vidA, user: 1 }),
      mockLF({ video: vidA, isNegative: true }),
      mockLF({ video: vidB, isNegative: true }),
      mockLF({ video: vidB, hasPred: true }), // predictions only: not labeled
    ];
    const s = computeStatusStats(mockLabels([vidA, vidB], frames), vidA, 100);
    expect(s.userInVideo).toBe(2);
    expect(s.userInProject).toBe(3);
    expect(s.negativeInVideo).toBe(1);
    expect(s.negativeInProject).toBe(2);
  });
});

describe("formatLabeledCount", () => {
  it("adds SLEAP's negative-frame note only when there are any", () => {
    expect(formatLabeledCount(6, 0)).toBe("6");
    expect(formatLabeledCount(6, 1)).toBe("6 (1 negative frame)");
    expect(formatLabeledCount(1234, 2)).toBe(`${(1234).toLocaleString()} (2 negative frames)`);
  });
});
