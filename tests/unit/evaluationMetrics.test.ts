import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeMetrics } from "@/lib/metrics/loadModelMetrics";
import type { ModelMetrics } from "@/lib/metrics/types";
import {
  allDistances,
  badness,
  bestIndex,
  distsOf,
  errorColor,
  errorHeatmap,
  filterInstances,
  frameOverlaps,
  evalModelsFrom,
  SAME_FRAMES_OVERLAP,
  histogram,
  instanceOks,
  instanceScores,
  nodeMpck,
  nodeStats,
  oksCurves,
  pckAt,
  pckCurve,
  pckThresholds,
  perVideoBreakdown,
  rankWorst,
  robustMax,
  videoName,
} from "@/lib/metrics/evaluation";
import { percentileSorted } from "@/lib/metrics/boxplot";

// Real sleap-nn metrics (73 matched instances × 7 nodes), as sleap-nn writes
// the JSON: NaN → null, `pck_metrics.pcks` dropped.
function fixture(name: "a" | "b"): ModelMetrics {
  const text = readFileSync(join(import.meta.dir, `../fixtures/metrics/eval_model_${name}/metrics.train.0.json`), "utf8");
  return normalizeMetrics(JSON.parse(text), "train");
}

const raw = (m: ModelMetrics, section: string) => m.raw[section] as Record<string, unknown>;

/** Hand-built metrics for edge cases. */
function synthetic(dists: (number | null)[][], frames: number[], videos: string[], oks?: number[]): ModelMetrics {
  return normalizeMetrics({
    voc_metrics: oks ? { "oks_voc.match_scores": oks, "oks_voc.match_score_thresholds": [0.5] } : {},
    distance_metrics: { dists, frame_idxs: frames, video_paths: videos, avg: null },
  });
}

describe("recomputed metrics match sleap-nn's stored values", () => {
  for (const name of ["a", "b"] as const) {
    it(`model ${name}: PCK, per-node PCK, mOKS and distance summaries`, () => {
      const m = fixture(name);
      const dists = distsOf(m);
      const pck = raw(m, "pck_metrics");
      const thresholds = pckThresholds(m);
      expect(thresholds).toEqual(pck.thresholds as number[]);

      const curve = pckCurve(dists, thresholds) as number[];
      expect(pckAt(dists, 5)).toBeCloseTo(pck["PCK@5"] as number, 12);
      expect(pckAt(dists, 10)).toBeCloseTo(pck["PCK@10"] as number, 12);
      expect(curve.reduce((s, v) => s + v, 0) / curve.length).toBeCloseTo(pck.mPCK as number, 12);

      // mPCK_parts: each node's PCK averaged over the thresholds.
      const parts = pck.mPCK_parts as number[];
      const perNode = thresholds.map((t) => nodeStats(dists, null, t).map((s) => s.pck as number));
      parts.forEach((p, j) => {
        const mean = perNode.reduce((s, row) => s + row[j], 0) / thresholds.length;
        expect(mean).toBeCloseTo(p, 12);
      });
      // …and the same values straight from nodeMpck (the "mPCK by node" chart).
      nodeMpck(dists, thresholds).forEach((v, j) => expect(v as number).toBeCloseTo(parts[j], 12));

      const oks = instanceOks(m)!;
      expect(oks).toHaveLength(dists.length);
      expect(oks.reduce<number>((s, v) => s + (v as number), 0) / oks.length).toBeCloseTo(m.mOKS as number, 12);

      const flat = allDistances(dists).sort((x, y) => x - y);
      expect(flat.reduce((s, v) => s + v, 0) / flat.length).toBeCloseTo(m.distance!.avg as number, 9);
      expect(percentileSorted(flat, 50)).toBeCloseTo(m.distance!.p50 as number, 9);
      expect(percentileSorted(flat, 95)).toBeCloseTo(m.distance!.p95 as number, 9);
    });
  }

  it("node SD is the population SD of the measured errors (numpy nanstd)", () => {
    const [a, b] = nodeStats([[2], [4], [null], [4], [4], [5], [5], [7], [9]], null, 5);
    expect(b).toBeUndefined();
    expect(a.mean).toBe(5);
    expect(a.sd).toBe(2);
    expect(nodeStats([[null]], null, 5)[0].sd).toBeNull();
  });

  it("node stats use the run's node names and count missing nodes", () => {
    const m = fixture("a");
    const names = ["nose", "chin", "rf paw", "lf paw", "rr paw", "lr paw", "tail base"];
    const stats = nodeStats(distsOf(m), names, 5);
    expect(stats.map((s) => s.node)).toEqual(names);
    // 42 of the 511 cells are missing in this file.
    expect(stats.reduce((s, n) => s + n.missing, 0)).toBe(42);
    expect(stats.every((s) => s.count + s.missing === 73)).toBe(true);
  });
});

