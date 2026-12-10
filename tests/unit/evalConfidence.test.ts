/**
 * Prediction confidence: linking each evaluated instance to the prediction it
 * scored (exactly, by its distances — never by position), and the score
 * summaries the Confidence tab plots.
 */
import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Instance, LabeledFrame, Labels, PredictedInstance, Skeleton, Video, loadSlp } from "@talmolab/sleap-io.js";
import { normalizeMetrics } from "@/lib/metrics/loadModelMetrics";
import {
  cutoffCurve,
  errorByScore,
  instanceScoresVary,
  linkPredictions,
  nodeScoreStats,
  scoreAxisMax,
  scoreErrorPairs,
  scoreHistogram,
} from "@/lib/metrics/confidence";

const FIXTURES = join(import.meta.dir, "../fixtures/metrics");
const load = async (p: string) => loadSlp(new Uint8Array(readFileSync(p)), { openVideos: false });

async function run(name: string) {
  const dir = join(FIXTURES, name);
  const m = normalizeMetrics(JSON.parse(readFileSync(join(dir, "metrics.train.0.json"), "utf8")), "train");
  const [gt, pr] = await Promise.all([load(join(dir, "labels_gt.train.0.slp")), load(join(dir, "labels_pr.train.0.slp"))]);
  return { m, gt, pr };
}

describe("linking metrics rows to predictions (real sleap-nn runs)", () => {
  // Model B's labels_pr is exactly what its metrics scored. Model A's (from the
  // prototype's sample data) differs from it on 12 rows, including the
  // 350–450 px paw swaps: those must be left unlinked, not paired with a guess.
  for (const [name, expected] of [
    ["eval_model_b", 73],
    ["eval_model_a", 61],
  ] as const) {
    it(`${name}: ${expected} of 73 matched instances link to exactly one prediction`, async () => {
      const { m, gt, pr } = await run(name);
      const c = linkPredictions(m.distance!, gt, pr);
      expect(m.distance!.dists.length).toBe(73);
      expect(c.linked).toBe(expected);
      expect(c.rowScores.filter((s) => s !== null)).toHaveLength(expected);
      expect(c.rowScores.every((s) => s === null || s.length === 7)).toBe(true);

      // Each linked row's scores are those of a prediction in its own frame.
      const byFrame = new Map(pr.labeledFrames.map((lf) => [lf.frameIdx, lf]));
      c.rowScores.forEach((scores, i) => {
        if (!scores) return;
        const preds = byFrame.get(m.distance!.frame_idxs[i])!.instances as PredictedInstance[];
        expect(preds.some((p) => scores.every((s, j) => s === null || s === p.points[j].score))).toBe(true);
      });

      // Every predicted point's score is collected, by node.
      const points = pr.labeledFrames.flatMap((lf) => lf.instances).flatMap((p) => (p as PredictedInstance).points);
      const scored = points.filter((p) => p.visible && Number.isFinite(p.score)).length;
      expect(c.pointScores.reduce((n, v) => n + v.length, 0)).toBe(scored);
    });
  }

  it("an unlinked row is one no prediction in its frame fits (frame 2888's 426 px paw swap)", async () => {
    const { m, gt, pr } = await run("eval_model_a");
    const c = linkPredictions(m.distance!, gt, pr);
    const i = m.distance!.frame_idxs.indexOf(2888);
    expect(Math.round(m.distance!.dists[i][2] as number)).toBe(426);
    expect(c.rowScores[i]).toBeNull();
  });

  it("pairs each scored node with its error", async () => {
    const { m, gt, pr } = await run("eval_model_b");
    const c = linkPredictions(m.distance!, gt, pr);
    const pairs = scoreErrorPairs(c, m.distance!.dists);
    // Every measured error whose prediction point has a score.
    let expected = 0;
    c.rowScores.forEach((scores, i) =>
      scores!.forEach((sc, j) => {
        if (sc !== null && typeof m.distance!.dists[i][j] === "number") expected++;
      }),
    );
    expect(pairs).toHaveLength(expected);
    const errSum = pairs.reduce((s, p) => s + p.error, 0);
    const distSum = m.distance!.dists.flat().reduce<number>((s, d) => s + (typeof d === "number" ? d : 0), 0);
    expect(errSum).toBeLessThanOrEqual(distSum + 1e-9);
  });
});

