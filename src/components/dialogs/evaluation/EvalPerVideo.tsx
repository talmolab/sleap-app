/** Per-video tab: each video's matched instances, error, PCK and OKS, per model. */
import { useMemo } from "react";
import { bestIndex, perVideoBreakdown, videoName, type EvalModel, type VideoBreakdown } from "@/lib/metrics/evaluation";

const fmt = (v: number | null | undefined, digits: number) =>
  typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—";

const COLUMNS: { key: keyof VideoBreakdown; label: string; digits: number; lowerBetter?: boolean; neutral?: boolean }[] = [
  { key: "instances", label: "Instances", digits: 0, neutral: true },
  { key: "meanError", label: "Mean error (px)", digits: 2, lowerBetter: true },
  { key: "pck", label: "PCK", digits: 3 },
  { key: "meanOks", label: "Mean OKS", digits: 3 },
];

export function EvalPerVideo({ models, pckThreshold }: { models: EvalModel[]; pckThreshold: number }) {
  const { videos, byModel } = useMemo(() => {
    const byModel = models.map((m) => new Map(perVideoBreakdown(m.metrics, pckThreshold).map((r) => [r.videoPath, r])));
    const videos = Array.from(new Set(byModel.flatMap((map) => [...map.keys()])));
    return { videos, byModel };
  }, [models, pckThreshold]);
  const multi = models.length > 1;

  if (videos.length === 0) {
    return <p className="text-sm text-muted-foreground py-4">No matched instances.</p>;
  }

  return (
    <div className="space-y-2">
      <p className="text-[11px] text-muted-foreground">
        Matched instances in each video of the evaluated split. PCK is at {pckThreshold} px.
        {multi ? " The best model for each video is highlighted." : ""}
      </p>
      <div className="overflow-x-auto rounded-md border border-border/50">
        <table className="w-full text-[11px]">
          <thead>
            <tr className="border-b border-border/50">
              <th rowSpan={multi ? 2 : 1} className="text-left font-medium text-muted-foreground px-2 py-1.5 align-bottom">
                Video
              </th>
              {multi
                ? models.map((m) => (
                    <th key={m.key} colSpan={COLUMNS.length} className="text-center font-medium px-2 pt-1.5 border-l border-border/40" title={m.key}>
                      <span className="inline-flex items-center gap-1.5 max-w-[240px]">
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: m.color }} />
                        <span className="truncate">{m.name}</span>
                      </span>
                    </th>
                  ))
                : COLUMNS.map((c) => (
                    <th key={c.key} className="text-right font-medium text-muted-foreground px-2 py-1.5">
                      {c.label}
                    </th>
                  ))}
            </tr>
            {multi && (
              <tr className="border-b border-border/50">
                {models.map((m) =>
                  COLUMNS.map((c, ci) => (
                    <th
                      key={`${m.key}-${c.key}`}
                      className={`text-right font-normal text-muted-foreground px-2 pb-1.5 ${ci === 0 ? "border-l border-border/40" : ""}`}
                    >
                      {c.label}
                    </th>
                  )),
                )}
              </tr>
            )}
          </thead>
          <tbody className="select-text">
            {videos.map((video) => {
              const rows = byModel.map((map) => map.get(video));
              const best = Object.fromEntries(
                COLUMNS.map((c) => [
                  c.key,
                  multi && !c.neutral ? bestIndex(rows.map((r) => (r ? (r[c.key] as number | null) : null)), !!c.lowerBetter) : -1,
                ]),
              );
              return (
                <tr key={video} className="border-b border-border/25 last:border-0">
                  <td className="px-2 py-1 font-mono max-w-[260px] truncate" title={video}>
                    {videoName(video)}
                  </td>
                  {rows.map((r, mi) =>
                    COLUMNS.map((c, ci) => (
                      <td
                        key={`${models[mi].key}-${c.key}`}
                        className={`px-2 py-1 text-right font-mono tabular-nums ${ci === 0 && multi ? "border-l border-border/40" : ""} ${best[c.key] === mi ? "font-semibold text-emerald-600 dark:text-emerald-400" : ""}`}
                      >
                        {fmt(r ? (r[c.key] as number | null) : null, c.digits)}
                      </td>
                    )),
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
