/**
 * Detailed metrics for a single trained model (parity with classic SLEAP
 * `DetailedMetricsDialog`, sleap/gui/dialogs/metrics.py:260-338).
 *
 * Left: a labeled key/value list of the scalar metrics (using the same
 * human-readable labels as `METRICS_KEY_LABELS`). Right: a per-node distance
 * boxplot computed from `distance_metrics.dists` — five-number summaries per
 * node (min / Q1 / median / Q3 / p95, ignoring null/NaN) rendered as a small
 * inline SVG (uPlot has no native boxplot).
 */

import { useEffect, useMemo, useState } from "react";
import yaml from "js-yaml";
import { describeBoxTraining } from "@/lib/bboxModels";
import { TrainingPreview } from "@/components/monitors/TrainingPreview";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { computeNodeBoxplots, distanceAxisMax } from "@/lib/metrics/boxplot";
import { runDirName } from "@/lib/metrics/loadModelMetrics";
import type { BboxMetrics, ModelMetrics, ModelMetricsRow } from "@/lib/metrics/types";
import { MiniLineChart, type MiniSeries } from "@/components/charts/MiniLineChart";
import type { BoxCategoryRow } from "@/lib/boxEvalByCategory";
import {
  ALL_CATEGORIES,
  BoxCategorySelect,
  BoxCategoryTable,
  categoryAsBboxMetrics,
} from "@/components/dialogs/BoxCategoryBreakdown";

// Ordered, human-readable labels — mirrors classic SLEAP METRICS_KEY_LABELS.
interface LabeledMetric {
  label: string;
  value: number | null;
  /** A count: printed as a whole number. */
  count?: boolean;
}

function fmt(v: number | null | undefined, digits = 5): string {
  return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—";
}

/** Scalar rows for a box detector (sleap-nn `bbox_*` metrics). */
export function buildBboxLabeledMetrics(b: BboxMetrics): LabeledMetric[] {
  const at = b.f1Threshold !== null ? ` (score ≥ ${b.f1Threshold.toFixed(2)})` : "";
  return [
    { label: "Box mAP (IoU 0.50:0.95)", value: b.mAP },
    { label: "Box AP at IoU 0.50", value: b.AP50 },
    { label: "Box AP at IoU 0.75", value: b.AP75 },
    { label: "Box mean Average Recall (AR)", value: b.AR },
    { label: `Precision${at}`, value: b.precision },
    { label: `Recall${at}`, value: b.recall },
    { label: `F1${at}`, value: b.f1 },
    { label: "Mean IoU of matched boxes", value: b.meanIoU },
    { label: "True positives", value: b.tp, count: true },
    { label: "False positives", value: b.fp, count: true },
    { label: "False negatives", value: b.fn, count: true },
    { label: "Ground-truth boxes", value: b.nGt, count: true },
    { label: "Predicted boxes", value: b.nPred, count: true },
    { label: "Frames evaluated", value: b.nFrames, count: true },
    { label: "Inference speed (frames/s)", value: b.predictFps },
  ].filter((row) => row.value !== null && row.value !== undefined);
}

const SERIES_COLORS = ["#3b82f6", "#f97316", "#10b981", "#a855f7", "#ef4444", "#eab308"];

/** Counts print as integers; everything else with `digits` decimals. */
export function fmtValue(row: LabeledMetric, digits = 5): string {
  const v = row.value;
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return row.count ? String(Math.round(v)) : v.toFixed(digits);
}

/**
 * Box detector charts: AP vs IoU threshold, precision–recall, mAP per epoch.
 * With `category` (a box evaluation's category choice), the AP / AR and
 * precision–recall charts show that category alone; `colorOf` gives the
 * categories their project colors.
 */