describe("linking centroid runs and edge cases (hand-built)", () => {
  const video = new Video({ filename: "/data/v.mp4", openBackend: false });
  const sk = new Skeleton({ nodes: ["head", "mid", "tail"], name: "fly" });
  const csk = new Skeleton({ nodes: ["centroid"], name: "centroid" });
  // Two animals; their centre of mass and their bbox centre differ.
  const animals = [
    [[0, 0], [10, 0], [40, 0]],
    [[100, 100], [110, 100], [140, 100]],
  ];
  const gt = () => {
    const l = new Labels({ videos: [video], skeletons: [sk] });
    l.labeledFrames.push(new LabeledFrame({ video, frameIdx: 3, instances: animals.map((a) => Instance.fromArray(a, sk)) }));
    return l;
  };
  const prCentroids = (pts: [number, number, number][]) => {
    const l = new Labels({ videos: [video], skeletons: [csk] });
    l.labeledFrames.push(
      new LabeledFrame({ video, frameIdx: 3, instances: pts.map((p) => PredictedInstance.fromArray([p], csk, p[2])) }),
    );
    return l;
  };

  it("links by whichever centroid definition the run used (centre of mass here)", () => {
    // Centre of mass: (16.67, 0) and (116.67, 100). Predictions 3 px and 4 px off, listed in reverse.
    const pr = prCentroids([
      [116.6667, 104, 0.7],
      [50 / 3 + 3, 0, 0.9],
    ]);
    const dists = { dists: [[3], [Math.hypot(350 / 3 - 116.6667, 4)]], frame_idxs: [3, 3], video_paths: ["v.mp4", "v.mp4"] };
    const c = linkPredictions(dists, gt(), pr, true);
    expect(c.linked).toBe(2);
    // Row order follows the metrics, not the file: row 0 is the 0.9 prediction.
    expect(c.rowScores).toEqual([[0.9], [0.7]]);
    expect(c.instanceScores.sort()).toEqual([0.7, 0.9]);
  });

  it("links a bbox-centre centroid run", () => {
    // Bbox centre of the first animal: (20, 0).
    const pr = prCentroids([[25, 0, 0.8]]);
    const c = linkPredictions({ dists: [[5]], frame_idxs: [3], video_paths: ["v.mp4"] }, gt(), pr, true);
    expect(c.linked).toBe(1);
    expect(c.rowScores).toEqual([[0.8]]);
  });

  it("leaves a row unlinked when two predictions fit it equally", () => {
    const pr = prCentroids([
      [50 / 3 + 3, 0, 0.9],
      [50 / 3 - 3, 0, 0.4],
    ]);
    const c = linkPredictions({ dists: [[3]], frame_idxs: [3], video_paths: ["v.mp4"] }, gt(), pr, true);
    expect(c.linked).toBe(0);
    expect(c.rowScores).toEqual([null]);
  });

  it("leaves a row unlinked when its frame isn't in the files", () => {
    const pr = prCentroids([[20, 0, 0.8]]);
    const c = linkPredictions({ dists: [[3]], frame_idxs: [99], video_paths: ["v.mp4"] }, gt(), pr, true);
    expect(c.linked).toBe(0);
  });
});

describe("score summaries", () => {
  it("score axis reaches past 1 when scores do", () => {
    expect(scoreAxisMax([0.2, 0.9])).toBe(1);
    expect(scoreAxisMax([0.5, 1.21])).toBe(1.3);
    expect(scoreAxisMax([1.2])).toBe(1.2);
  });

  it("histogram is a fraction per bin, with scores past the axis in the last bin", () => {
    const h = scoreHistogram([0.05, 0.15, 0.15, 1.4], 1, 10);
    expect(h.y[0]).toBe(0.25);
    expect(h.y[1]).toBe(0.5);
    expect(h.y[9]).toBe(0.25);
    expect(h.x[0]).toBeCloseTo(0.05, 12);
  });

  it("error by score bin, and what a cutoff keeps", () => {
    const pairs = [
      { score: 0.1, error: 20 },
      { score: 0.15, error: 10 },
      { score: 0.7, error: 1 },
      { score: 1.1, error: 2 },
    ];
    const e = errorByScore(pairs, 1.2, 4);
    expect(e.mean).toEqual([15, null, 1, 2]);
    expect(e.count).toEqual([2, 0, 1, 1]);
    const c = cutoffCurve(pairs, [0, 0.5, 2], 5);
    expect(c).toEqual([
      { cutoff: 0, kept: 1, pck: 0.5 },
      { cutoff: 0.5, kept: 0.5, pck: 1 },
      { cutoff: 2, kept: 0, pck: null },
    ]);
  });

  it("node score mean and population SD; instance scores that never vary", () => {
    expect(nodeScoreStats([[1, 3], []])).toEqual([{ mean: 2, sd: 1 }, { mean: null, sd: null }]);
    expect(instanceScoresVary([1, 1, 1])).toBe(false);
    expect(instanceScoresVary([0.6, 0.9])).toBe(true);
    expect(instanceScoresVary([])).toBe(false);
  });
});
