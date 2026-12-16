/**
 * A run's ground truth with several skeletons (a pre-per-skeleton run on a
 * mouse + pellet project): metrics columns are read against the skeleton they
 * describe, not `skeletons[0]`.
 */
import { describe, it, expect } from "../bun-test";
import { Instance, LabeledFrame, Labels, PredictedInstance, Skeleton, Video } from "@talmolab/sleap-io.js";
import { linkPredictions } from "@/lib/metrics/confidence";

function project() {
  const pellet = new Skeleton({ nodes: ["centroid"], name: "pellet" });
  const mouse = new Skeleton({ nodes: ["head", "body", "tail"], name: "mouse" });
  const video = new Video({ filename: "/v/arena.mp4", openBackend: false });
  const gtMouse = Instance.fromNumpy({ pointsData: [[10, 10], [20, 20], [30, 30]], skeleton: mouse });
  const gtPellet = Instance.fromNumpy({ pointsData: [[200, 200]], skeleton: pellet });
  const gt = new Labels({
    videos: [video],
    skeletons: [pellet, mouse], // the pellet first: skeletons[0] would be wrong
    labeledFrames: [new LabeledFrame({ video, frameIdx: 0, instances: [gtPellet, gtMouse] })],
  });
  const pr = new Labels({ videos: [video], skeletons: [mouse], labeledFrames: [] });
  const pred = new PredictedInstance({
    skeleton: mouse,
    points: [
      { xy: [11, 10], visible: true, complete: true, score: 0.9 },
      { xy: [20, 21], visible: true, complete: true, score: 0.8 },
      { xy: [30, 30], visible: true, complete: true, score: 0.7 },
    ],
    score: 0.85,
  });
  pr.labeledFrames.push(new LabeledFrame({ video, frameIdx: 0, instances: [pred] }));
  return { gt, pr };
}

describe("linkPredictions on a ground truth with several skeletons", () => {
  it("reads the metrics columns as the skeleton with that many nodes", () => {
    const { gt, pr } = project();
    const c = linkPredictions({ dists: [[1, 1, 0]], frame_idxs: [0], video_paths: ["/v/arena.mp4"] }, gt, pr);
    expect(c.linked).toBe(1);
    expect(c.rowScores[0]).toEqual([0.9, 0.8, 0.7]);
  });
});
