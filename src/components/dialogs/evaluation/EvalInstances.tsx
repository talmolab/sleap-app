/**
 * Instances tab: rank matched instances by a metric to find the worst ones,
 * filter them, and see errors over time (timeline) and by node over time
 * (heatmap).
 */
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { MiniLineChart } from "@/components/charts/MiniLineChart";
import {
  badness,
  distsOf,
  errorColor,
  errorHeatmap,
  filterInstances,
  instanceOks,
  instanceScores,
  lowerIsBetter,
  rankWorst,
  robustMax,
  videoName,
  evaluatedFrames,
  frameKey,
  type EvalModel,
  type InstanceMetric,
} from "@/lib/metrics/evaluation";
import { ErrorHeatmapChart, ErrorScaleLegend } from "./evalCharts";

const PAGE = 50;

function metricLabel(metric: InstanceMetric, pckThreshold: number): string {
  return metric === "distance" ? "Mean node error (px)" : metric === "pck" ? `PCK@${pckThreshold} px` : "OKS";
}

function formatValue(metric: InstanceMetric, v: number | null): string {
  if (v === null) return "—";
  return metric === "distance" ? `${v.toFixed(1)} px` : metric === "pck" ? `${Math.round(v * 100)}%` : v.toFixed(3);
}

/** The Instances tab's choices, kept by the window so they survive a trip to the video. */
export interface InstancesView {
  modelIdx: number;
  metric: InstanceMetric;
  threshold: number | null;
  worstNode: number | null;
  videoQuery: string;
  timelineVideo: string | null;
}

export const DEFAULT_INSTANCES_VIEW: InstancesView = {
  modelIdx: 0,
  metric: "distance",
  threshold: null,
  worstNode: null,
  videoQuery: "",
  timelineVideo: null,
};

/** Called to open an instance's frame on the video, with that model's predictions. */
export type ShowInstance = (model: EvalModel, videoPath: string, frameIdx: number) => void;

