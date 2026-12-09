/**
 * Pure computations behind the model evaluation window: comparison curves,
 * per-node and per-video breakdowns, and per-instance scores for finding the
 * worst predictions.
 *
 * Everything is derived from sleap-nn's metrics JSON (`metrics.{split}.{idx}.json`)
 * and reproduces sleap-nn's own definitions (sleap_nn/evaluation.py), checked
 * against its stored values:
 * - `dists[i][n]` is the error of node `n` in matched instance `i`; `null` (NaN
 *   in the .npz) is a node that's missing from the ground truth or prediction.
 * - PCK@t is the fraction of (instance, node) cells with `dist < t`; a missing
 *   node counts as a miss. sleap-nn drops its `pcks` array from the JSON, so it
 *   is recomputed here.
 * - Per-instance OKS is `voc_metrics["oks_voc.match_scores"]`, one per matched
 *   instance; mOKS is their mean.
 * - Distance summaries ignore missing nodes (numpy `nanmean`/`nanpercentile`).
 */

import { percentileSorted } from "./boxplot";
import type { ModelMetrics } from "./types";

/** The per-instance score the instances list, timeline and heatmap are ranked by. */
export type InstanceMetric = "distance" | "pck" | "oks";

/** Whether a lower or higher value is better for a metric. */
export function lowerIsBetter(metric: InstanceMetric): boolean {
  return metric === "distance";
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Rows of `dists` (instances × nodes); empty when the metrics have none. */
export function distsOf(m: ModelMetrics | null | undefined): (number | null)[][] {
  return m?.distance?.dists ?? [];
}

/** Number of nodes: the widest row of `dists`. */
export function nodeCount(dists: (number | null)[][]): number {
  return dists.reduce((n, row) => Math.max(n, row.length), 0);
}

/** Node labels: the run's node names when they line up, else `node 0`, `node 1`, …. */
export function nodeLabels(nodeNames: string[] | null | undefined, count: number): string[] {
  return Array.from({ length: count }, (_, i) => nodeNames?.[i] ?? `node ${i}`);
}

/** PCK thresholds (px) sleap-nn used, from the metrics JSON; 1–10 px if absent. */
export function pckThresholds(m: ModelMetrics | null | undefined): number[] {
  const t = (m?.raw?.pck_metrics as Record<string, unknown> | undefined)?.thresholds;
  if (Array.isArray(t) && t.length > 0 && t.every(isNum)) return t as number[];
  return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
}

/** Fraction of cells with `dist < t`, missing nodes counting as misses; null if there are no cells. */
export function pckAt(dists: (number | null)[][], t: number, rows?: readonly number[]): number | null {
  let hit = 0;
  let total = 0;
  for (const i of rows ?? dists.keys()) {
    for (const d of dists[i] ?? []) {
      total++;
      if (isNum(d) && d < t) hit++;
    }
  }
  return total > 0 ? hit / total : null;
}

/** PCK at each threshold. */
export function pckCurve(dists: (number | null)[][], thresholds: readonly number[]): (number | null)[] {
  return thresholds.map((t) => pckAt(dists, t));
}

/** Per-node error and accuracy. */
export interface NodeStats {
  node: string;
  /** Matched instances where this node has an error (both GT and prediction present). */
  count: number;
  /** Matched instances where this node is missing from the GT or prediction. */
  missing: number;
  mean: number | null;
  /** Population standard deviation of the measured errors (numpy `nanstd`). */
  sd: number | null;
  median: number | null;
  p95: number | null;
  /** Fraction of instances with this node's error under the threshold (missing = miss). */
  pck: number | null;
}

export function nodeStats(
  dists: (number | null)[][],
  nodeNames: string[] | null | undefined,
  pckThreshold: number,
): NodeStats[] {
  const n = nodeCount(dists);
  const labels = nodeLabels(nodeNames, n);
  return labels.map((node, j) => {
    const vals: number[] = [];
    let missing = 0;
    let hit = 0;
    for (const row of dists) {
      const d = row[j];
      if (isNum(d)) {
        vals.push(d);
        if (d < pckThreshold) hit++;
      } else {
        missing++;
      }
    }
    vals.sort((a, b) => a - b);
    const total = vals.length + missing;
    const mean = vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
    return {
      node,
      count: vals.length,
      missing,
      mean,
      sd: mean === null ? null : Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / vals.length),
      median: vals.length ? percentileSorted(vals, 50) : null,
      p95: vals.length ? percentileSorted(vals, 95) : null,
      pck: total > 0 ? hit / total : null,
    };
  });
}

