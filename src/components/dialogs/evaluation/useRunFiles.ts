/**
 * Read each compared run's labels_gt / labels_pr once, for the tabs that need
 * them (Coverage, Confidence). The results are held by the evaluation window,
 * not the tab, which unmounts whenever another tab is chosen: whichever of
 * those tabs is opened first reads the files, and the other reuses them.
 */
import { useEffect } from "react";
import { defaultRunFileDeps, type RunFileDeps } from "@/lib/metrics/evalOnVideo";
import { loadRunFiles, type RunFilesResult } from "@/lib/metrics/runFiles";
import type { EvalModel } from "@/lib/metrics/evaluation";

export function useRunFiles(
  models: EvalModel[],
  deps: RunFileDeps | undefined,
  results: Record<string, RunFilesResult>,
  onResult: (runDir: string, result: RunFilesResult) => void,
) {
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let d: RunFileDeps;
      try {
        d = deps ?? (await defaultRunFileDeps());
      } catch (e) {
        const reason = `Run folders can't be read here: ${e instanceof Error ? e.message : String(e)}`;
        if (!cancelled) for (const m of models) if (!results[m.key]) onResult(m.key, { ok: false, reason });
        return;
      }
      for (const m of models) {
        if (results[m.key]) continue;
        const r = await loadRunFiles(m.key, m.metrics, d).catch(
          (e): RunFilesResult => ({ ok: false, reason: e instanceof Error ? e.message : String(e) }),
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
}