export function EvalInstances({
  models,
  pckThreshold,
  view,
  onViewChange,
  onShow,
}: {
  models: EvalModel[];
  pckThreshold: number;
  view: InstancesView;
  onViewChange: (next: InstancesView) => void;
  onShow?: ShowInstance;
}) {
  const { modelIdx, metric, threshold, worstNode, videoQuery, timelineVideo } = view;
  const set = (patch: Partial<InstancesView>) => onViewChange({ ...view, ...patch });
  // Filters are per model and metric: changing either starts them over.
  const setModelIdx = (i: number) => set({ modelIdx: i, threshold: null, worstNode: null });
  const setMetric = (m: InstanceMetric) => set({ metric: m, threshold: null, worstNode: null });
  const setThreshold = (v: number | null) => set({ threshold: v });
  const setWorstNode = (v: number | null) => set({ worstNode: v });
  const setVideoQuery = (v: string) => set({ videoQuery: v });
  const setTimelineVideo = (v: string) => set({ timelineVideo: v });
  const [limit, setLimit] = useState(PAGE);
  const model = models[Math.min(modelIdx, models.length - 1)];
  const oksAvailable = !!instanceOks(model?.metrics);

  useEffect(() => setLimit(PAGE), [modelIdx, metric]);
  useEffect(() => {
    if (metric === "oks" && !oksAvailable) onViewChange({ ...view, metric: "distance", threshold: null, worstNode: null });
  }, [metric, oksAvailable, view, onViewChange]);

  const scores = useMemo(() => instanceScores(model?.metrics, metric, pckThreshold), [model, metric, pckThreshold]);
  const ranked = useMemo(() => rankWorst(scores, metric), [scores, metric]);
  const shown = useMemo(
    () => filterInstances(ranked, metric, { threshold, worstNode, videoQuery }),
    [ranked, metric, threshold, worstNode, videoQuery],
  );
  const values = scores.map((s) => s.value).filter((v): v is number => v !== null);
  const sliderMax = lowerIsBetter(metric) ? Math.max(1, Math.ceil(Math.max(0, ...values))) : 1;
  const colorCap = lowerIsBetter(metric) ? Math.max(1, robustMax(values)) : 1;
  const dists = distsOf(model?.metrics);
  // When comparing: the other models' evaluated frames, to mark the rows they
  // have no prediction on (models evaluated on different validation splits).
  const others = useMemo(
    () => models.filter((m) => m !== model).map((m) => ({ model: m, frames: evaluatedFrames(m) })),
    [models, model],
  );

  // Timeline and heatmap show one video: by default the one with the most instances.
  const videos = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of scores) counts.set(s.videoPath, (counts.get(s.videoPath) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]).map(([v]) => v);
  }, [scores]);
  const video = timelineVideo && videos.includes(timelineVideo) ? timelineVideo : (videos[0] ?? null);

  const timeline = useMemo(() => {
    const withPoints = models.flatMap((m) => {
      const pts = instanceScores(m.metrics, metric, pckThreshold)
        .filter((s) => s.videoPath === video && s.value !== null)
        .sort((a, b) => a.frameIdx - b.frameIdx);
      return pts.length ? [{ model: m, pts }] : [];
    });
    const series = withPoints.map(({ model: m, pts }) => ({
      label: m.name,
      color: m.color,
      x: pts.map((p) => p.frameIdx),
      y: pts.map((p) => p.value),
      dots: true,
    }));
    const top = lowerIsBetter(metric)
      ? Math.max(1, ...series.flatMap((s) => s.y.filter((v): v is number => v !== null)))
      : 1;
    return { series, models: withPoints.map((w) => w.model), top };
  }, [models, metric, pckThreshold, video]);

  // Ranking by PCK colours the heatmap by hit rate at the threshold; otherwise by mean error.
  const heatmapHitRate = metric === "pck";
  const heatmap = useMemo(() => {
    const rows = scores.filter((s) => s.videoPath === video).map((s) => s.index);
    const hm = errorHeatmap(
      dists,
      model?.metrics.distance?.frame_idxs ?? [],
      rows,
      undefined,
      heatmapHitRate ? pckThreshold : undefined,
    );
    return { hm, rows, cap: heatmapHitRate ? 1 : Math.max(1, robustMax(hm.cells.flat())) };
  }, [scores, video, dists, model, heatmapHitRate, pckThreshold]);

  /**
   * A heatmap cell opens the instance in its frame range with the largest
   * error on its node, or one where the node is missing when none was measured.
   */
  const showCell = (node: number, column: number) => {
    if (!onShow || !model || video === null) return;
    const [a, b] = heatmap.hm.columns[column];
    const frames = model.metrics.distance?.frame_idxs ?? [];
    let best: number | null = null;
    let missing: number | null = null;
    for (const i of heatmap.rows) {
      const f = frames[i];
      if (f < a || f > b) continue;
      const d = dists[i]?.[node];
      if (typeof d !== "number") {
        missing ??= i;
        continue;
      }
      if (best === null || d > (dists[best][node] as number)) best = i;
    }
    const pick = best ?? missing;
    if (pick !== null) onShow(model, video, frames[pick]);
  };

  if (!model) return null;
  const unscored = scores.length - values.length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px]">
        {models.length > 1 && (
          <label className="flex items-center gap-1.5">
            <span className="text-muted-foreground">Model</span>
            <Select value={String(modelIdx)} onValueChange={(v) => setModelIdx(Number(v))}>
              <SelectTrigger size="sm" className="h-7 w-56 text-[11px]" aria-label="Model">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {models.map((m, i) => (
                  <SelectItem key={m.key} value={String(i)} className="text-[11px]">
                    <span className="h-2 w-2 rounded-full" style={{ background: m.color }} />
                    {m.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        )}
        <label className="flex items-center gap-1.5">
          <span className="text-muted-foreground">Rank by</span>
          <Select value={metric} onValueChange={(v) => setMetric(v as InstanceMetric)}>
            <SelectTrigger size="sm" className="h-7 w-44 text-[11px]" aria-label="Rank by">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="distance" className="text-[11px]">Mean node error</SelectItem>
              <SelectItem value="pck" className="text-[11px]">{`PCK@${pckThreshold} px`}</SelectItem>
              <SelectItem value="oks" disabled={!oksAvailable} className="text-[11px]">
                {oksAvailable ? "OKS" : "OKS (not in these metrics)"}
              </SelectItem>
            </SelectContent>
          </Select>
        </label>
        <div className="flex items-center gap-2 min-w-[220px]">
          <span className="text-muted-foreground whitespace-nowrap">
            {lowerIsBetter(metric) ? "Error at least" : "Score at most"}
          </span>
          <Slider
            className="w-28"
            min={0}
            max={sliderMax}
            step={lowerIsBetter(metric) ? Math.max(0.1, sliderMax / 200) : 0.01}
            value={[threshold ?? (lowerIsBetter(metric) ? 0 : 1)]}
            onValueChange={([v]) => setThreshold(v)}
            aria-label={lowerIsBetter(metric) ? "Minimum error" : "Maximum score"}
          />
          <span className="font-mono tabular-nums w-14">{threshold === null ? "any" : formatValue(metric, threshold)}</span>
        </div>
        <label className="flex items-center gap-1.5">
          <span className="text-muted-foreground">Worst node</span>
          <Select value={worstNode === null ? "any" : String(worstNode)} onValueChange={(v) => setWorstNode(v === "any" ? null : Number(v))}>
            <SelectTrigger size="sm" className="h-7 w-32 text-[11px]" aria-label="Worst node">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any" className="text-[11px]">Any</SelectItem>
              {model.nodes.map((n, j) => (
                <SelectItem key={n} value={String(j)} className="text-[11px]">{n}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <Input
          value={videoQuery}
          onChange={(e) => setVideoQuery(e.target.value)}
          placeholder="Video contains…"
          aria-label="Video contains"
          className="h-7 w-36 text-[11px]"
        />
        <Button
          variant="ghost"
          size="sm"
          className="h-7 text-[11px]"
          onClick={() => {
            setThreshold(null);
            setWorstNode(null);
            setVideoQuery("");
          }}
        >
          Reset
        </Button>
      </div>

      <div className="rounded-md border border-border/50">
        <div className="flex items-center justify-between px-2 py-1.5 border-b border-border/50 text-[11px]">
          <span className="font-semibold">
            {lowerIsBetter(metric) ? "Highest" : "Lowest"}{" "}
            {metric === "distance" ? "mean node error" : metricLabel(metric, pckThreshold)}
            <span className="font-normal text-muted-foreground">
              {" "}
              · {shown.length} of {scores.length} instances
              {unscored > 0 ? ` (${unscored} with no measurable nodes)` : ""}
            </span>
          </span>
          <ErrorScaleLegend
            low={lowerIsBetter(metric) ? "0" : formatValue(metric, 1)}
            high={lowerIsBetter(metric) ? `≥ ${formatValue(metric, colorCap)}` : formatValue(metric, 0)}
          />
        </div>
        {shown.length === 0 ? (
          <p className="text-[11px] text-muted-foreground px-2 py-4">No instances match these filters.</p>
        ) : (
          <ol className="max-h-64 overflow-y-auto divide-y divide-border/30 select-text" aria-label="Worst instances">
            {shown.slice(0, limit).map((s, rank) => {
              const worstErr = s.worstNode !== null ? dists[s.index]?.[s.worstNode] : null;
              const rowClass = "flex w-full items-center gap-2 px-2 py-1 text-[11px] text-left";
              const content = (
                <>
                  <span className="w-6 text-right text-muted-foreground tabular-nums">{rank + 1}</span>
                  <span
                    className="inline-block min-w-[4.5rem] whitespace-nowrap rounded px-1 text-center font-mono tabular-nums text-white"
                    style={{ background: s.value === null ? "gray" : errorColor(badness(s.value, metric, colorCap)) }}
                  >
                    {formatValue(metric, s.value)}
                  </span>
                  <span className="tabular-nums">frame {s.frameIdx}</span>
                  <span className="text-muted-foreground truncate max-w-[220px]" title={s.videoPath}>
                    {videoName(s.videoPath)}
                  </span>
                  {(() => {
                    const key = frameKey(s.videoPath, s.frameIdx);
                    const missing = others.filter((o) => !o.frames.has(key)).map((o) => o.model);
                    if (missing.length === 0) return null;
                    const names = missing.map((m) => m.name).join(", ");
                    return (
                      <span
                        className="inline-flex min-w-0 items-center gap-1 whitespace-nowrap text-amber-600 dark:text-amber-400"
                        title={`${names} ${missing.length === 1 ? "wasn't" : "weren't"} evaluated on this frame, so ${missing.length === 1 ? "it has" : "they have"} no prediction to compare here. The models were evaluated on different frames.`}
                        data-testid="instance-not-in-other-models"
                      >
                        <AlertTriangle className="h-3 w-3 shrink-0" />
                        <span>not in</span>
                        {missing.map((m) => (
                          <span key={m.key} className="inline-flex min-w-0 items-center gap-1">
                            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: m.color }} />
                            <span className="truncate max-w-[140px]">{m.name}</span>
                          </span>
                        ))}
                      </span>
                    );
                  })()}
                  {s.worstNode !== null && (
                    <span className="text-muted-foreground ml-auto whitespace-nowrap">
                      worst: <span className="text-foreground">{model.nodes[s.worstNode]}</span>
                      {typeof worstErr === "number" ? ` (${worstErr.toFixed(1)} px)` : ""}
                    </span>
                  )}
                </>
              );
              return (
                <li key={s.index}>
                  {onShow ? (
                    <button
                      type="button"
                      className={`${rowClass} hover:bg-muted/60 cursor-pointer`}
                      title={`Show frame ${s.frameIdx} on the video, with this model's predictions`}
                      onClick={() => onShow(model, s.videoPath, s.frameIdx)}
                    >
                      {content}
                    </button>
                  ) : (
                    <div className={rowClass}>{content}</div>
                  )}
                </li>
              );
            })}
            {shown.length > limit && (
              <li className="px-2 py-1">
                <Button variant="ghost" size="sm" className="h-6 text-[11px]" onClick={() => setLimit((n) => n + PAGE)}>
                  Show {Math.min(PAGE, shown.length - limit)} more
                </Button>
              </li>
            )}
          </ol>
        )}
      </div>

      {video !== null && (
        <>
          <div className="flex items-center gap-2 text-[11px]">
            <span className="font-semibold">Over time</span>
            {onShow && <span className="text-muted-foreground">· click a point, cell or row above to see it on the video</span>}
            {videos.length > 1 ? (
              <Select value={video} onValueChange={setTimelineVideo}>
                <SelectTrigger size="sm" className="h-7 w-64 text-[11px]" aria-label="Video">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {videos.map((v) => (
                    <SelectItem key={v} value={v} className="text-[11px]" title={v}>
                      {videoName(v)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span className="text-muted-foreground" title={video}>{videoName(video)}</span>
            )}
          </div>
          <div className="grid grid-cols-1 gap-3">
            <div className="rounded-md border border-border/50 p-2.5">
              <div className="text-xs font-semibold mb-1">{metricLabel(metric, pckThreshold)} by frame</div>
              <MiniLineChart
                series={timeline.series}
                xLabel="Frame"
                yLabel={metric === "distance" ? "Error (px)" : metric === "pck" ? "PCK" : "OKS"}
                yDomain={[0, timeline.top]}
                formatX={(v) => String(Math.round(v))}
                formatY={(v) => (lowerIsBetter(metric) ? v.toFixed(0) : v.toFixed(2))}
                width={720}
                height={180}
                ariaLabel="Error by frame"
                onPointClick={
                  onShow && video !== null
                    ? (si, x) => {
                        const m = timeline.models[si];
                        if (m) onShow(m, video, x);
                      }
                    : undefined
                }
              />
            </div>
            <div className="rounded-md border border-border/50 p-2.5">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-semibold">
                  {heatmapHitRate ? `PCK@${pckThreshold} px by node over time` : "Node error over time"}
                  {models.length > 1 ? ` · ${model.name}` : ""}
                </span>
                {heatmapHitRate ? (
                  <ErrorScaleLegend low="100%" high="0% under the threshold" />
                ) : (
                  <ErrorScaleLegend low="0 px" high={`≥ ${heatmap.cap.toFixed(1)} px`} />
                )}
              </div>
              {heatmap.hm.columns.length > 0 ? (
                <ErrorHeatmapChart
                  heatmap={heatmap.hm}
                  nodes={model.nodes}
                  cap={heatmap.cap}
                  hitRate={heatmapHitRate}
                  ariaLabel={heatmapHitRate ? "Node PCK over time" : "Node error over time"}
                  onCellClick={onShow ? showCell : undefined}
                />
              ) : (
                <p className="text-[11px] text-muted-foreground py-2">No instances in this video.</p>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