/**
 * Each node's mPCK: its PCK averaged over the thresholds (missing = miss).
 * This is sleap-nn's `pck_metrics.mPCK_parts`, recomputed from `dists`.
 */
export function nodeMpck(dists: (number | null)[][], thresholds: readonly number[]): (number | null)[] {
  return Array.from({ length: nodeCount(dists) }, (_, j) => {
    if (dists.length === 0 || thresholds.length === 0) return null;
    let hit = 0;
    for (const row of dists) {
      const d = row[j];
      if (isNum(d)) for (const t of thresholds) if (d < t) hit++;
    }
    return hit / (dists.length * thresholds.length);
  });
}

/** Per-instance OKS (`oks_voc.match_scores`), or null when absent or not one per instance. */
export function instanceOks(m: ModelMetrics | null | undefined): (number | null)[] | null {
  const scores: unknown = m?.voc?.["oks_voc.match_scores"];
  const n = distsOf(m).length;
  if (!Array.isArray(scores) || scores.length === 0 || (n > 0 && scores.length !== n)) return null;
  return scores.map((v) => (isNum(v) ? v : null));
}

/** One matched instance, scored. */
export interface InstanceScore {
  /** Row in `dists` (stable id for the instance). */
  index: number;
  frameIdx: number;
  videoPath: string;
  /** The score under the chosen metric; null when it can't be computed (no matched nodes). */
  value: number | null;
  /** Mean node error (px), whatever the metric. */
  meanError: number | null;
  /** Node with the largest error, or null when none could be measured. */
  worstNode: number | null;
}

/**
 * Score every matched instance. `distance`: mean error over its measured
 * nodes. `pck`: fraction of its nodes under `pckThreshold` (missing = miss).
 * `oks`: its OKS match score.
 */
export function instanceScores(
  m: ModelMetrics | null | undefined,
  metric: InstanceMetric,
  pckThreshold = 5,
): InstanceScore[] {
  const dists = distsOf(m);
  const frames = m?.distance?.frame_idxs ?? [];
  const videos = m?.distance?.video_paths ?? [];
  const oks = metric === "oks" ? instanceOks(m) : null;
  return dists.map((row, i) => {
    let sum = 0;
    let n = 0;
    let hit = 0;
    let worst: number | null = null;
    row.forEach((d, j) => {
      if (!isNum(d)) return;
      sum += d;
      n++;
      if (d < pckThreshold) hit++;
      if (worst === null || d > (row[worst] as number)) worst = j;
    });
    const meanError = n > 0 ? sum / n : null;
    const value =
      metric === "distance"
        ? meanError
        : metric === "pck"
          ? row.length > 0
            ? hit / row.length
            : null
          : (oks?.[i] ?? null);
    return { index: i, frameIdx: frames[i] ?? 0, videoPath: videos[i] ?? "", value, meanError, worstNode: worst };
  });
}

/** Worst first: highest error, or lowest PCK/OKS. Instances without a value go last. */
export function rankWorst(scores: readonly InstanceScore[], metric: InstanceMetric): InstanceScore[] {
  const sign = lowerIsBetter(metric) ? -1 : 1;
  return [...scores].sort((a, b) => {
    if (a.value === null || b.value === null) return a.value === null ? (b.value === null ? 0 : 1) : -1;
    return sign * (a.value - b.value) || a.index - b.index;
  });
}

