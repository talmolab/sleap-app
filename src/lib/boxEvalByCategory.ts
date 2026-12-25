/**
 * Box evaluation by category (Predict ▸ Evaluate Box Predictions…).
 *
 * `sleap-nn eval --match_method bbox` reports one overall score plus AP / AR
 * per class per IoU threshold, but no per-class precision, recall or counts.
 * This is a port of sleap-nn's own scorer (`sleap_nn.evaluation.
 * compute_bbox_metrics` + `bbox_frame_pairs`, sleap-nn 0.4.0a5) that keeps the
 * per-category numbers, so the app can show them next to sleap-nn's overall:
 *
 *  - Predictions match ground truth only within the same category (COCO greedy
 *    matching by score, per IoU threshold 0.50 … 0.95). A box predicted in the
 *    wrong category is a false positive for its own category and leaves the
 *    true box a miss in the truth's category.
 *  - Per category: AP / AR per IoU threshold (101-point COCO interpolation),
 *    mAP (AP over 0.50:0.95), AP50, AP75, AR; and the IoU-0.50 operating point
 *    (TP / FP / FN, precision, recall, F1, mean IoU) at the overall score
 *    threshold, so the categories' TP / FP / FN add up to the overall ones.
 *  - Overall ("All"), as sleap-nn defines it: mAP / AP50 / AP75 / AR are the
 *    MEAN OVER CATEGORIES (categories with no ground truth have no AP and are
 *    left out of the mean); precision / recall / F1 / counts POOL every
 *    category's detections at the one score threshold that maximizes F1.
 *  - When the ground truth and the predictions each name at most one category,
 *    sleap-nn scores class-agnostically and there is no breakdown (null).
 *
 * Pure (no store / Tauri imports).
 */
import type { BoundingBox, Labels, Video } from "@talmolab/sleap-io.js";
import { DEFAULT_DETECTOR_CLASS, isCrowdBox } from "@/lib/boxCategories";

/** IoU thresholds sleap-nn averages over: 0.50, 0.55, …, 0.95. */
export const BOX_IOU_THRESHOLDS: readonly number[] = Array.from({ length: 10 }, (_, i) => Math.round((0.5 + 0.05 * i) * 100) / 100);
/** Highest-scoring detections kept per frame (COCO's 100). */
const MAX_DETECTIONS = 100;
const RECALL_GRID = Array.from({ length: 101 }, (_, i) => i / 100);
const EPS = 2.220446049250313e-16; // np.spacing(1)

type Xyxy = readonly [number, number, number, number];

/** One evaluated frame: its ground-truth and predicted boxes, by category name. */
export interface BoxEvalFrame {
  gt: { xyxy: Xyxy; category: string }[];
  pred: { xyxy: Xyxy; category: string; score: number }[];
}

/** A precision–recall curve over descending score (IoU 0.50). */
export interface PrCurve {
  scores: number[];
  precision: number[];
  recall: number[];
}

/** Scores of one category. `null` where undefined (e.g. AP with no ground truth). */
export interface CategoryBoxMetrics {
  name: string;
  /** Ground-truth boxes of this category on the evaluated frames. */
  nGt: number;
  /** Predicted boxes of this category scored (top 100 per frame). */
  nPred: number;
  /** AP per IoU threshold (`BOX_IOU_THRESHOLDS`). */
  ap: (number | null)[];
  /** AR (max recall) per IoU threshold. */
  ar: (number | null)[];
  mAP: number | null;
  AP50: number | null;
  AP75: number | null;
  AR: number | null;
  /** At the overall score threshold, IoU 0.50. */
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  meanIoU: number | null;
  /** This category's own precision–recall curve at IoU 0.50. */
  prCurve: PrCurve;
}

/** Overall scores, as sleap-nn computes them (see the module comment). */
export interface OverallBoxMetrics {
  mAP: number | null;
  AP50: number | null;
  AP75: number | null;
  AR: number | null;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  f1Threshold: number | null;
  meanIoU: number | null;
  tp: number;
  fp: number;
  fn: number;
  nGt: number;
  nPred: number;
  nFrames: number;
}

