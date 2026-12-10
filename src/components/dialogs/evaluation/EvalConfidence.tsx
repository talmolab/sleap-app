/**
 * Confidence tab: the scores in each run's predictions (labels_pr), and how
 * node error depends on them — what a score cutoff would keep and how
 * accurate the kept points are.
 */
import { useMemo } from "react";
import { Loader2 } from "lucide-react";
import { MiniLineChart, type MiniSeries } from "@/components/charts/MiniLineChart";
import {
  cutoffCurve,
  errorByScore,
  instanceScoresVary,
  nodeScoreStats,
  scoreAxisMax,
  scoreErrorPairs,
  scoreHistogram,
} from "@/lib/metrics/confidence";
import type { RunFileDeps } from "@/lib/metrics/evalOnVideo";
import { distsOf, type EvalModel } from "@/lib/metrics/evaluation";
import type { RunFilesResult } from "@/lib/metrics/runFiles";
import { ChartCard, NodeBarChart } from "./evalCharts";
import { useRunFiles } from "./useRunFiles";

const fmtScore = (v: number) => v.toFixed(2);

export function EvalConfidence({
  models,
  pckThreshold,
  deps,
  results,
  onResult,
}: {
  models: EvalModel[];
  pckThreshold: number;
  /** File access for the run folders (defaults to the desktop filesystem). */
  deps?: RunFileDeps;
  /** Run files read so far, by run dir (see useRunFiles: shared with the Coverage tab). */
  results: Record<string, RunFilesResult>;
  onResult: (runDir: string, result: RunFilesResult) => void;
}) {
  useRunFiles(models, deps, results, onResult);

  const loaded = useMemo(
    () =>
      models.flatMap((m) => {
        const r = results[m.key];
        return r?.ok && r.confidence ? [{ m, c: r.confidence }] : [];
      }),
    [models, results],
  );

  const charts = useMemo(() => {
    if (loaded.length === 0) return null;
    // One score axis for every chart and model.
    const max = scoreAxisMax(loaded.flatMap(({ c }) => c.pointScores.flat()));
    const step = max / 20;
    const cutoffs = Array.from({ length: 21 }, (_, i) => +(i * step).toFixed(6));

    const hist: MiniSeries[] = [];
    const errBy: MiniSeries[] = [];
    const kept: MiniSeries[] = [];
    const keptPck: MiniSeries[] = [];
    const inst: MiniSeries[] = [];
    let errTop = 1;
    for (const { m, c } of loaded) {
      const all = c.pointScores.flat();
      const h = scoreHistogram(all, max);
      hist.push({ label: m.name, color: m.color, x: h.x, y: h.y });
      const pairs = scoreErrorPairs(c, distsOf(m.metrics));
      const e = errorByScore(pairs, max);
      errBy.push({ label: m.name, color: m.color, x: e.x, y: e.mean, dots: true });
      errTop = Math.max(errTop, ...e.mean.filter((v): v is number => v !== null));
      const curve = cutoffCurve(pairs, cutoffs, pckThreshold);
      kept.push({ label: m.name, color: m.color, x: cutoffs, y: curve.map((p) => p.kept) });
      keptPck.push({ label: m.name, color: m.color, x: cutoffs, y: curve.map((p) => p.pck) });
      if (instanceScoresVary(c.instanceScores)) {
        const ih = scoreHistogram(c.instanceScores, scoreAxisMax(c.instanceScores));
        inst.push({ label: m.name, color: m.color, x: ih.x, y: ih.y });
      }
    }
    const top = (series: MiniSeries[]) => {
      const t = Math.max(0, ...series.flatMap((s) => s.y.filter((v): v is number => v !== null)));
      return t > 0 ? Math.min(1, Math.ceil(t * 10) / 10) : 1;
    };

    const nodes = loaded[0].m.nodes;
    const sameNodes = loaded.every(({ m }) => m.nodes.join("\u0000") === nodes.join("\u0000"));
    const nodeMean = loaded.map(({ m, c }) => {
      const st = nodeScoreStats(c.pointScores);
      return { label: m.name, color: m.color, values: st.map((s) => s.mean), spread: st.map((s) => s.sd) };
    });

    return { max, hist, histTop: top(hist), errBy, errTop: Math.ceil(errTop), kept, keptPck, inst, instTop: top(inst), nodes, sameNodes, nodeMean };
  }, [loaded, pckThreshold]);

  return (
    <div className="space-y-3">
      <p className="text-[11px] text-muted-foreground">
        Scores of each model's predictions on the evaluated split (<span className="font-mono">labels_pr</span> in the
        run folder), joined to their errors by matching each evaluated instance to its prediction. Scores are
        confidence-map peak heights, not probabilities, and can be above 1.
      </p>

      <ul className="space-y-1 text-[11px]">
        {models.map((m) => {
          const r = results[m.key];
          const c = r?.ok ? r.confidence : null;
          const rows = distsOf(m.metrics).length;
          return (
            <li key={m.key} className="flex items-center gap-1.5">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: m.color }} />
              <span className="font-medium truncate max-w-[260px]">{m.name}</span>
              <span className="text-muted-foreground">
                {!r ? (
                  <span className="inline-flex items-center gap-1">
                    <Loader2 className="h-3 w-3 animate-spin" /> Reading the run's files…
                  </span>
                ) : !r.ok ? (
                  `· ${r.reason}`
                ) : !c ? (
                  "· no matched instances to score"
                ) : (
                  `· ${c.linked} of ${rows} matched instances linked to their predictions`
                )}
              </span>
            </li>
          );
        })}
      </ul>

      {charts && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <ChartCard title="Point score distribution">
            <MiniLineChart
              series={charts.hist}
              xLabel="Point score"
              yLabel="Fraction of points"
              xDomain={[0, charts.max]}
              yDomain={[0, charts.histTop]}
              formatX={fmtScore}
              ariaLabel="Point score distribution"
            />
          </ChartCard>
          <ChartCard title="Mean point score by node (± SD)">
            {charts.sameNodes ? (
              <NodeBarChart
                nodes={charts.nodes}
                series={charts.nodeMean}
                max={charts.max}
                format={fmtScore}
                ariaLabel="Mean point score by node"
              />
            ) : (
              <p className="text-[11px] text-muted-foreground py-2">These models have different skeletons.</p>
            )}
          </ChartCard>
          <ChartCard title="Node error by point score">
            <MiniLineChart
              series={charts.errBy}
              xLabel="Point score"
              yLabel="Mean error (px)"
              xDomain={[0, charts.max]}
              yDomain={[0, charts.errTop]}
              formatX={fmtScore}
              formatY={(v) => v.toFixed(0)}
              ariaLabel="Node error by point score"
            />
          </ChartCard>
          <ChartCard title={`PCK@${pckThreshold} px of the points at or above a score cutoff`}>
            <MiniLineChart
              series={charts.keptPck}
              xLabel="Score cutoff"
              yLabel={`PCK@${pckThreshold}`}
              xDomain={[0, charts.max]}
              yDomain={[0, 1]}
              formatX={fmtScore}
              ariaLabel="PCK of the points kept by a score cutoff"
            />
          </ChartCard>
          <ChartCard title="Points kept by a score cutoff">
            <MiniLineChart
              series={charts.kept}
              xLabel="Score cutoff"
              yLabel="Fraction kept"
              xDomain={[0, charts.max]}
              yDomain={[0, 1]}
              formatX={fmtScore}
              ariaLabel="Points kept by a score cutoff"
            />
          </ChartCard>
          <ChartCard title="Instance score distribution">
            {charts.inst.length > 0 ? (
              <MiniLineChart
                series={charts.inst}
                xLabel="Instance score"
                yLabel="Fraction of instances"
                yDomain={[0, charts.instTop]}
                formatX={fmtScore}
                ariaLabel="Instance score distribution"
              />
            ) : (
              <p className="text-[11px] text-muted-foreground py-2">
                Every instance scores the same, so there's nothing to plot. A centered-instance model is evaluated on
                crops around the labeled centroids, so its instance scores are all 1; its point scores above carry the
                confidence.
              </p>
            )}
          </ChartCard>
        </div>
      )}
    </div>
  );
}