export interface InstanceFilter {
  /** Keep instances at least this bad: error ≥ it (distance), or score ≤ it (PCK/OKS). */
  threshold?: number | null;
  /** Keep instances whose worst node is this one. */
  worstNode?: number | null;
  /** Keep instances whose video path contains this (case-insensitive). */
  videoQuery?: string;
}

export function filterInstances(
  scores: readonly InstanceScore[],
  metric: InstanceMetric,
  f: InstanceFilter,
): InstanceScore[] {
  const q = f.videoQuery?.trim().toLowerCase() ?? "";
  return scores.filter((s) => {
    if (f.threshold != null) {
      if (s.value === null) return false;
      if (lowerIsBetter(metric) ? s.value < f.threshold : s.value > f.threshold) return false;
    }
    if (f.worstNode != null && s.worstNode !== f.worstNode) return false;
    if (q && !s.videoPath.toLowerCase().includes(q)) return false;
    return true;
  });
}

/** Last path component, for display. */
export function videoName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** One row of the per-video breakdown. */
export interface VideoBreakdown {
  videoPath: string;
  instances: number;
  meanError: number | null;
  pck: number | null;
  meanOks: number | null;
}

/** Group matched instances by video. Videos are ordered by first appearance. */
export function perVideoBreakdown(m: ModelMetrics | null | undefined, pckThreshold: number): VideoBreakdown[] {
  const dists = distsOf(m);
  const videos = m?.distance?.video_paths ?? [];
  const oks = instanceOks(m);
  const groups = new Map<string, number[]>();
  dists.forEach((_, i) => {
    const v = videos[i] ?? "";
    if (!groups.has(v)) groups.set(v, []);
    groups.get(v)!.push(i);
  });
  return [...groups].map(([videoPath, rows]) => {
    let sum = 0;
    let n = 0;
    for (const i of rows) {
      for (const d of dists[i]) {
        if (isNum(d)) {
          sum += d;
          n++;
        }
      }
    }
    const oksVals = oks ? rows.map((i) => oks[i]).filter(isNum) : [];
    return {
      videoPath,
      instances: rows.length,
      meanError: n > 0 ? sum / n : null,
      pck: pckAt(dists, pckThreshold, rows),
      meanOks: oksVals.length ? oksVals.reduce((s, v) => s + v, 0) / oksVals.length : null,
    };
  });
}

/** Every measured node error, flattened. */
export function allDistances(dists: (number | null)[][]): number[] {
  const out: number[] = [];
  for (const row of dists) for (const d of row) if (isNum(d)) out.push(d);
  return out;
}

export interface Histogram {
  /** Left edge of each bin; the last bin also holds everything at or past `max`. */
  edges: number[];
  width: number;
  counts: number[];
}

/** Fixed-width histogram over [min, max]; values past `max` land in the last bin. */
export function histogram(values: readonly number[], bins: number, min: number, max: number): Histogram {
  const width = (max - min) / bins || 1;
  const counts = new Array<number>(bins).fill(0);
  for (const v of values) {
    if (!isNum(v) || v < min) continue;
    counts[Math.min(bins - 1, Math.floor((v - min) / width))]++;
  }
  return { edges: counts.map((_, i) => min + i * width), width, counts };
}

/** A node × frame grid over the given instances of one video. */
export interface ErrorHeatmap {
  /** Frame range each column covers: [start, end] inclusive. */
  columns: [number, number][];
  /**
   * cells[node][column]: the mean error of that node over the column's
   * instances, or with `pckThreshold`, the fraction of them under it (a missing
   * node is a miss). Null when the column has none to score.
   */
  cells: (number | null)[][];
}