export interface BoxMetricsByCategory {
  /** Categories in sleap-nn's order (first seen: each frame's ground truth, then its predictions). */
  categories: CategoryBoxMetrics[];
  overall: OverallBoxMetrics;
}

const finite = (v: number): number | null => (Number.isFinite(v) ? v : null);

/** Mean of the finite values, or NaN when there are none (np.nanmean). */
function nanmean(xs: readonly number[]): number {
  let s = 0;
  let n = 0;
  for (const x of xs) {
    if (Number.isFinite(x)) {
      s += x;
      n++;
    }
  }
  return n ? s / n : NaN;
}

/** Indices of `scores` sorted by descending score, ties in input order (stable). */
function descOrder(scores: readonly number[]): number[] {
  return scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
}

function iou(a: Xyxy, b: Xyxy): number {
  const iw = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const ih = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = iw * ih;
  const union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return union > 0 ? inter / Math.max(union, 1e-12) : 0;
}

/** COCO greedy matching of score-sorted detections to ground truth: matched IoU per detection, 0 when unmatched. */
function greedyMatch(ious: number[][], nGt: number, thr: number): { tp: boolean[]; iou: number[] } {
  const taken = new Array<boolean>(nGt).fill(false);
  const tp: boolean[] = [];
  const matched: number[] = [];
  for (const row of ious) {
    let best = -1;
    for (let g = 0; g < nGt; g++) {
      if (!taken[g] && row[g] >= thr && (best < 0 || row[g] > row[best])) best = g;
    }
    if (best >= 0) taken[best] = true;
    tp.push(best >= 0);
    matched.push(best >= 0 ? row[best] : 0);
  }
  return { tp, iou: matched };
}

/** COCO 101-point AP and max recall from TP flags (sleap-nn `_ap_from_pr`). */
function apFromPr(scores: readonly number[], isTp: readonly boolean[], nGt: number): [number, number] {
  if (nGt <= 0) return [NaN, NaN];
  if (scores.length === 0) return [0, 0];
  const order = descOrder(scores);
  const rc: number[] = [];
  const pr: number[] = [];
  let tp = 0;
  let fp = 0;
  for (const i of order) {
    if (isTp[i]) tp++;
    else fp++;
    rc.push(tp / nGt);
    pr.push(tp / Math.max(tp + fp, EPS));
  }
  for (let i = pr.length - 1; i > 0; i--) if (pr[i] > pr[i - 1]) pr[i - 1] = pr[i];
  let sum = 0;
  let k = 0;
  for (const t of RECALL_GRID) {
    while (k < rc.length && rc[k] < t) k++; // searchsorted(rc, t, "left")
    if (k < pr.length) sum += pr[k];
  }
  return [sum / RECALL_GRID.length, rc[rc.length - 1]];
}

/** Precision–recall over descending score, as sleap-nn draws its pooled curve. */
function prCurve(scores: readonly number[], isTp: readonly boolean[], nGt: number): PrCurve {
  const order = descOrder(scores);
  const out: PrCurve = { scores: [], precision: [], recall: [] };
  let tp = 0;
  let fp = 0;
  for (const i of order) {
    if (isTp[i]) tp++;
    else fp++;
    out.scores.push(scores[i]);
    out.precision.push(tp / Math.max(tp + fp, 1));
    out.recall.push(tp / Math.max(nGt, 1));
  }
  return out;
}

/** Category names in sleap-nn's order: first seen over each frame's ground truth, then its predictions. */
export function categoryOrder(frames: readonly BoxEvalFrame[]): string[] {
  const out: string[] = [];
  for (const f of frames) {
    for (const b of [...f.gt, ...f.pred]) if (!out.includes(b.category)) out.push(b.category);
  }
  return out;
}

/**
 * Score `frames` per category and overall (see the module comment). Every
 * category any evaluated frame names is reported, including one with no
 * ground truth (its AP / recall are null) or no predictions (AP 0).
 */