function BboxCharts({
  metrics,
  category,
  colorOf,
}: {
  metrics: ModelMetrics;
  category?: BoxCategoryRow | null;
  colorOf?: (name: string) => string | undefined;
}) {
  const b = category ? categoryAsBboxMetrics(category, metrics.bbox!) : metrics.bbox!;
  const seriesColor = (i: number) => colorOf?.(b.categories[i] ?? "") ?? SERIES_COLORS[i % SERIES_COLORS.length];
  const apSeries: MiniSeries[] = b.apPerClass.map((ap, i) => ({
    label: b.categories[i] ?? `class ${i}`,
    color: seriesColor(i),
    x: b.iouThresholds,
    y: ap,
    dots: true,
  }));
  const arSeries: MiniSeries[] = b.arPerClass.map((ar, i) => ({
    label: b.categories[i] ?? `class ${i}`,
    color: seriesColor(i),
    x: b.iouThresholds,
    y: ar,
    dots: true,
  }));
  const hist = metrics.bboxHistory;
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4 mb-6">
      {apSeries.length > 0 && b.iouThresholds.length > 0 && (
        <div>
          <div className="text-xs font-semibold text-foreground mb-1">AP by IoU threshold</div>
          <MiniLineChart
            ariaLabel="Box AP by IoU threshold"
            series={apSeries}
            xLabel="IoU threshold"
            yLabel="AP"
            xDomain={[0.5, 0.95]}
            xTicks={[0.5, 0.6, 0.7, 0.8, 0.9]}
          />
        </div>
      )}
      {arSeries.some((s) => s.y.some((v) => v != null)) && b.iouThresholds.length > 0 && (
        <div>
          <div className="text-xs font-semibold text-foreground mb-1">AR by IoU threshold</div>
          <MiniLineChart
            ariaLabel="Box AR by IoU threshold"
            series={arSeries}
            xLabel="IoU threshold"
            yLabel="AR"
            xDomain={[0.5, 0.95]}
            xTicks={[0.5, 0.6, 0.7, 0.8, 0.9]}
          />
        </div>
      )}
      {b.prCurve && b.prCurve.recall.length > 0 && (
        <div>
          <div className="text-xs font-semibold text-foreground mb-1">Precision–recall (IoU 0.50)</div>
          <MiniLineChart
            ariaLabel="Box precision-recall curve"
            series={[{ label: category ? category.name : "PR", color: category?.color ?? SERIES_COLORS[0], x: b.prCurve.recall, y: b.prCurve.precision }]}
            xLabel="Recall"
            yLabel="Precision"
            xDomain={[0, 1]}
          />
        </div>
      )}
      {hist && hist.epoch.length > 0 && (
        <div>
          <div className="text-xs font-semibold text-foreground mb-1">Validation box metrics per epoch</div>
          <MiniLineChart
            ariaLabel="Validation box metrics per epoch"
            series={[
              { label: "mAP", color: SERIES_COLORS[0], x: hist.epoch, y: hist.mAP, dots: true },
              { label: "AP50", color: SERIES_COLORS[1], x: hist.epoch, y: hist.AP50, dots: true },
              { label: "AP75", color: SERIES_COLORS[2], x: hist.epoch, y: hist.AP75, dots: true },
              { label: "mean IoU", color: SERIES_COLORS[3], x: hist.epoch, y: hist.meanIoU, dots: true },
            ]}
            xLabel="Epoch"
            yLabel="Score"
            formatX={(v) => String(Math.round(v))}
          />
        </div>
      )}
    </div>
  );
}

