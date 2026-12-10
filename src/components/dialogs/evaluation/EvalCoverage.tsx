/**
 * Coverage tab: on the frames the run evaluated, how many labeled animals each
 * model missed or added. Distance, PCK and OKS only score matched instances, so
 * a model that skips an animal entirely can look fine by those.
 */
import { useEffect } from "react";
import { Loader2 } from "lucide-react";
import {
  defaultRunFileDeps,
  loadRunCoverage,
  type FrameCoverage,
  type RunFileDeps,
} from "@/lib/metrics/evalOnVideo";
import { videoName, type EvalModel } from "@/lib/metrics/evaluation";
import type { ShowInstance } from "./EvalInstances";

/** One run's coverage, or why it couldn't be read. */
export type CoverageResult = { ok: true; coverage: FrameCoverage } | { ok: false; reason: string };
type Result = CoverageResult;

const LIST_MAX = 30;

export function EvalCoverage({
  models,
  onShow,
  deps,
  results,
  onResult,
}: {
  models: EvalModel[];
  onShow?: ShowInstance;
  /** File access for the run folders (defaults to the desktop filesystem). */
  deps?: RunFileDeps;
  /**
   * Results so far, by run dir. Held by the evaluation window rather than this
   * tab, which unmounts whenever another tab is chosen: the run's .slp files are
   * read once, not on every visit.
   */
  results: Record<string, Result>;
  onResult: (runDir: string, result: Result) => void;
}) {

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let d: RunFileDeps;
      try {
        d = deps ?? (await defaultRunFileDeps());
      } catch (e) {
        const reason = `Run folders can't be read here: ${e instanceof Error ? e.message : String(e)}`;
        if (!cancelled) for (const m of models) onResult(m.key, { ok: false, reason });
        return;
      }
      for (const m of models) {
        if (results[m.key]) continue;
        const r = await loadRunCoverage(m.key, m.metrics.split, d).catch(
          (e): Result => ({ ok: false, reason: e instanceof Error ? e.message : String(e) }),
        );
        if (cancelled) return;
        onResult(m.key, r);
      }
    })();
    return () => {
      cancelled = true;
    };
    // Load each model once: `results` only grows while the models stay the same.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models, deps]);

  return (
    <div className="space-y-3">
      <p className="text-[11px] text-muted-foreground">
        Frames of the evaluated split that have labels, compared with each model's predictions on them
        (<span className="font-mono">labels_gt</span> and <span className="font-mono">labels_pr</span> in the run
        folder). Missing: labeled animals with no prediction. Extra: predictions beyond the labeled count.
      </p>
      {models.map((m) => {
        const r = results[m.key];
        return (
          <div key={m.key} className="rounded-md border border-border/50">
            <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 border-b border-border/50 text-[11px]">
              <span className="h-2 w-2 rounded-full" style={{ background: m.color }} />
              <span className="font-semibold truncate max-w-[320px]" title={m.key}>
                {m.name}
              </span>
              {!r ? (
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" /> Reading the run's files…
                </span>
              ) : !r.ok ? (
                <span className="text-muted-foreground">{r.reason}</span>
              ) : (
                <>
                  <span className="text-muted-foreground">{r.coverage.frames} labeled frames ·</span>
                  {r.coverage.missing === 0 && r.coverage.extra === 0 ? (
                    <span className="text-emerald-600 dark:text-emerald-400">every labeled animal predicted, none extra</span>
                  ) : (
                    <span>
                      <span className={r.coverage.missing ? "text-red-500" : ""}>{r.coverage.missing} missing</span>
                      {" · "}
                      <span className={r.coverage.extra ? "text-amber-500" : ""}>{r.coverage.extra} extra</span>
                      <span className="text-muted-foreground"> on {r.coverage.mismatches.length} frames</span>
                    </span>
                  )}
                </>
              )}
            </div>
            {r?.ok && r.coverage.mismatches.length > 0 && (
              <ul className="max-h-48 overflow-y-auto divide-y divide-border/30" aria-label={`Frames ${m.name} got wrong`}>
                {r.coverage.mismatches.slice(0, LIST_MAX).map((f) => {
                  const content = (
                    <>
                      <span className="tabular-nums">frame {f.frameIdx}</span>
                      <span className="text-muted-foreground truncate max-w-[260px]" title={f.videoPath}>
                        {videoName(f.videoPath)}
                      </span>
                      <span className="ml-auto whitespace-nowrap">
                        {f.labeled} labeled · {f.predicted} predicted
                      </span>
                    </>
                  );
                  const cls = "flex w-full items-center gap-2 px-2 py-1 text-[11px] text-left";
                  return (
                    <li key={`${f.videoPath}:${f.frameIdx}`}>
                      {onShow ? (
                        <button
                          type="button"
                          className={`${cls} hover:bg-muted/60 cursor-pointer`}
                          title={`Show frame ${f.frameIdx} on the video, with this model's predictions`}
                          onClick={() => onShow(m, f.videoPath, f.frameIdx)}
                        >
                          {content}
                        </button>
                      ) : (
                        <div className={cls}>{content}</div>
                      )}
                    </li>
                  );
                })}
                {r.coverage.mismatches.length > LIST_MAX && (
                  <li className="px-2 py-1 text-[11px] text-muted-foreground">
                    and {r.coverage.mismatches.length - LIST_MAX} more frames
                  </li>
                )}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}