export function computeBoxMetricsByCategory(frames: readonly BoxEvalFrame[]): BoxMetricsByCategory {
  const names = categoryOrder(frames);
  const C = names.length;
  const T = BOX_IOU_THRESHOLDS.length;
  const t50 = 0;
  const t75 = BOX_IOU_THRESHOLDS.indexOf(0.75);
  // Per (category, threshold): detection scores, TP flags, matched IoUs (frame by frame, score-sorted within a frame).
  const scores = names.map(() => BOX_IOU_THRESHOLDS.map(() => [] as number[]));
  const tps = names.map(() => BOX_IOU_THRESHOLDS.map(() => [] as boolean[]));
  const ious = names.map(() => BOX_IOU_THRESHOLDS.map(() => [] as number[]));
  const nGt = new Array<number>(C).fill(0);
  const nPredC = new Array<number>(C).fill(0);
  let nPred = 0;
  for (const f of frames) {
    const kept = f.pred.filter((p) => Number.isFinite(p.score) && p.xyxy.every(Number.isFinite));
    const preds = descOrder(kept.map((p) => p.score)).slice(0, MAX_DETECTIONS).map((i) => kept[i]);
    nPred += preds.length;
    names.forEach((name, c) => {
      const g = f.gt.filter((b) => b.category === name);
      const p = preds.filter((b) => b.category === name);
      nGt[c] += g.length;
      nPredC[c] += p.length;
      const m = p.map((pb) => g.map((gb) => iou(pb.xyxy, gb.xyxy)));
      BOX_IOU_THRESHOLDS.forEach((thr, t) => {
        const r = greedyMatch(m, g.length, thr);
        scores[c][t].push(...p.map((pb) => pb.score));
        tps[c][t].push(...r.tp);
        ious[c][t].push(...r.iou);
      });
    });
  }

  const ap: number[][] = [];
  const ar: number[][] = [];
  for (let c = 0; c < C; c++) {
    ap.push([]);
    ar.push([]);
    for (let t = 0; t < T; t++) {
      const [a, r] = apFromPr(scores[c][t], tps[c][t], nGt[c]);
      ap[c].push(a);
      ar[c].push(r);
    }
  }

  // IoU-0.50 operating point over all categories: the F1-maximizing score threshold.
  const pooled: { s: number; tp: boolean; iou: number; c: number }[] = [];
  for (let c = 0; c < C; c++) {
    scores[c][t50].forEach((s, i) => pooled.push({ s, tp: tps[c][t50][i], iou: ious[c][t50][i], c }));
  }
  const sorted = descOrder(pooled.map((d) => d.s)).map((i) => pooled[i]);
  const nGtAll = nGt.reduce((a, b) => a + b, 0);
  let best = -1;
  let bestF1 = -Infinity;
  let cumTp = 0;
  let cumFp = 0;
  const curve: { p: number; r: number }[] = [];
  sorted.forEach((d, i) => {
    if (d.tp) cumTp++;
    else cumFp++;
    const p = cumTp / Math.max(cumTp + cumFp, 1);
    const r = cumTp / Math.max(nGtAll, 1);
    curve.push({ p, r });
    const f1 = (2 * p * r) / Math.max(p + r, 1e-12);
    if (f1 > bestF1) {
      bestF1 = f1;
      best = i;
    }
  });
  const atCut = sorted.slice(0, best + 1);
  const tpAt = (c?: number) => atCut.filter((d) => d.tp && (c === undefined || d.c === c));
  const fpAt = (c?: number) => atCut.filter((d) => !d.tp && (c === undefined || d.c === c)).length;
  const meanIou = (m: { iou: number }[]) => (m.length ? m.reduce((a, d) => a + d.iou, 0) / m.length : 0);

  const allTp = tpAt();
  const overall: OverallBoxMetrics =
    best >= 0
      ? {
          mAP: finite(nanmean(ap.flat())),
          AP50: finite(nanmean(ap.map((r) => r[t50]))),
          AP75: finite(nanmean(ap.map((r) => r[t75]))),
          AR: finite(nanmean(ar.flat())),
          precision: curve[best].p,
          recall: nGtAll ? curve[best].r : null,
          f1: bestF1,
          f1Threshold: sorted[best].s,
          meanIoU: meanIou(allTp),
          tp: allTp.length,
          fp: fpAt(),
          fn: nGtAll - allTp.length,
          nGt: nGtAll,
          nPred,
          nFrames: frames.length,
        }
      : {
          mAP: finite(nanmean(ap.flat())),
          AP50: finite(nanmean(ap.map((r) => r[t50]))),
          AP75: finite(nanmean(ap.map((r) => r[t75]))),
          AR: finite(nanmean(ar.flat())),
          precision: null,
          recall: nGtAll ? 0 : null,
          f1: 0,
          f1Threshold: null,
          meanIoU: null,
          tp: 0,
          fp: 0,
          fn: nGtAll,
          nGt: nGtAll,
          nPred,
          nFrames: frames.length,
        };

  const categories = names.map((name, c): CategoryBoxMetrics => {
    const tpC = tpAt(c);
    const fpC = fpAt(c);
    const precision = tpC.length + fpC > 0 ? tpC.length / (tpC.length + fpC) : null;
    const recall = nGt[c] > 0 ? tpC.length / nGt[c] : null;
    const f1 = precision !== null && recall !== null ? (2 * precision * recall) / Math.max(precision + recall, 1e-12) : null;
    return {
      name,
      nGt: nGt[c],
      nPred: nPredC[c],
      ap: ap[c].map(finite),
      ar: ar[c].map(finite),
      mAP: finite(nanmean(ap[c])),
      AP50: finite(ap[c][t50]),
      AP75: finite(ap[c][t75]),
      AR: finite(nanmean(ar[c])),
      tp: tpC.length,
      fp: fpC,
      fn: nGt[c] - tpC.length,
      precision,
      recall,
      f1,
      meanIoU: tpC.length ? meanIou(tpC) : null,
      prCurve: prCurve(scores[c][t50], tps[c][t50], nGt[c]),
    };
  });
  return { categories, overall };
}