export function errorHeatmap(
  dists: (number | null)[][],
  frameIdxs: readonly number[],
  rows: readonly number[],
  maxColumns = 60,
  pckThreshold?: number,
): ErrorHeatmap {
  const nodes = nodeCount(dists);
  if (rows.length === 0 || nodes === 0) return { columns: [], cells: Array.from({ length: nodes }, () => []) };
  const frames = rows.map((i) => frameIdxs[i] ?? 0);
  const lo = Math.min(...frames);
  const hi = Math.max(...frames);
  const ncol = Math.max(1, Math.min(maxColumns, hi - lo + 1, rows.length));
  const span = (hi - lo + 1) / ncol;
  const colOf = (f: number) => Math.min(ncol - 1, Math.floor((f - lo) / span));
  const sums = Array.from({ length: nodes }, () => new Array<number>(ncol).fill(0));
  const counts = Array.from({ length: nodes }, () => new Array<number>(ncol).fill(0));
  const hitRate = pckThreshold !== undefined;
  rows.forEach((i, k) => {
    const c = colOf(frames[k]);
    for (let j = 0; j < nodes; j++) {
      const d = dists[i]?.[j];
      if (hitRate) {
        // Every instance counts; a missing node is a miss.
        if (isNum(d) && d < pckThreshold) sums[j][c]++;
        counts[j][c]++;
      } else if (isNum(d)) {
        sums[j][c] += d;
        counts[j][c]++;
      }
    }
  });
  const columns = Array.from({ length: ncol }, (_, c): [number, number] => [
    Math.ceil(lo + c * span),
    Math.min(hi, Math.ceil(lo + (c + 1) * span) - 1),
  ]);
  return { columns, cells: sums.map((row, j) => row.map((s, c) => (counts[j][c] ? s / counts[j][c] : null))) };
}

/**
 * Error colour: green (good) → yellow → red (bad), for `t` in [0, 1] where 1 is
 * the worst. The one scale every evaluation view uses.
 */
export function errorColor(t: number): string {
  const x = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
  // Hue 140 (green) → 50 (yellow) → 0 (red).
  const hue = x < 0.5 ? 140 - (x / 0.5) * 90 : 50 - ((x - 0.5) / 0.5) * 50;
  return `hsl(${hue.toFixed(0)} 75% 45%)`;
}

/** How bad a value is on [0, 1], given the metric's direction and the scale's range. */
export function badness(value: number, metric: InstanceMetric, scaleMax: number): number {
  if (lowerIsBetter(metric)) return scaleMax > 0 ? value / scaleMax : 0;
  return 1 - value; // PCK and OKS are already in [0, 1]
}

/** The 95th percentile of finite values (a colour-scale cap that one outlier can't crush). */
export function robustMax(values: readonly (number | null)[]): number {
  const v = values.filter(isNum).sort((a, b) => a - b);
  return v.length ? percentileSorted(v, 95) : 0;
}

/** Index of the best value (ties: the first), or -1 when none are numbers. */
export function bestIndex(values: readonly (number | null | undefined)[], lowerBetter: boolean): number {
  let best = -1;
  values.forEach((v, i) => {
    if (!isNum(v)) return;
    if (best < 0 || (lowerBetter ? v < (values[best] as number) : v > (values[best] as number))) best = i;
  });
  return best;
}

/** AP and AR at each OKS threshold, and the precision–recall curve at the first one. */
export interface OksCurves {
  thresholds: number[];
  ap: (number | null)[];
  ar: (number | null)[];
  /** Precision at each recall threshold, at `thresholds[0]` (OKS 0.5). */
  pr: { recall: number[]; precision: (number | null)[] } | null;
}

