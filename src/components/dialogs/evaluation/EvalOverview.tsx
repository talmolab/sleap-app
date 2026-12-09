/** Overview tab: headline metrics side by side, then comparison charts. */
import { useMemo } from "react";
import { MiniLineChart } from "@/components/charts/MiniLineChart";
import {
  allDistances,
  bestIndex,
  distsOf,
  histogram,
  instanceOks,
  nodeMpck,
  nodeStats,
  oksCurves,
  pckAt,
  pckCurve,
  pckThresholds,
  robustMax,
  type EvalModel,
} from "@/lib/metrics/evaluation";
import type { ModelMetrics } from "@/lib/metrics/types";
import { NodeBarChart, VisibilityMatrix } from "./evalCharts";

interface ScoreRow {
  label: string;
  hint: string;
  get: (m: ModelMetrics) => number | null | undefined;
  lowerBetter?: boolean;
  /** No "best" highlight (e.g. a count). */
  neutral?: boolean;
  digits: number;
}

const SCORE_ROWS: ScoreRow[] = [
  { label: "mOKS", hint: "Mean object keypoint similarity of matched instances (0–1).", get: (m) => m.mOKS, digits: 3 },
  { label: "OKS mAP", hint: "Mean average precision over OKS thresholds 0.50–0.95.", get: (m) => m.voc?.["oks_voc.mAP"], digits: 3 },
  { label: "OKS mAR", hint: "Mean average recall over OKS thresholds 0.50–0.95.", get: (m) => m.voc?.["oks_voc.mAR"], digits: 3 },
  { label: "PCK@5 px", hint: "Fraction of nodes within 5 px (missing nodes count as misses).", get: (m) => m.pck?.["PCK@5"] ?? pckAt(distsOf(m), 5), digits: 3 },
  { label: "PCK@10 px", hint: "Fraction of nodes within 10 px.", get: (m) => m.pck?.["PCK@10"] ?? pckAt(distsOf(m), 10), digits: 3 },
  { label: "mPCK", hint: "PCK averaged over sleap-nn's thresholds (1–10 px).", get: (m) => m.pck?.mPCK, digits: 3 },
  { label: "Mean error (px)", hint: "Mean node error over nodes present in both.", get: (m) => m.distance?.avg, lowerBetter: true, digits: 2 },
  { label: "Median error (px)", hint: "50th percentile of node error.", get: (m) => m.distance?.p50, lowerBetter: true, digits: 2 },
  { label: "95th pct error (px)", hint: "95th percentile of node error.", get: (m) => m.distance?.p95, lowerBetter: true, digits: 2 },
  { label: "99th pct error (px)", hint: "99th percentile of node error.", get: (m) => m.distance?.p99, lowerBetter: true, digits: 2 },
  { label: "Visibility precision", hint: "Of nodes predicted visible, the fraction visible in the ground truth.", get: (m) => m.visibility?.precision, digits: 3 },
  { label: "Visibility recall", hint: "Of nodes visible in the ground truth, the fraction predicted visible.", get: (m) => m.visibility?.recall, digits: 3 },
  { label: "Detection precision", hint: "Of the animals predicted, the fraction matched to a labeled animal (centroid models).", get: (m) => m.detection?.precision, digits: 3 },
  { label: "Detection recall", hint: "Of the labeled animals, the fraction the model found (centroid models).", get: (m) => m.detection?.recall, digits: 3 },
  { label: "Matched instances", hint: "Ground-truth instances matched to a prediction.", get: (m) => distsOf(m).length, neutral: true, digits: 0 },
];

const fmt = (v: number | null | undefined, digits: number) =>
  typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—";
const pct = (v: number) => `${Math.round(v * 100)}%`;
/** sleap-nn's OKS thresholds run 0.50–0.95 in steps of 0.05. */
const OKS_TICKS = [0.5, 0.6, 0.7, 0.8, 0.9];

function ChartCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-border/50 p-2.5">
      <div className="text-xs font-semibold text-foreground mb-1">{title}</div>
      {children}
    </div>
  );
}