function buildLabeledMetrics(m: ModelMetrics): LabeledMetric[] {
  if (m.bbox) return buildBboxLabeledMetrics(m.bbox);
  const vis = m.visibility;
  const dist = m.distance;
  const pck = m.pck;
  const voc = m.voc;
  const det = m.detection;
  return [
    { label: "Detection - Precision", value: det?.precision ?? null },
    { label: "Detection - Recall", value: det?.recall ?? null },
    { label: "Detection - F1", value: det?.f1 ?? null },
    { label: "Detection - Found (true positives)", value: det ? det.tp : null },
    { label: "Detection - Extra (false positives)", value: det ? det.fp : null },
    { label: "Detection - Missed (false negatives)", value: det ? det.fn : null },
    { label: "Visibility - True Positives", value: vis ? vis.tp : null },
    { label: "Visibility - False Positives", value: vis ? vis.fp : null },
    { label: "Visibility - True Negatives", value: vis ? vis.tn : null },
    { label: "Visibility - False Negatives", value: vis ? vis.fn : null },
    { label: "Visibility - Precision", value: vis?.precision ?? null },
    { label: "Visibility - Recall", value: vis?.recall ?? null },
    { label: "Average Distance (ground truth vs prediction)", value: dist?.avg ?? null },
    { label: "Distance for 50th percentile", value: dist?.p50 ?? null },
    { label: "Distance for 75th percentile", value: dist?.p75 ?? null },
    { label: "Distance for 90th percentile", value: dist?.p90 ?? null },
    { label: "Distance for 95th percentile", value: dist?.p95 ?? null },
    { label: "Distance for 99th percentile", value: dist?.p99 ?? null },
    { label: "Mean Percentage of Correct Keypoints (PCK)", value: pck?.mPCK ?? null },
    { label: "Mean Object Keypoint Similarity (OKS)", value: m.mOKS ?? null },
    { label: "VOC with OKS scores - mean Average Precision (mAP)", value: voc?.["oks_voc.mAP"] ?? null },
    { label: "VOC with OKS scores - mean Average Recall (mAR)", value: voc?.["oks_voc.mAR"] ?? null },
    { label: "VOC with PCK scores - mean Average Precision (mAP)", value: voc?.["pck_voc.mAP"] ?? null },
    { label: "VOC with PCK scores - mean Average Recall (mAR)", value: voc?.["pck_voc.mAR"] ?? null },
  ].filter((row) => row.value !== null && row.value !== undefined);
}

// ── Inline SVG boxplot ───────────────────────────────────────────────────────

const PAD_LEFT = 96;
const PAD_RIGHT = 24;
const PAD_TOP = 30;
const ROW_H = 32;
const AXIS_H = 40;
const WIDTH = 720;