export function oksCurves(m: ModelMetrics | null | undefined): OksCurves | null {
  const voc = m?.voc;
  const thresholds = voc?.["oks_voc.match_score_thresholds"];
  if (!Array.isArray(thresholds) || thresholds.length === 0) return null;
  const val = (a: unknown) => (Array.isArray(a) ? a.map((v) => (isNum(v) ? v : null)) : thresholds.map(() => null));
  const recall = voc?.["oks_voc.recall_thresholds"];
  const precisions = voc?.["oks_voc.precisions"];
  const pr =
    Array.isArray(recall) && Array.isArray(precisions) && Array.isArray(precisions[0])
      ? { recall: recall as number[], precision: (precisions[0] as unknown[]).map((v) => (isNum(v) ? v : null)) }
      : null;
  return { thresholds, ap: val(voc?.["oks_voc.AP"]), ar: val(voc?.["oks_voc.AR"]), pr };
}

/** True when the metrics have per-instance keypoint errors to evaluate. */
export function hasInstanceErrors(m: ModelMetrics | null | undefined): boolean {
  return (m?.mode === "oks" || m?.mode === "centroid") && distsOf(m).length > 0;
}

/** Colours for compared models, in order. */
export const MODEL_COLORS = ["#3b82f6", "#f97316", "#10b981", "#a855f7", "#ef4444", "#eab308", "#06b6d4", "#ec4899"];

/** A model in the evaluation window: its metrics, display name, colour and node labels. */
export interface EvalModel {
  key: string;
  name: string;
  color: string;
  metrics: ModelMetrics;
  nodes: string[];
}

/** The rows that have per-instance keypoint errors, as evaluation models. */
export function evalModelsFrom(
  rows: readonly { path: string; runName: string | null; nodeNames: string[] | null; metrics: ModelMetrics | null }[],
): EvalModel[] {
  return rows
    .filter((r) => hasInstanceErrors(r.metrics))
    .map((r, i) => ({
      key: r.path,
      name: r.runName ?? videoName(r.path),
      color: MODEL_COLORS[i % MODEL_COLORS.length],
      metrics: r.metrics as ModelMetrics,
      nodes: nodeLabels(r.nodeNames, nodeCount(distsOf(r.metrics))),
    }));
}

/** How many of its evaluated frames a model shares with the first compared model. */
export interface FrameOverlap {
  model: EvalModel;
  /** Frames (video + frame index) with a matched instance in this model's metrics. */
  frames: number;
  /** Of those, also in the first model's. */
  shared: number;
  /**
   * shared / the smaller model's frame count, 0–1. Against the smaller set, not
   * the union: a model that misses every animal in some frames has no metrics
   * for them, and on the same split must still count as the same frames.
   */
  overlap: number;
}

/** Below this overlap, compared models count as evaluated on different frames. */
export const SAME_FRAMES_OVERLAP = 0.95;

/**
 * Compare each model's evaluated frames with the first model's. sleap-nn draws
 * a new random validation split for every run unless its seed is fixed, so two
 * models' numbers can come from mostly different frames. Frames are keyed by
 * video file name and frame index (folders can differ between machines).
 */
/** A frame's key across runs: video file name and frame index (folders can differ between machines). */
export function frameKey(videoPath: string, frameIdx: number): string {
  return `${videoName(videoPath)}\u0000${frameIdx}`;
}

/** The frames a model was evaluated on: those with a matched instance in its metrics. */
export function evaluatedFrames(m: EvalModel): Set<string> {
  const d = m.metrics.distance;
  const out = new Set<string>();
  (d?.frame_idxs ?? []).forEach((f, i) => out.add(frameKey(d?.video_paths[i] ?? "", f)));
  return out;
}

export function frameOverlaps(models: readonly EvalModel[]): FrameOverlap[] {
  const sets = models.map(evaluatedFrames);
  const base = sets[0] ?? new Set<string>();
  return models.slice(1).map((model, k) => {
    const s = sets[k + 1];
    let shared = 0;
    for (const key of s) if (base.has(key)) shared++;
    const smaller = Math.min(base.size, s.size);
    return { model, frames: s.size, shared, overlap: smaller > 0 ? shared / smaller : 1 };
  });
}
