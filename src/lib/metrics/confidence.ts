/**
 * Prediction confidence for the evaluation window: the scores in a run's
 * `labels_pr.{split}.slp`, and how they relate to the errors in its metrics.
 *
 * The metrics list one row of node errors per matched (ground truth,
 * prediction) pair, but not which prediction. `linkPredictions` recovers it
 * exactly: in the row's frame, the pair whose per-node distances equal the
 * row. (Pairing rows with predictions by position goes wrong as soon as a
 * frame has more than one animal.)
 *
 * Scores are confidence-map peak heights, not probabilities: they can be
 * above 1. A centered-instance run's instance scores are all 1 (sleap-nn
 * evaluates it on crops around the ground-truth centroids), so its signal is
 * in the point scores.
 */
import { PredictedInstance, type Instance, type LabeledFrame, type Labels, type Video } from "@talmolab/sleap-io.js";
import { histogram } from "./evaluation";
import { projectVideoFor } from "./evalOnVideo";

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A metrics row's distances match a candidate pair within this (px). */
const MATCH_TOLERANCE = 1e-3;

/** The run's scores, and its matched instances' scores next to their errors. */
export interface ConfidenceData {
  /** Every predicted point's score, by node (in the metrics' node order). */
  pointScores: number[][];
  /** Every predicted instance's score. */
  instanceScores: number[];
  /**
   * Per metrics row: the score of each node of its prediction (same columns
   * as `dists`), or null when the row couldn't be linked.
   */
  rowScores: ((number | null)[] | null)[];
  /** Rows linked to exactly one prediction. */
  linked: number;
}

type Xy = [number, number];

function pts(inst: Instance): (Xy | null)[] {
  return inst.numpy({ invisibleAsNaN: true }).map((p) => (isNum(p[0]) && isNum(p[1]) ? [p[0], p[1]] : null));
}

const dist = (a: Xy | null, b: Xy | null): number | null =>
  a && b ? Math.hypot(a[0] - b[0], a[1] - b[1]) : null;

/** Ground-truth centroid candidates, as sleap-nn may define them (`centroid_method`, `anchor_part`). */
function centroidMethods(nodeCount: number): ((p: (Xy | null)[]) => Xy | null)[] {
  const centerOfMass = (p: (Xy | null)[]): Xy | null => {
    const v = p.filter((q): q is Xy => q !== null);
    return v.length ? [v.reduce((s, q) => s + q[0], 0) / v.length, v.reduce((s, q) => s + q[1], 0) / v.length] : null;
  };
  const bboxCenter = (p: (Xy | null)[]): Xy | null => {
    const v = p.filter((q): q is Xy => q !== null);
    if (!v.length) return null;
    const xs = v.map((q) => q[0]);
    const ys = v.map((q) => q[1]);
    return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
  };
  // An anchor node, falling back to the centre of mass when it isn't visible.
  const anchors = Array.from({ length: nodeCount }, (_, j) => (p: (Xy | null)[]) => p[j] ?? centerOfMass(p));
  return [centerOfMass, bboxCenter, ...anchors];
}

/** Whether candidate distances equal a metrics row (same missing nodes, same values). */
function sameRow(d: (number | null)[], row: readonly (number | null)[]): boolean {
  if (d.length !== row.length) return false;
  for (let j = 0; j < d.length; j++) {
    const a = d[j];
    const b = row[j];
    if (isNum(a) !== isNum(b)) return false;
    if (isNum(a) && Math.abs(a - (b as number)) > MATCH_TOLERANCE) return false;
  }
  return true;
}

/**
 * The skeleton a run's metrics columns describe, in a ground-truth file with
 * several: the one with `nCols` nodes (pose metrics have one column per node),
 * else the one most user instances use.
 */
function scoredSkeleton(gt: Labels, nCols: number | null): Labels["skeletons"][number] | undefined {
  const byCols = nCols === null ? [] : gt.skeletons.filter((sk) => sk.nodes.length === nCols);
  if (byCols.length === 1) return byCols[0];
  const uses = new Map<Labels["skeletons"][number], number>();
  for (const lf of gt.labeledFrames)
    for (const inst of lf.instances) if (!(inst instanceof PredictedInstance)) uses.set(inst.skeleton, (uses.get(inst.skeleton) ?? 0) + 1);
  const pool = byCols.length > 1 ? byCols : gt.skeletons;
  return pool.reduce((best, sk) => ((uses.get(sk) ?? 0) > (uses.get(best) ?? 0) ? sk : best), pool[0]);
}

