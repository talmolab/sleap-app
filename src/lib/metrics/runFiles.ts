/**
 * Read a run's ground truth and predictions for its evaluated split once, and
 * derive everything the evaluation window needs from them: frame coverage
 * (missing / extra animals) and prediction confidence.
 */
import { pathBaseName } from "@/lib/modelOverlay/core";
import { linkPredictions, type ConfidenceData } from "./confidence";
import { frameCoverage, runSplitFiles, type FrameCoverage, type RunFileDeps } from "./evalOnVideo";
import type { ModelMetrics } from "./types";

/** One run's coverage and confidence, or why its files couldn't be read. */
export type RunFilesResult =
  | { ok: true; coverage: FrameCoverage; confidence: ConfidenceData | null }
  | { ok: false; reason: string };

export async function loadRunFiles(runDir: string, metrics: ModelMetrics, deps: RunFileDeps): Promise<RunFilesResult> {
  const { gt, pr } = runSplitFiles(runDir, metrics.split);
  try {
    if (!(await deps.exists(gt))) return { ok: false, reason: `No ${pathBaseName(gt)} in the run folder` };
    if (!(await deps.exists(pr))) return { ok: false, reason: `No ${pathBaseName(pr)} in the run folder` };
    const [gtLabels, prLabels] = await Promise.all([deps.loadPath(gt), deps.loadPath(pr)]);
    const confidence = metrics.distance
      ? linkPredictions(metrics.distance, gtLabels, prLabels, metrics.mode === "centroid")
      : null;
    return { ok: true, coverage: frameCoverage(gtLabels, prLabels), confidence };
  } catch (e) {
    return { ok: false, reason: `Couldn't read the run's files: ${e instanceof Error ? e.message : String(e)}` };
  }
}