export function EvalOverview({ models, pckThreshold }: { models: EvalModel[]; pckThreshold: number }) {
  const multi = models.length > 1;

  const charts = useMemo(() => {
    const thresholds = pckThresholds(models[0]?.metrics);
    const pckSeries = models.map((m) => ({
      label: m.name,
      color: m.color,
      x: thresholds,
      y: pckCurve(distsOf(m.metrics), thresholds),
      dots: true,
    }));

    const curves = models.map((m) => oksCurves(m.metrics));
    const apSeries = models.flatMap((m, i) =>
      curves[i] ? [{ label: m.name, color: m.color, x: curves[i]!.thresholds, y: curves[i]!.ap, dots: true }] : [],
    );
    const arSeries = models.flatMap((m, i) =>
      curves[i] ? [{ label: m.name, color: m.color, x: curves[i]!.thresholds, y: curves[i]!.ar, dots: true }] : [],
    );
    const prSeries = models.flatMap((m, i) =>
      curves[i]?.pr ? [{ label: m.name, color: m.color, x: curves[i]!.pr!.recall, y: curves[i]!.pr!.precision }] : [],
    );

    // Node errors share one x range across models.
    const errorCap = Math.max(1, ...models.map((m) => robustMax(allDistances(distsOf(m.metrics)))));
    const bins = 20;
    const errHists = models.map((m) => {
      const vals = allDistances(distsOf(m.metrics));
      const h = histogram(vals, bins, 0, errorCap);
      return { m, h, n: vals.length };
    });
    const errSeries = errHists.map(({ m, h, n }) => ({
      label: m.name,
      color: m.color,
      x: h.edges.map((e) => e + h.width / 2),
      y: h.counts.map((c) => (n ? c / n : null)),
    }));
    const oksHists = models.flatMap((m) => {
      const oks = instanceOks(m.metrics)?.filter((v): v is number => v !== null) ?? [];
      if (!oks.length) return [];
      const h = histogram(oks, bins, 0, 1);
      return [{ label: m.name, color: m.color, x: h.edges.map((e) => e + h.width / 2), y: h.counts.map((c) => c / oks.length) }];
    });
    const yTop = (series: { y: (number | null)[] }[]) => {
      const top = Math.max(0, ...series.flatMap((s) => s.y.filter((v): v is number => v !== null)));
      return top > 0 ? Math.min(1, Math.ceil(top * 10) / 10) : 1;
    };

    const nodes = models[0]?.nodes ?? [];
    const sameNodes = models.every((m) => m.nodes.join("\u0000") === nodes.join("\u0000"));
    const stats = models.map((m) => nodeStats(distsOf(m.metrics), m.nodes, pckThreshold));
    // The axis reaches the top of the tallest whisker.
    const meanMax = Math.max(1, ...stats.flatMap((s) => s.map((n) => (n.mean ?? 0) + (n.sd ?? 0))));
    const visibility = models.flatMap((m) => {
      const v = m.metrics.visibility;
      return v ? [{ label: m.name, color: m.color, tp: v.tp, fn: v.fn, fp: v.fp, tn: v.tn }] : [];
    });

    return {
      thresholds,
      pckSeries,
      apSeries,
      arSeries,
      prSeries,
      errSeries,
      errorCap,
      errTop: yTop(errSeries),
      oksHists,
      oksTop: yTop(oksHists),
      nodes,
      sameNodes,
      nodePck: models.map((m, i) => ({ label: m.name, color: m.color, values: stats[i].map((s) => s.pck) })),
      nodeMpck: models.map((m) => ({
        label: m.name,
        color: m.color,
        values: nodeMpck(distsOf(m.metrics), pckThresholds(m.metrics)),
      })),
      nodeMean: models.map((m, i) => ({
        label: m.name,
        color: m.color,
        values: stats[i].map((s) => s.mean),
        spread: stats[i].map((s) => s.sd),
      })),
      meanMax,
      visibility,
    };
  }, [models, pckThreshold]);

  return (
    <div className="space-y-4">
      <div className="overflow-x-auto rounded-md border border-border/50">
        <table className="w-full text-[11px]">
          <thead>
            <tr className="border-b border-border/50">
              <th className="text-left font-medium text-muted-foreground px-2 py-1.5">Metric</th>
              {models.map((m) => (
                <th key={m.key} className="text-right font-medium px-2 py-1.5 max-w-[180px]" title={m.key}>
                  <span className="inline-flex items-center gap-1.5 justify-end max-w-full">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: m.color }} />
                    <span className="truncate">{m.name}</span>
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="select-text">
            {SCORE_ROWS.map((row) => ({ row, values: models.map((m) => row.get(m.metrics) ?? null) }))
              // A row no model reports (OKS for centroid models, detection for
              // keypoint models) would be a line of dashes.
              .filter(({ values }) => values.some((v) => v !== null))
              .map(({ row, values }) => {
              const best = multi && !row.neutral ? bestIndex(values, !!row.lowerBetter) : -1;
              return (
                <tr key={row.label} className="border-b border-border/25 last:border-0">
                  <td className="px-2 py-1 text-muted-foreground" title={row.hint}>
                    {row.label}
                  </td>
                  {values.map((v, i) => (
                    <td
                      key={models[i].key}
                      className={`px-2 py-1 text-right font-mono tabular-nums ${i === best ? "font-semibold text-emerald-600 dark:text-emerald-400" : ""}`}
                    >
                      {fmt(v, row.digits)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <ChartCard title="PCK vs threshold">
          <MiniLineChart
            series={charts.pckSeries}
            xLabel="Threshold (px)"
            yLabel="PCK"
            xTicks={charts.thresholds}
            ariaLabel="PCK vs threshold"
          />
        </ChartCard>
        <ChartCard title="Node error distribution">
          <MiniLineChart
            series={charts.errSeries}
            xLabel={`Node error (px, last bin ≥ ${charts.errorCap.toFixed(0)})`}
            yLabel="Fraction of nodes"
            yDomain={[0, charts.errTop]}
            xDomain={[0, charts.errorCap]}
            formatX={(v) => v.toFixed(0)}
            ariaLabel="Node error distribution"
          />
        </ChartCard>
        <ChartCard title={`PCK@${pckThreshold} px by node`}>
          {charts.sameNodes ? (
            <NodeBarChart
              nodes={charts.nodes}
              series={charts.nodePck}
              max={1}
              format={pct}
              ariaLabel={`PCK at ${pckThreshold} px by node`}
            />
          ) : (
            <p className="text-[11px] text-muted-foreground py-2">These models have different skeletons.</p>
          )}
        </ChartCard>
        <ChartCard title="mPCK by node">
          {charts.sameNodes ? (
            <NodeBarChart
              nodes={charts.nodes}
              series={charts.nodeMpck}
              max={1}
              format={pct}
              ariaLabel="mPCK by node"
            />
          ) : (
            <p className="text-[11px] text-muted-foreground py-2">These models have different skeletons.</p>
          )}
        </ChartCard>
        <ChartCard title="Mean error by node (px, ± SD)">
          {charts.sameNodes ? (
            <NodeBarChart
              nodes={charts.nodes}
              series={charts.nodeMean}
              max={charts.meanMax}
              format={(v) => v.toFixed(1)}
              ariaLabel="Mean error by node"
            />
          ) : (
            <p className="text-[11px] text-muted-foreground py-2">These models have different skeletons.</p>
          )}
        </ChartCard>
        {charts.visibility.length > 0 && (
          <ChartCard title="Node visibility">
            <VisibilityMatrix models={charts.visibility} />
          </ChartCard>
        )}
        {charts.apSeries.length > 0 && (
          <ChartCard title="Average precision vs OKS threshold">
            <MiniLineChart series={charts.apSeries} xLabel="OKS threshold" yLabel="AP" xTicks={OKS_TICKS} xDomain={[0.5, 0.95]} ariaLabel="AP vs OKS threshold" />
          </ChartCard>
        )}
        {charts.arSeries.length > 0 && (
          <ChartCard title="Average recall vs OKS threshold">
            <MiniLineChart series={charts.arSeries} xLabel="OKS threshold" yLabel="AR" xTicks={OKS_TICKS} xDomain={[0.5, 0.95]} ariaLabel="AR vs OKS threshold" />
          </ChartCard>
        )}
        {charts.prSeries.length > 0 && (
          <ChartCard title="Precision–recall at OKS 0.5">
            <MiniLineChart series={charts.prSeries} xLabel="Recall" yLabel="Precision" xDomain={[0, 1]} ariaLabel="Precision–recall at OKS 0.5" />
          </ChartCard>
        )}
        {charts.oksHists.length > 0 && (
          <ChartCard title="Instance OKS distribution">
            <MiniLineChart
              series={charts.oksHists}
              xLabel="OKS"
              yLabel="Fraction of instances"
              yDomain={[0, charts.oksTop]}
              xDomain={[0, 1]}
              ariaLabel="Instance OKS distribution"
            />
          </ChartCard>
        )}
      </div>
    </div>
  );
}