// ── Frames from two label sets (sleap-nn `bbox_frame_pairs`) ─────────────────

/** A box's class name; boxes with no category are sleap-nn's "object". */
export function boxCategoryName(box: BoundingBox): string {
  return box.category || DEFAULT_DETECTOR_CLASS;
}

/** A frame's usable ground-truth boxes: user, not empty, positive size, not crowd. */
function usableUserBoxes(boxes: readonly BoundingBox[]): BoundingBox[] {
  return boxes.filter((b) => !b.isPredicted && !b.isEmpty && b.width > 0 && b.height > 0 && !isCrowdBox(b));
}

function xyxyOf(b: BoundingBox): Xyxy {
  const r = b.bounds;
  return [r.minX, r.minY, r.maxX, r.maxY];
}

function videoFile(v: Video): string {
  const f = (v as unknown as { filename: string | string[] }).filename;
  return (Array.isArray(f) ? f[0] : f) ?? "";
}

function base(path: string): string {
  return path.split(/[/\\]/).pop() ?? path;
}

/**
 * Pair the predictions' videos with the ground truth's: the same video
 * object, else the same file path, else the same file name (when only one
 * prediction video has it), else the only video of each.
 */
export function pairBoxEvalVideos(gt: Labels, pred: Labels): Map<Video, Video> {
  const out = new Map<Video, Video>();
  for (const v of gt.videos) {
    if (pred.videos.includes(v)) {
      out.set(v, v);
      continue;
    }
    const path = videoFile(v);
    const byPath = pred.videos.find((p) => videoFile(p) === path);
    if (byPath) {
      out.set(v, byPath);
      continue;
    }
    const byName = pred.videos.filter((p) => base(videoFile(p)) === base(path));
    if (byName.length === 1) out.set(v, byName[0]);
  }
  if (out.size === 0 && gt.videos.length === 1 && pred.videos.length === 1) out.set(gt.videos[0], pred.videos[0]);
  return out;
}

/**
 * The frames sleap-nn scores, from ground truth with drawn boxes and a
 * predictions file: every ground-truth frame with at least one usable user
 * box, with the predicted boxes of the matching predicted frame (none makes
 * its boxes misses). `classAgnostic` is sleap-nn's rule: true when the ground
 * truth and the predictions each name at most one category (then there is no
 * per-category breakdown).
 */