describe("instance scores", () => {
  const m = synthetic(
    [
      [1, 2, null],
      [10, 30, 20],
      [null, null, null],
      [4, 6, 5],
    ],
    [0, 5, 9, 12],
    ["/a/v1.mp4", "/a/v1.mp4", "/b/v2.mp4", "/b/v2.mp4"],
    [0.9, 0.2, 0.1, 0.7],
  );

  it("distance is the mean over measured nodes; the worst node is the largest error", () => {
    const s = instanceScores(m, "distance");
    expect(s.map((x) => x.value)).toEqual([1.5, 20, null, 5]);
    expect(s.map((x) => x.worstNode)).toEqual([1, 1, null, 1]);
    expect(s[1]).toMatchObject({ frameIdx: 5, videoPath: "/a/v1.mp4" });
  });

  it("PCK counts a missing node as a miss", () => {
    expect(instanceScores(m, "pck", 5).map((x) => x.value)).toEqual([2 / 3, 0, 0, 1 / 3]);
  });

  it("OKS comes from the match scores", () => {
    expect(instanceScores(m, "oks").map((x) => x.value)).toEqual([0.9, 0.2, 0.1, 0.7]);
  });

  it("ranks worst first in the metric's direction, with unscored instances last", () => {
    expect(rankWorst(instanceScores(m, "distance"), "distance").map((x) => x.index)).toEqual([1, 3, 0, 2]);
    expect(rankWorst(instanceScores(m, "oks"), "oks").map((x) => x.index)).toEqual([2, 1, 3, 0]);
  });

  it("filters by how bad, worst node and video", () => {
    const d = instanceScores(m, "distance");
    expect(filterInstances(d, "distance", { threshold: 5 }).map((x) => x.index)).toEqual([1, 3]);
    expect(filterInstances(instanceScores(m, "oks"), "oks", { threshold: 0.5 }).map((x) => x.index)).toEqual([1, 2]);
    expect(filterInstances(d, "distance", { worstNode: 1 }).map((x) => x.index)).toEqual([0, 1, 3]);
    expect(filterInstances(d, "distance", { videoQuery: "V2" }).map((x) => x.index)).toEqual([2, 3]);
  });

  it("OKS is unavailable when there isn't one score per instance", () => {
    const short = synthetic([[1], [2]], [0, 1], ["v", "v"], [0.5]);
    expect(instanceOks(short)).toBeNull();
    expect(instanceScores(short, "oks").every((x) => x.value === null)).toBe(true);
  });
});

describe("per-video breakdown", () => {
  it("groups instances by video", () => {
    const m = synthetic(
      [
        [1, 3],
        [8, null],
        [2, 2],
      ],
      [0, 1, 2],
      ["/x/day1/cam.mp4", "/x/day2/cam.mp4", "/x/day1/cam.mp4"],
      [0.8, 0.4, 0.6],
    );
    const rows = perVideoBreakdown(m, 5);
    expect(rows.map((r) => r.videoPath)).toEqual(["/x/day1/cam.mp4", "/x/day2/cam.mp4"]);
    expect(rows[0]).toMatchObject({ instances: 2, meanError: 2, pck: 1 });
    expect(rows[0].meanOks).toBeCloseTo(0.7, 12);
    expect(rows[1]).toMatchObject({ instances: 1, meanError: 8, pck: 0, meanOks: 0.4 });
    expect(videoName("/x/day2/cam.mp4")).toBe("cam.mp4");
    expect(videoName("C:\\v\\a.mp4")).toBe("a.mp4");
  });
});