/**
 * Link each metrics row to the prediction it scored, and gather the run's
 * scores. `centroid`: the run is a centroid model (one point per prediction,
 * compared with the ground truth's centroid).
 */
export function linkPredictions(
  dist_: { dists: (number | null)[][]; frame_idxs: number[]; video_paths: string[] },
  gt: Labels,
  pr: Labels,
  centroid = false,
): ConfidenceData {
  const nCols = dist_.dists.reduce((n, r) => Math.max(n, r.length), 0);
  // A model is trained on one skeleton, so its run's ground truth normally
  // has one. A file that carries others too (a run from before per-skeleton
  // training, on a multi-skeleton project) is matched by the metrics' columns.
  const gtSkeleton = gt.skeletons.length > 1 ? scoredSkeleton(gt, centroid ? null : nCols) : gt.skeletons[0];
  const gtNodes = gtSkeleton?.nodes.map((n) => n.name) ?? [];

  // Prediction point j for metrics column j (by node name; a centroid model has one point).
  const colMap = new Map<Instance["skeleton"], number[]>();
  const columnsOf = (inst: Instance): number[] => {
    let m = colMap.get(inst.skeleton);
    if (!m) {
      const names = inst.skeleton.nodes.map((n) => n.name);
      m = centroid ? [0] : gtNodes.slice(0, nCols).map((n) => names.indexOf(n));
      colMap.set(inst.skeleton, m);
    }
    return m;
  };
  const scoreCols = (inst: PredictedInstance): (number | null)[] =>
    columnsOf(inst).map((k) => {
      const s = k >= 0 ? inst.points[k]?.score : undefined;
      return isNum(s) && k >= 0 && inst.points[k]?.visible !== false ? s : null;
    });

  // Every prediction's scores.
  const pointScores: number[][] = Array.from({ length: nCols }, () => []);
  const instanceScores: number[] = [];
  for (const lf of pr.labeledFrames) {
    for (const inst of lf.instances) {
      if (!(inst instanceof PredictedInstance)) continue;
      if (isNum(inst.score)) instanceScores.push(inst.score);
      scoreCols(inst).forEach((s, j) => {
        if (s !== null) pointScores[j].push(s);
      });
    }
  }

  // Frames by video, for each metrics video path.
  const framesOf = (labels: Labels) => {
    const byVideo = new Map<Video, Map<number, LabeledFrame>>();
    for (const lf of labels.labeledFrames) {
      if (!byVideo.has(lf.video)) byVideo.set(lf.video, new Map());
      byVideo.get(lf.video)!.set(lf.frameIdx, lf);
    }
    const cache = new Map<string, Map<number, LabeledFrame> | null>();
    return (path: string) => {
      if (!cache.has(path)) {
        const v = projectVideoFor(path, labels.videos);
        cache.set(path, v ? (byVideo.get(v) ?? null) : null);
      }
      return cache.get(path) ?? null;
    };
  };
  const gtFrames = framesOf(gt);
  const prFrames = framesOf(pr);

  // Candidate pairs per row, under one way of comparing them.
  const candidates = (compare: (g: Instance, p: PredictedInstance) => (number | null)[]) =>
    dist_.dists.map((row, i) => {
      const g = gtFrames(dist_.video_paths[i] ?? "")?.get(dist_.frame_idxs[i]);
      const p = prFrames(dist_.video_paths[i] ?? "")?.get(dist_.frame_idxs[i]);
      if (!g || !p) return [];
      const preds = p.instances.filter((x): x is PredictedInstance => x instanceof PredictedInstance);
      const found: PredictedInstance[] = [];
      for (const gi of g.instances) {
        if (gi instanceof PredictedInstance) continue;
        for (const pi of preds) if (sameRow(compare(gi, pi), row)) found.push(pi);
      }
      return found;
    });

  let cands: PredictedInstance[][];
  if (!centroid) {
    cands = candidates((g, p) => {
      const gp = pts(g);
      const pp = pts(p);
      return columnsOf(p).map((k, j) => (k >= 0 ? dist(gp[j] ?? null, pp[k] ?? null) : null));
    });
  } else {
    // The run's centroid definition isn't in its metrics: use whichever links the most rows.
    cands = [];
    let best = -1;
    for (const method of centroidMethods(gtNodes.length)) {
      const c = candidates((g, p) => [dist(method(pts(g)), pts(p)[0] ?? null)]);
      const n = c.filter((x) => x.length === 1).length;
      if (n > best) {
        best = n;
        cands = c;
      }
      if (n === dist_.dists.length) break;
    }
  }

  // Each prediction scores at most one row; a row with several candidates is left unlinked.
  const used = new Set<PredictedInstance>();
  let linked = 0;
  const rowScores = cands.map((c) => {
    const free = c.filter((p) => !used.has(p));
    if (free.length !== 1) return null;
    used.add(free[0]);
    linked++;
    return scoreCols(free[0]);
  });

  return { pointScores, instanceScores, rowScores, linked };
}

