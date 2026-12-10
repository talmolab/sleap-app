/**
 * Box tools (#659): command lines and result parsing for
 *  - `sleap-nn eval --match_method bbox` (Predict ▸ Evaluate Box Predictions…), and
 *  - `sleap-nn detect-boxes` (Predict ▸ Detect Boxes…): run a trained box
 *    detector over the labeled frames and write its boxes, matched to the
 *    labeled poses, into a copy of the labels.
 *
 * Pure (no store / Tauri imports), so tests can use it.
 */
import type { BboxSource } from "@/stores/trainingStore";
import type { ModelMetricsRow } from "@/lib/metrics/types";
import { normalizeMetrics, summarizeMetrics } from "@/lib/metrics/loadModelMetrics";

/** `<dir>/<name>` with the separator `dir` already uses. */
export function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return `${dir.replace(/[/\\]+$/, "")}${sep}${name}`;
}

/** The last path segment. */
export function baseName(path: string): string {
  return path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? path;
}

/** `path` without a trailing `.slp` / `.pkg.slp`. */
export function slpStem(path: string): string {
  return path.replace(/(\.pkg)?\.slp$/i, "");
}

// ── Evaluate box predictions ─────────────────────────────────────

export interface BoxEvalOptions {
  /** Labels with the ground-truth boxes (or poses / masks to derive them from). */
  groundTruthPath: string;
  /** Labels with the predicted boxes. */
  predictedPath: string;
  /** Where sleap-nn writes the metrics (`.npz`, plus a `.json` next to it). */
  metricsPath: string;
  /** Where ground-truth boxes come from; pass the detector's own `data_config.bbox_source`. */
  bboxSource?: BboxSource;
  /** Padding on ground-truth boxes derived from poses or masks; the detector's `bbox_padding`. */
  bboxPadding?: number;
}

/** Default metrics file for evaluating `predictedPath`: `<stem>.box_eval.npz` next to it. */
export function boxEvalMetricsPath(predictedPath: string): string {
  return `${slpStem(predictedPath)}.box_eval.npz`;
}

/** The `.json` sleap-nn writes next to a `-s X.npz` metrics file. */
export function metricsJsonPath(metricsPath: string): string {
  return metricsPath.replace(/\.npz$/i, "") + ".json";
}

/** `sleap-nn eval …` argv (without the program) for COCO-style box metrics. */
export function buildBoxEvalArgs(o: BoxEvalOptions): string[] {
  return [
    "eval",
    "--ground_truth_path", o.groundTruthPath,
    "--predicted_path", o.predictedPath,
    "--match_method", "bbox",
    "--bbox_source", o.bboxSource ?? "auto",
    "--bbox_padding", String(Math.max(0, o.bboxPadding ?? 0)),
    "--save_metrics", o.metricsPath,
  ];
}

/**
 * A metrics-dialog row for one box evaluation (the detailed metrics dialog
 * shows box metrics as it does a trained detector's).
 */
export function boxEvalRow(predictedPath: string, rawJson: unknown): ModelMetricsRow {
  const metrics = normalizeMetrics(rawJson, "eval");
  const ok = metrics.mode === "bbox" && !!metrics.bbox;
  return {
    path: predictedPath,
    runName: `Box evaluation: ${baseName(predictedPath)}`,
    timestamp: null,
    modelType: null,
    architecture: null,
    nodeNames: null,
    metrics: ok ? metrics : null,
    summary: ok ? summarizeMetrics(metrics) : null,
    ...(ok ? {} : { error: "sleap-nn wrote no box metrics (are there predicted boxes on labeled frames?)" }),
  };
}

// ── Detect boxes ────────────────────────────────────────────────

export interface DetectBoxesOptions {
  /** The saved project (sleap-nn reads its labeled frames). */
  labelsPath: string;
  /** A trained box detector's run folder. */
  modelPath: string;
  outputPath: string;
  /** Detections scoring at least this are matched and stored (sleap-nn default 0.3). */
  scoreThreshold?: number;
  /** Matched detection/ground-truth pairs need IoU above this (default 0.1). */
  minIou?: number;
  /** Box category: ground-truth boxes, detector class and the new boxes' category. Empty = sleap-nn's choice. */
  category?: string | null;
  /** Remove the file's existing predicted boxes first. */
  replacePredicted?: boolean;
  /** Detect in full-height tiles this wide (wide panoramas). */
  tileWidth?: number | null;
  device?: string;
  batchSize?: number | null;
}

/** Default output for `labelsPath` + detector folder: `<project>.<detector>.boxes.slp` next to the project. */
export function detectBoxesOutputPath(labelsPath: string, modelPath: string): string {
  const tag = baseName(modelPath).replace(/[^\w.=-]+/g, "_") || "detector";
  return `${slpStem(labelsPath)}.${tag}.boxes.slp`;
}

/** The stats file sleap-nn writes next to the output (`<output stem>.json`). */
export function detectBoxesStatsPath(outputPath: string): string {
  return outputPath.replace(/\.slp$/i, "") + ".json";
}

/**
 * The step between tiles for `tileWidth`: sleap-nn's own ratio (640-wide
 * tiles every 390 px), so neighbors overlap by ~40%. sleap-nn's fixed default
 * stride (390) would leave columns no tile covers when tiles are narrower.
 */
export function detectTileStride(tileWidth: number): number {
  return Math.max(1, Math.round((tileWidth * 390) / 640));
}

/** `sleap-nn detect-boxes …` argv (without the program). */
export function buildDetectBoxesArgs(o: DetectBoxesOptions): string[] {
  const args = ["detect-boxes", "--data_path", o.labelsPath, "--model_path", o.modelPath, "--output_path", o.outputPath];
  if (o.scoreThreshold != null) args.push("--score_threshold", String(o.scoreThreshold));
  if (o.minIou != null) args.push("--min_iou", String(o.minIou));
  if (o.category && o.category.trim()) args.push("--category", o.category.trim());
  if (o.replacePredicted) args.push("--replace_predicted");
  if (o.tileWidth != null && o.tileWidth > 0) args.push("--tile_width", String(o.tileWidth), "--tile_stride", String(detectTileStride(o.tileWidth)));
  if (o.device && o.device !== "auto") args.push("--device", o.device);
  if (o.batchSize != null) args.push("--batch_size", String(o.batchSize));
  // The app picks the output name; re-running replaces the previous result.
  args.push("--overwrite");
  return args;
}

/** What `detect-boxes` reports about how well the detector found the labeled animals. */
export interface DetectBoxesStats {
  /** Labeled animals (ground truth) and how many a detection matched. */
  people: number | null;
  matched: number | null;
  unmatched: number | null;
  recallIou50: number | null;
  recallIou75: number | null;
  meanIou: number | null;
  medianIou: number | null;
  boxesAdded: number | null;
  boxesLinked: number | null;
  predictedBoxesRemoved: number | null;
  category: string | null;
  detector: string | null;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Parse the stats JSON (`detect_boxes` in sleap_nn/inference/detect_boxes.py). */
export function parseDetectBoxesStats(raw: unknown): DetectBoxesStats {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    people: num(o.people),
    matched: num(o.matched),
    unmatched: num(o.unmatched),
    recallIou50: num(o.recall_iou50),
    recallIou75: num(o.recall_iou75),
    meanIou: num(o.mean_iou_matched),
    medianIou: num(o.median_iou_matched),
    boxesAdded: num(o.boxes_added),
    boxesLinked: num(o.boxes_linked),
    predictedBoxesRemoved: num(o.predicted_boxes_removed),
    category: str(o.category),
    detector: str(o.detector),
  };
}