function NodeDistanceBoxplot({
  dists,
  nodeNames,
}: {
  dists: (number | null)[][];
  nodeNames: string[] | null;
}) {
  const stats = useMemo(() => computeNodeBoxplots(dists, nodeNames), [dists, nodeNames]);
  const xmax = useMemo(() => distanceAxisMax(dists), [dists]);

  const height = PAD_TOP + stats.length * ROW_H + AXIS_H;
  const plotLeft = PAD_LEFT;
  const plotRight = WIDTH - PAD_RIGHT;
  const plotW = plotRight - plotLeft;
  const axisY = PAD_TOP + stats.length * ROW_H;

  const xPix = (v: number) => plotLeft + (Math.min(v, xmax) / xmax) * plotW;

  const ticks = [0, xmax / 4, xmax / 2, (3 * xmax) / 4, xmax];

  return (
    <svg
      viewBox={`0 0 ${WIDTH} ${height}`}
      width="100%"
      role="img"
      aria-label="Node distance boxplot (ground truth vs prediction)"
      className="text-foreground"
      style={{ maxWidth: WIDTH }}
    >
      <text x={plotLeft} y={16} className="fill-foreground" fontSize={12} fontWeight={600}>
        Node distances (px)
      </text>

      {/* vertical grid + axis ticks */}
      {ticks.map((t, i) => (
        <g key={i}>
          <line
            x1={xPix(t)}
            y1={PAD_TOP}
            x2={xPix(t)}
            y2={axisY}
            className="stroke-border"
            strokeWidth={1}
          />
          <text
            x={xPix(t)}
            y={axisY + 16}
            className="fill-muted-foreground"
            fontSize={10}
            textAnchor="middle"
          >
            {t.toFixed(t < 10 ? 1 : 0)}
          </text>
        </g>
      ))}
      <text
        x={(plotLeft + plotRight) / 2}
        y={axisY + 34}
        className="fill-muted-foreground"
        fontSize={11}
        textAnchor="middle"
      >
        Error (px)
      </text>

      {/* per-node rows */}
      {stats.map((s, i) => {
        const cy = PAD_TOP + i * ROW_H + ROW_H / 2;
        const boxH = 18;
        const boxTop = cy - boxH / 2;
        return (
          <g key={s.node} data-node={s.node}>
            <text
              x={plotLeft - 8}
              y={cy + 3}
              className="fill-foreground"
              fontSize={11}
              textAnchor="end"
            >
              {s.node}
            </text>
            {s.count === 0 ? (
              <text
                x={plotLeft + 6}
                y={cy + 3}
                className="fill-muted-foreground"
                fontSize={10}
              >
                no data
              </text>
            ) : (
              <>
                {/* whisker min → p95 */}
                <line
                  x1={xPix(s.min)}
                  y1={cy}
                  x2={xPix(s.p95)}
                  y2={cy}
                  className="stroke-muted-foreground"
                  strokeWidth={1}
                />
                <line x1={xPix(s.min)} y1={cy - 6} x2={xPix(s.min)} y2={cy + 6} className="stroke-muted-foreground" strokeWidth={1.5} />
                <line x1={xPix(s.p95)} y1={cy - 6} x2={xPix(s.p95)} y2={cy + 6} className="stroke-muted-foreground" strokeWidth={1.5} />
                {/* IQR box */}
                <rect
                  x={xPix(s.q1)}
                  y={boxTop}
                  width={Math.max(1, xPix(s.q3) - xPix(s.q1))}
                  height={boxH}
                  className="fill-primary/50 stroke-primary"
                  strokeWidth={1.25}
                  rx={2}
                />
                {/* median */}
                <line
                  x1={xPix(s.median)}
                  y1={boxTop}
                  x2={xPix(s.median)}
                  y2={boxTop + boxH}
                  className="stroke-primary-foreground"
                  strokeWidth={2.5}
                />
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
}

// ── Dialog ───────────────────────────────────────────────────────────────────

export interface DetailedModelMetricsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  row: ModelMetricsRow | null;
}

export function DetailedModelMetricsDialog({
  open,
  onOpenChange,
  row,
}: DetailedModelMetricsDialogProps) {
  const metrics = row?.metrics ?? null;
  const isBbox = metrics?.mode === "bbox" && !!metrics.bbox;
  // A box evaluation's breakdown by category, and which category is shown.
  const breakdown = isBbox ? (row?.boxCategories ?? null) : null;
  const [category, setCategory] = useState(ALL_CATEGORIES);
  useEffect(() => setCategory(ALL_CATEGORIES), [row]);
  const categoryRow = breakdown?.rows.find((r) => r.name === category) ?? null;
  const colorOf = useMemo(() => {
    if (!breakdown) return undefined;
    const colors = new Map(breakdown.rows.map((r) => [r.name, r.color]));
    return (name: string) => colors.get(name);
  }, [breakdown]);
  const labeled = useMemo(
    () =>
      metrics?.bbox && categoryRow
        ? buildBboxLabeledMetrics(categoryAsBboxMetrics(categoryRow, metrics.bbox))
        : metrics
          ? buildLabeledMetrics(metrics)
          : [],
    [metrics, categoryRow],
  );
  const title = row ? (row.runName ?? runDirName(row.path)) : "Model Metrics";
  const hasDists = !!metrics?.distance && metrics.distance.dists.length > 0;
  // Largest finite per-node distance. When 0, every box collapses onto 0 —
  // plotting it is just visual noise, so we show a note instead. (A centroid
  // model has one box, its centroid error.)
  const maxDist = useMemo(() => {
    let m = 0;
    for (const row2 of metrics?.distance?.dists ?? []) {
      for (const v of row2 ?? []) {
        if (typeof v === "number" && Number.isFinite(v) && v > m) m = v;
      }
    }
    return m;
  }, [metrics]);
  const hasSpread = hasDists && maxDist > 0;
  // What sleap-nn resolved for a box model at training time (its saved config).
  const [boxTraining, setBoxTraining] = useState<{ label: string; value: string }[]>([]);
  useEffect(() => {
    let cancelled = false;
    setBoxTraining([]);
    if (!open || !row?.path) return;
    (async () => {
      try {
        const { getPlatform } = await import("@/platform/index");
        const platform = await getPlatform();
        const text = new TextDecoder().decode(await platform.readFile(`${row.path.replace(/[/\\]+$/, "")}/training_config.yaml`));
        if (!cancelled) setBoxTraining(describeBoxTraining(yaml.load(text)));
      } catch {
        /* no readable config (browser, or an evaluation row) */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, row?.path]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="break-all">{title}</DialogTitle>
          <DialogDescription className="select-text">
            {row?.path}
            {metrics ? ` • ${metrics.split} split` : ""}
          </DialogDescription>
        </DialogHeader>

        {!metrics ? (
          <p className="text-sm text-muted-foreground py-4">
            {row?.error
              ? `Could not load metrics: ${row.error}`
              : "Metrics have not been generated for this model."}
          </p>
        ) : (
          <ScrollArea className="max-h-[72vh] pr-3">
            {breakdown && metrics.bbox && (
              <div className="mb-6" data-testid="box-category-breakdown">
                <div className="flex items-center justify-between gap-3 mb-1.5">
                  <div className="text-xs font-semibold text-foreground">By category</div>
                  <BoxCategorySelect breakdown={breakdown} value={category} onChange={setCategory} />
                </div>
                <BoxCategoryTable breakdown={breakdown} overall={metrics.bbox} selected={category} onSelect={setCategory} />
              </div>
            )}
            {isBbox && row?.boxCategoriesNote && (
              <p className="mb-4 text-[11px] text-muted-foreground">{row.boxCategoriesNote}</p>
            )}
            {isBbox && <BboxCharts metrics={metrics} category={categoryRow} colorOf={colorOf} />}
            {/* Per-node distance boxplot — full width so it's actually legible. */}
            {!isBbox && (
            <div className="mb-6">
              <div className="text-xs font-semibold text-foreground mb-1.5">
                Per-node distance (ground truth vs prediction)
              </div>
              {hasSpread ? (
                <NodeDistanceBoxplot
                  dists={metrics.distance!.dists}
                  nodeNames={row?.nodeNames ?? null}
                />
              ) : (
                <p className="text-xs text-muted-foreground py-2">
                  {hasDists
                    ? "All per-node distances are 0 px — no spread to plot."
                    : "No per-node distance data available."}
                </p>
              )}
            </div>
            )}

            {/* Scalar metrics — two columns to reduce vertical clutter. */}
            {labeled.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-1.5 select-text">
                {labeled.map((row2) => (
                  <div
                    key={row2.label}
                    className="flex items-baseline justify-between gap-3 text-[12px] border-b border-border/25 pb-1"
                  >
                    <span className="text-muted-foreground">{row2.label}</span>
                    <span className="font-mono tabular-nums text-foreground shrink-0">
                      {isBbox ? fmtValue(row2) : fmt(row2.value)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No scalar metrics available.</p>
            )}
            {boxTraining.length > 0 && (
              <div className="mt-4" data-testid="box-training-info">
                <div className="text-xs font-semibold text-foreground mb-1">Training boxes (from the run's saved config)</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-1.5 select-text">
                  {boxTraining.map((r) => (
                    <div key={r.label} className="flex items-baseline justify-between gap-3 text-[12px] border-b border-border/25 pb-1">
                      <span className="text-muted-foreground">{r.label}</span>
                      <span className="font-mono text-foreground text-right">{r.value}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {open && row?.path && (
              <div className="mt-4">
                <TrainingPreview runDir={row.path} />
              </div>
            )}
          </ScrollArea>
        )}
      </DialogContent>
    </Dialog>
  );
}