describe("histogram, heatmap and colours", () => {
  it("histogram puts values at or past max in the last bin", () => {
    const h = histogram([0, 1, 4.9, 5, 50], 5, 0, 5);
    expect(h.counts).toEqual([1, 1, 0, 0, 3]);
    expect(h.edges).toEqual([0, 1, 2, 3, 4]);
  });

  it("heatmap averages each node's error per frame column", () => {
    const dists = [
      [1, 10],
      [3, null],
      [100, 200],
    ];
    const hm = errorHeatmap(dists, [0, 1, 9], [0, 1, 2], 2);
    expect(hm.columns).toEqual([
      [0, 4],
      [5, 9],
    ]);
    expect(hm.cells).toEqual([
      [2, 100],
      [10, 200],
    ]);
  });

  it("PCK heatmap: the share of each node under the threshold, a missing node a miss", () => {
    const dists = [
      [1, 10],
      [3, null],
      [100, 2],
    ];
    const hm = errorHeatmap(dists, [0, 1, 9], [0, 1, 2], 2, 5);
    expect(hm.cells).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });

  it("heatmap of no instances is empty", () => {
    expect(errorHeatmap([[1, 2]], [0], []).columns).toEqual([]);
  });

  it("colour goes green → red and badness follows the metric's direction", () => {
    expect(errorColor(0)).toBe("hsl(140 75% 45%)");
    expect(errorColor(1)).toBe("hsl(0 75% 45%)");
    expect(badness(5, "distance", 10)).toBe(0.5);
    expect(badness(0.9, "oks", 1)).toBeCloseTo(0.1, 12);
    expect(robustMax([1, 2, null, 3, 1000])).toBeLessThan(1000);
  });

  it("best index honours direction and skips missing values", () => {
    expect(bestIndex([3, null, 1, 2], true)).toBe(2);
    expect(bestIndex([0.3, 0.9, null], false)).toBe(1);
    expect(bestIndex([null, undefined], true)).toBe(-1);
  });
});

describe("OKS curves", () => {
  it("reads AP/AR per OKS threshold and the PR curve at the first", () => {
    const c = oksCurves(fixture("a"))!;
    expect(c.thresholds).toHaveLength(10);
    expect(c.thresholds[0]).toBe(0.5);
    expect(c.ap).toHaveLength(10);
    expect(c.pr!.recall).toHaveLength(101);
    expect(c.pr!.precision).toHaveLength(101);
  });

  it("is null without VOC data", () => {
    expect(oksCurves(synthetic([[1]], [0], ["v"]))).toBeNull();
  });
});

describe("frame overlap between compared models", () => {
  const model = (name: string, frames: number[], videos: string[]) =>
    evalModelsFrom([{ path: `/runs/${name}`, runName: name, nodeNames: null, metrics: synthetic(frames.map(() => [1]), frames, videos) }])[0];

  it("a model that missed some frames' animals still counts as the same frames", () => {
    const a = model("a", [1, 2, 3, 4, 5], Array(5).fill("/x/v.mp4"));
    // Same split, but no matched instance on frames 4 and 5.
    const b = model("b", [1, 2, 3], Array(3).fill("/x/v.mp4"));
    expect(frameOverlaps([a, b])[0]).toMatchObject({ shared: 3, overlap: 1 });
    expect(frameOverlaps([b, a])[0].overlap).toBe(1);
  });

  it("the prototype's two sample runs were evaluated on 7 different frames each", () => {
    const [o] = frameOverlaps(
      evalModelsFrom([
        { path: "/a", runName: "a", nodeNames: null, metrics: fixture("a") },
        { path: "/b", runName: "b", nodeNames: null, metrics: fixture("b") },
      ]),
    );
    expect(o).toMatchObject({ frames: 73, shared: 66 });
    expect(o.overlap).toBeLessThan(SAME_FRAMES_OVERLAP);
  });

  it("counts shared frames by video name and frame, against the first model", () => {
    const a = model("a", [1, 2, 3, 4], ["/x/v1.mp4", "/x/v1.mp4", "/x/v1.mp4", "/x/v2.mp4"]);
    // Same video names in another folder; frame 4 is from v1 here, so it isn't shared.
    const b = model("b", [1, 2, 4, 9], ["/y/v1.mp4", "/y/v1.mp4", "/y/v1.mp4", "/y/v1.mp4"]);
    const c = model("c", [1, 2, 3, 4], ["/z/v1.mp4", "/z/v1.mp4", "/z/v1.mp4", "/z/v2.mp4"]);
    const [ob, oc] = frameOverlaps([a, b, c]);
    expect(ob).toMatchObject({ frames: 4, shared: 2, overlap: 0.5 });
    expect(oc).toMatchObject({ frames: 4, shared: 4, overlap: 1 });
    expect(frameOverlaps([a])).toEqual([]);
  });
});
