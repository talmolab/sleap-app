/**
 * Predict ▸ Evaluate Box Predictions… (#659): score a file of predicted boxes
 * against the labels with `sleap-nn eval --match_method bbox` (COCO-style box
 * AP/AR, precision/recall at the best-F1 threshold, mean IoU), and show the
 * result in the same detailed view as a trained detector's metrics.
 *
 * Desktop only (it runs sleap-nn). Ground truth defaults to the saved project,
 * predictions to the newest `*.predictions.slp` in its `predictions/` folder.
 *
 * With two or more box categories, the app then reads both files and scores
 * each category itself (`lib/boxEvalByCategory.ts`, a port of sleap-nn's
 * scorer), for the metrics window's per-category table.
 */
import { useEffect, useState } from "react";
import { useAppStore } from "@/stores/appStore";
import type { BboxSource } from "@/stores/trainingStore";
import type { ModelMetricsRow } from "@/lib/metrics/types";
import type { Labels } from "@talmolab/sleap-io.js";
import { buildBoxCategoryBreakdown, type BoxCategoryBreakdown } from "@/lib/boxEvalByCategory";
import { categoryColor, ignoreCategory } from "@/lib/boxCategories";
import {
  boxEvalMetricsPath,
  boxEvalRow,
  buildBoxEvalArgs,
  joinPath,
  metricsJsonPath,
  baseName,
} from "@/lib/boxTools";
import { DetailedModelMetricsDialog } from "@/components/dialogs/DetailedModelMetricsDialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { NumberInput } from "@/components/NumberInput";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const SOURCES: { value: BboxSource; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "bboxes", label: "Drawn boxes" },
  { value: "instances", label: "Boxes around poses" },
  { value: "masks", label: "Mask outlines" },
];