export function boxEvalFrames(gt: Labels, pred: Labels): { frames: BoxEvalFrame[]; classAgnostic: boolean } {
  const gtNames = new Set<string>();
  for (const lf of gt.labeledFrames) for (const b of usableUserBoxes(lf.bboxes)) gtNames.add(boxCategoryName(b));
  const prNames = new Set<string>();
  const predByFrame = new Map<Video, Map<number, BoundingBox[]>>();
  for (const lf of pred.labeledFrames) {
    for (const b of lf.bboxes) {
      if (!b.isPredicted) continue;
      prNames.add(boxCategoryName(b));
      const byIdx = predByFrame.get(lf.video) ?? new Map<number, BoundingBox[]>();
      predByFrame.set(lf.video, byIdx);
      const list = byIdx.get(lf.frameIdx) ?? [];
      byIdx.set(lf.frameIdx, list);
      list.push(b);
    }
  }
  const videos = pairBoxEvalVideos(gt, pred);
  const frames: BoxEvalFrame[] = [];
  for (const lf of gt.labeledFrames) {
    const gtBoxes = usableUserBoxes(lf.bboxes);
    if (!gtBoxes.length) continue;
    const pv = videos.get(lf.video);
    const preds = ((pv && predByFrame.get(pv)?.get(lf.frameIdx)) || []).filter((b) => !b.isEmpty);
    frames.push({
      gt: gtBoxes.map((b) => ({ xyxy: xyxyOf(b), category: boxCategoryName(b) })),
      pred: preds.map((b) => ({
        xyxy: xyxyOf(b),
        category: boxCategoryName(b),
        score: (b as BoundingBox & { score?: number }).score ?? 1,
      })),
    });
  }
  return { frames, classAgnostic: gtNames.size <= 1 && prNames.size <= 1 };
}

// ── What the metrics window shows ───────────────────────────────────────────

/** One table row: a category's scores and its color. */
export interface BoxCategoryRow extends CategoryBoxMetrics {
  color: string;
}

/** The per-category breakdown attached to a box-evaluation metrics row. */
export interface BoxCategoryBreakdown {
  /** Scored categories (the ignore-region category left out). */
  rows: BoxCategoryRow[];
  /**
   * The ignore-region category, when it has ground-truth boxes here. sleap-nn
   * eval scores it as an ordinary class today, so it counts in "All".
   */
  ignoredCategory: { name: string; nGt: number } | null;
  /** The app's own overall numbers, to check against sleap-nn's. */
  overall: OverallBoxMetrics;
}

/**
 * The breakdown for the metrics window, or null when sleap-nn scores
 * class-agnostically (no categories to break down).
 */
export function buildBoxCategoryBreakdown(
  gt: Labels,
  pred: Labels,
  opts: { ignoreCategory: string | null; colorOf: (name: string) => string },
): BoxCategoryBreakdown | null {
  const { frames, classAgnostic } = boxEvalFrames(gt, pred);
  if (classAgnostic || frames.length === 0) return null;
  const { categories, overall } = computeBoxMetricsByCategory(frames);
  const ignored = opts.ignoreCategory ? categories.find((c) => c.name === opts.ignoreCategory) : undefined;
  return {
    rows: categories.filter((c) => c !== ignored).map((c) => ({ ...c, color: opts.colorOf(c.name) })),
    ignoredCategory: ignored && ignored.nGt > 0 ? { name: ignored.name, nGt: ignored.nGt } : null,
    overall,
  };
}

/**
 * Whether the app's overall counts agree with sleap-nn's (they differ only if
 * the two paired videos or frames differently).
 */
export function breakdownMatchesSleapNn(
  b: BoxCategoryBreakdown,
  s: { tp: number; fp: number; fn: number; nGt: number },
): boolean {
  return b.overall.tp === s.tp && b.overall.fp === s.fp && b.overall.fn === s.fn && b.overall.nGt === s.nGt;
}