/** Upper edge for a score axis: at least 1, else the largest score rounded up to 0.1. */
export function scoreAxisMax(scores: readonly number[]): number {
  let m = 1;
  for (const s of scores) if (isNum(s) && s > m) m = s;
  return Math.ceil(m * 10 - 1e-9) / 10;
}

/** A score histogram: fraction of scores per bin over [0, max]. */
export function scoreHistogram(scores: readonly number[], max: number, bins = 20) {
  const h = histogram(scores, bins, 0, max);
  const n = h.counts.reduce((s, c) => s + c, 0);
  return { x: h.edges.map((e) => e + h.width / 2), y: h.counts.map((c) => (n ? c / n : null)), width: h.width };
}

/** (score, error) for every node of every linked row with both measured. */
export function scoreErrorPairs(data: ConfidenceData, dists: (number | null)[][]): { score: number; error: number }[] {
  const out: { score: number; error: number }[] = [];
  data.rowScores.forEach((scores, i) => {
    if (!scores) return;
    scores.forEach((s, j) => {
      const d = dists[i]?.[j];
      if (s !== null && isNum(d)) out.push({ score: s, error: d });
    });
  });
  return out;
}

/** Mean node error per score bin over [0, max]; null where a bin is empty. */
export function errorByScore(pairs: readonly { score: number; error: number }[], max: number, bins = 10) {
  const width = max / bins;
  const sum = new Array<number>(bins).fill(0);
  const n = new Array<number>(bins).fill(0);
  for (const p of pairs) {
    if (p.score < 0) continue;
    const b = Math.min(bins - 1, Math.floor(p.score / width));
    sum[b] += p.error;
    n[b]++;
  }
  return {
    x: sum.map((_, b) => (b + 0.5) * width),
    mean: sum.map((s, b) => (n[b] ? s / n[b] : null)),
    count: n,
  };
}

/**
 * What a score cutoff would keep: for each cutoff, the fraction of points at
 * or above it, and the share of those within `pckThreshold` px.
 */
export function cutoffCurve(
  pairs: readonly { score: number; error: number }[],
  cutoffs: readonly number[],
  pckThreshold: number,
) {
  return cutoffs.map((c) => {
    let kept = 0;
    let hit = 0;
    for (const p of pairs) {
      if (p.score < c) continue;
      kept++;
      if (p.error < pckThreshold) hit++;
    }
    return { cutoff: c, kept: pairs.length ? kept / pairs.length : null, pck: kept ? hit / kept : null };
  });
}

/** Mean and population SD of each node's scores. */
export function nodeScoreStats(pointScores: readonly (readonly number[])[]) {
  return pointScores.map((v) => {
    if (!v.length) return { mean: null, sd: null };
    const mean = v.reduce((s, x) => s + x, 0) / v.length;
    return { mean, sd: Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / v.length) };
  });
}

/** Whether instance scores vary enough to be worth a histogram (they're all 1 for centered-instance runs). */
export function instanceScoresVary(scores: readonly number[]): boolean {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of scores) {
    if (s < lo) lo = s;
    if (s > hi) hi = s;
  }
  return hi - lo > 1e-6;
}