async function pickSlp(title: string): Promise<string | null> {
  try {
    const { open } = await import("@/lib/nativeDialog");
    const picked = await open({ title, filters: [{ name: "SLEAP labels", extensions: ["slp"] }] });
    return typeof picked === "string" ? picked : Array.isArray(picked) ? (picked[0] ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * The newest of `names` that is a `*.predictions.slp`, by the run timestamp in
 * it (`<video_><source>[.<tag>].<YYMMDD_HHMMSS>.predictions.slp`, see
 * formatPredictionsTimestamp). Sorting whole names would rank by the source
 * name first, e.g. an old `video0_a.slp…` run above a new `b.slp…` one.
 */
export function newestPredictionsName(names: readonly string[]): string | null {
  const stamp = (n: string) => /\.(\d{6}_\d{6})\.predictions\.slp$/.exec(n)?.[1] ?? "";
  const runs = names.filter((n) => n.endsWith(".predictions.slp"));
  runs.sort((a, b) => stamp(a).localeCompare(stamp(b)) || a.localeCompare(b));
  return runs.at(-1) ?? null;
}

/** The newest `*.predictions.slp` in `<project dir>/predictions`, or null. */
async function newestPredictions(projectPath: string): Promise<string | null> {
  try {
    const { dirname } = await import("@tauri-apps/api/path");
    const { readDir, exists } = await import("@tauri-apps/plugin-fs");
    const dir = joinPath(await dirname(projectPath), "predictions");
    if (!(await exists(dir))) return null;
    const names = (await readDir(dir)).filter((e) => !e.isDirectory).map((e) => e.name);
    const last = newestPredictionsName(names);
    return last ? joinPath(dir, last) : null;
  } catch {
    return null;
  }
}

/**
 * Score each box category: read the ground truth (or use the open project's
 * labels, when they are what was saved) and the predictions, and match boxes
 * within their category. Null when the boxes have no categories to break down.
 */
async function categoryBreakdown(
  groundTruthPath: string,
  predictedPath: string,
  projectLabels: Labels | null,
): Promise<BoxCategoryBreakdown | null> {
  const { readFile } = await import("@tauri-apps/plugin-fs");
  const { loadSlp } = await import("@/lib/slpRead");
  const read = async (path: string) =>
    loadSlp(await readFile(path), {
      openVideos: false,
      h5: { filenameHint: baseName(path) },
      format3: "view",
      refusal: "throw",
    });
  const gt = projectLabels ?? (await read(groundTruthPath));
  const pred = await read(predictedPath);
  return buildBoxCategoryBreakdown(gt, pred, {
    ignoreCategory: ignoreCategory(gt),
    colorOf: (name) => categoryColor(gt, name),
  });
}

export function BoxEvaluationDialog() {
  const open = useAppStore((s) => s.boxEvaluationOpen);
  const set = useAppStore((s) => s.set);
  const projectPath = useAppStore((s) => s.projectPath);
  const hasChanges = useAppStore((s) => s.hasChanges);
  const labels = useAppStore((s) => s.labels);

  const [groundTruth, setGroundTruth] = useState<string | null>(null);
  const [predicted, setPredicted] = useState<string | null>(null);
  const [bboxSource, setBboxSource] = useState<BboxSource>("auto");
  const [bboxPadding, setBboxPadding] = useState(0);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [row, setRow] = useState<ModelMetricsRow | null>(null);

  useEffect(() => {
    if (!open) return;
    setGroundTruth(projectPath);
    setError(null);
    setLog([]);
    if (projectPath) newestPredictions(projectPath).then((p) => setPredicted((cur) => cur ?? p));
  }, [open, projectPath]);

  const close = () => !running && set("boxEvaluationOpen", false);

  const run = async () => {
    if (!groundTruth || !predicted) return;
    const metricsPath = boxEvalMetricsPath(predicted);
    // Ground truth from the open project: sleap-nn < 0.4.0a5 can't read the
    // app's SLP 3.0 files, so it reads the job's 2.x copy of the project.
    const { createJobLabelsCopy, jobLabelsPath } = await import("@/lib/jobLabelsFile");
    const addLog = (line: string) => setLog((l) => [...l.slice(-200), line]);
    const labelsCopy = createJobLabelsCopy("inference", addLog);
    setRunning(true);
    setError(null);
    setLog([]);
    try {
      const { runPythonCommand } = await import("@/platform/backend");
      const groundTruthPath = await jobLabelsPath(groundTruth, labelsCopy);
      const ok = await runPythonCommand(
        "sleap-nn",
        buildBoxEvalArgs({ groundTruthPath, predictedPath: predicted, metricsPath, bboxSource, bboxPadding }),
        (e) => {
          if (e.event === "stdout" || e.event === "stderr") addLog(e.data.line);
        },
      );
      if (!ok) {
        setError("sleap-nn eval failed; see the log.");
        return;
      }
      const { readTextFile } = await import("@tauri-apps/plugin-fs");
      // sleap-nn writes NaN as null in the JSON, so plain JSON.parse reads it.
      const raw = JSON.parse(await readTextFile(metricsJsonPath(metricsPath)));
      const evalRow = boxEvalRow(predicted, raw);
      // sleap-nn scored the categories as separate classes: break them down. Its
      // GT boxes are the drawn ones only under the "auto" / "bboxes" sources
      // (boxes derived from poses or masks have no category).
      const classes = evalRow.metrics?.bbox?.categories ?? [];
      if (classes.length >= 2 && (bboxSource === "auto" || bboxSource === "bboxes")) {
        try {
          const useProject = groundTruth === projectPath && !hasChanges ? labels : null;
          evalRow.boxCategories = (await categoryBreakdown(groundTruth, predicted, useProject)) ?? undefined;
        } catch (e) {
          evalRow.boxCategoriesNote = `No per-category breakdown: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
      setRow(evalRow);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      await labelsCopy.release();
      setRunning(false);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && close()}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Evaluate Box Predictions</DialogTitle>
            <DialogDescription>
              Score predicted boxes against the labeled boxes (or boxes derived from labeled poses), as sleap-nn scores
              a box detector: AP and AR over IoU 0.5–0.95, precision and recall, mean IoU.
            </DialogDescription>
          </DialogHeader>
          <div className="flex min-w-0 flex-col gap-3 text-sm">
            <div className="flex items-center gap-2">
              <span className="w-28 shrink-0">Predictions</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={predicted ?? ""}>
                {predicted ? baseName(predicted) : "None picked"}
              </span>
              <Button variant="outline" size="sm" disabled={running}
                onClick={async () => { const p = await pickSlp("Predicted boxes (.slp)"); if (p) setPredicted(p); }}>
                Browse…
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-28 shrink-0">Ground truth</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={groundTruth ?? ""}>
                {groundTruth ? baseName(groundTruth) : "Save the project, or pick a labels file"}
              </span>
              <Button variant="outline" size="sm" disabled={running}
                onClick={async () => { const p = await pickSlp("Labels with ground truth (.slp)"); if (p) setGroundTruth(p); }}>
                Browse…
              </Button>
            </div>
            {groundTruth && groundTruth === projectPath && hasChanges && (
              <p className="text-xs text-amber-500">The project has unsaved changes: sleap-nn reads the saved file.</p>
            )}
            <div className="flex items-center gap-2">
              <span className="w-28 shrink-0">Box source</span>
              <Select value={bboxSource} onValueChange={(v) => setBboxSource(v as BboxSource)} disabled={running}>
                <SelectTrigger className="h-8 w-44"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {SOURCES.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-28 shrink-0">Box padding (px)</span>
              <NumberInput min={0} step={1} value={bboxPadding} onCommit={setBboxPadding} className="h-8 w-24" disabled={running} />
            </div>
            <p className="text-xs text-muted-foreground">
              Use the detector's own box source and padding (its Training settings), so ground truth is boxed the way it
              was trained.
            </p>
            {log.length > 0 && (
              <pre className="max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-[11px]">
                {log.join("\n")}
              </pre>
            )}
            {error && <p className="text-xs text-destructive select-text">{error}</p>}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={close} disabled={running}>Close</Button>
            <Button onClick={run} disabled={running || !groundTruth || !predicted}>
              {running ? "Evaluating…" : "Evaluate"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DetailedModelMetricsDialog open={!!row} onOpenChange={(o) => !o && setRow(null)} row={row} />
    </>
  );
}
