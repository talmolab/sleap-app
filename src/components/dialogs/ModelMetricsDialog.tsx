/**
 * "Metrics for Trained Models" table (parity with classic SLEAP
 * `MetricsTableDialog`, sleap/gui/dialogs/metrics.py:21-155).
 *
 * Seeds rows from the given run directories (typically
 * `useTrainingStore.modelOutputDirs`, i.e. models trained this session), plus
 * an auto-scan of the current project's `models/` folder on open (see
 * `findTrainedModels` — same scan `InferencePanel` uses to auto-select a
 * model), loads each model's metrics + config, and shows a sortable-ish
 * table. "Add Trained Model(s)…" appends more run dirs via the Tauri
 * directory picker. Clicking a row opens the detailed metrics dialog.
 *
 * Training/metrics are desktop-only: in the browser the loader can't read the
 * filesystem, so rows load with empty (—) metrics cells and the Add button is
 * a no-op (the directory picker throws and is swallowed).
 */

import { useEffect, useMemo, useState } from "react";
import { FolderPlus, Loader2, AlertCircle, BarChart3 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { buildModelMetricsRow, runDirName } from "@/lib/metrics/loadModelMetrics";
import type { ModelMetricsRow } from "@/lib/metrics/types";
import { DetailedModelMetricsDialog } from "@/components/dialogs/DetailedModelMetricsDialog";
import { ModelEvaluationDialog } from "@/components/dialogs/evaluation/ModelEvaluationDialog";
import { Checkbox } from "@/components/ui/checkbox";
import { evalModelsFrom, hasInstanceErrors } from "@/lib/metrics/evaluation";
import { defaultRunFileDeps, runSplitFiles, showOnVideo, type RunFileDeps } from "@/lib/metrics/evalOnVideo";
import type { ShowInstance } from "@/components/dialogs/evaluation/EvalInstances";
import { useModelOverlayStore } from "@/stores/modelOverlayStore";
import { useEvalReturnStore } from "@/stores/evalReturnStore";
import { toast } from "@/lib/notify";

/** Used where run folders can't be read (the browser): the frame still opens, without predictions. */
/** The "Back to evaluation" toast shown after opening a frame from the evaluation window. */
const BACK_TO_EVALUATION_TOAST = "eval-back-to-evaluation";

const NO_FILES: RunFileDeps = {
  exists: async () => false,
  loadPath: async () => {
    throw new Error("Run folders can only be read in the desktop app");
  },
  loadFile: async () => {
    throw new Error("Run folders can only be read in the desktop app");
  },
};
import { findTrainedModels } from "@/lib/modelDiscovery";
import { useAppStore } from "@/stores/appStore";

function fmt(v: number | null | undefined, digits = 4): string {
  return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—";
}

const KEYPOINT_COLUMNS = [
  "Path",
  "Timestamp",
  "Model Type",
  "Architecture",
  "OKS mAP",
  "Vis Precision",
  "Vis Recall",
] as const;

/**
 * Shown when a model reports instance detection (a centroid model): the share
 * of its predicted animals that are real, and of real animals it found. A
 * centroid model has no OKS or node visibility, so this is its precision/recall.
 */
const DETECTION_COLUMNS = ["Det Precision", "Det Recall"] as const;

const DISTANCE_COLUMNS = ["Dist 95%", "Dist 75%", "Dist Avg"] as const;

/** Extra columns shown when a box detector is in the table. */
const BBOX_COLUMNS = ["Box mAP", "Box AP50", "Box AP75", "Box IoU"] as const;

export interface ModelMetricsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Run directories to seed the table with (e.g. modelOutputDirs). */
  runDirs: string[];
  /** Injectable row builder (defaults to the real fs-backed loader; for tests). */
  buildRow?: (runDir: string) => Promise<ModelMetricsRow>;
  /** Injectable reader for run folders' .slp files (defaults to the desktop filesystem; for tests). */
  runFileDeps?: RunFileDeps;
}

export function ModelMetricsDialog({
  open,
  onOpenChange,
  runDirs,
  buildRow,
  runFileDeps,
}: ModelMetricsDialogProps) {
  const builder = useMemo(() => buildRow ?? buildModelMetricsRow, [buildRow]);
  const projectPath = useAppStore((s) => s.projectPath);
  const [dirs, setDirs] = useState<string[]>(runDirs);
  const [rows, setRows] = useState<ModelMetricsRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<ModelMetricsRow | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  // Run dirs ticked for the evaluation window.
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [evalOpen, setEvalOpen] = useState(false);
  // "Back to evaluation": reopen this window first, then the evaluation window
  // on the next tick. Opened together, the evaluation window sees focus move to
  // this one as a click outside it and closes again.
  const [reopenEval, setReopenEval] = useState(false);
  useEffect(() => {
    if (!open || !reopenEval) return;
    const t = setTimeout(() => {
      setEvalOpen(true);
      setReopenEval(false);
    }, 0);
    return () => clearTimeout(t);
  }, [open, reopenEval]);
  // Back in the evaluation window (by the panel's button, the toast or the
  // menu): the toast and the panel's way back are done.
  useEffect(() => {
    if (!evalOpen) return;
    toast.dismiss(BACK_TO_EVALUATION_TOAST);
    useEvalReturnStore.getState().setReturnToEvaluation(null);
  }, [evalOpen]);
  // Nothing to go back to once this window is gone.
  useEffect(() => () => useEvalReturnStore.getState().setReturnToEvaluation(null), []);

  // Reset the working dir set whenever the seed changes.
  useEffect(() => {
    setDirs(runDirs);
  }, [runDirs]);

  // Auto-detect trained models in the project's `models/` folder on open —
  // mirrors legacy SLEAP's MetricsTableDialog, which reuses the same
  // TrainingConfigsGetter scan as the training-config picker instead of
  // requiring every model to be added by hand. Merges into the existing dir
  // set (deduped by path); models without metrics yet still show up with —
  // dashes, same as a manually-added one.
  useEffect(() => {
    if (!open || !projectPath) return;
    let cancelled = false;
    (async () => {
      const { dirname } = await import("@tauri-apps/api/path");
      const projectDir = await dirname(projectPath);
      const models = await findTrainedModels(projectDir);
      if (cancelled || models.length === 0) return;
      setDirs((prev) => Array.from(new Set([...prev, ...models.map((m) => m.path)])));
    })();
    return () => {
      cancelled = true;
    };
  }, [open, projectPath]);

  // (Re)load rows whenever the dialog is open and the dir set changes.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    (async () => {
      const built = await Promise.all(dirs.map((d) => builder(d)));
      if (!cancelled) {
        setRows(built);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, dirs, builder]);

  const handleAddModels = async () => {
    try {
      const { open: tauriOpen } = await import("@/lib/nativeDialog");
      const picked = await tauriOpen({
        directory: true,
        multiple: true,
        title: "Add Trained Model(s)",
      });
      if (!picked) return;
      const list = Array.isArray(picked) ? picked : [picked];
      setDirs((prev) => Array.from(new Set([...prev, ...list])));
    } catch {
      /* cancelled, or not running under Tauri */
    }
  };

  // Box columns only when a box detector is listed.
  const showBbox = rows.some((r) => r.metrics?.mode === "bbox");
  // Detection columns only when a model reports detection (e.g. a centroid model).
  const showDetection = rows.some((r) => r.metrics?.detection);
  const columns: readonly string[] = [
    ...KEYPOINT_COLUMNS,
    ...(showDetection ? DETECTION_COLUMNS : []),
    ...DISTANCE_COLUMNS,
    ...(showBbox ? BBOX_COLUMNS : []),
  ];

  const openDetail = (row: ModelMetricsRow) => {
    setSelected(row);
    setDetailOpen(true);
  };

  const evaluable = rows.filter((r) => hasInstanceErrors(r.metrics));
  const tickedRows = evaluable.filter((r) => ticked.has(r.path));
  // Close both windows (they cover the video), open the frame, draw every
  // compared run's predictions over it, and offer a way straight back.
  const showInstance: ShowInstance = async (model, videoPath, frameIdx) => {
    setEvalOpen(false);
    onOpenChange(false);
    const app = useAppStore.getState();
    const deps = runFileDeps ?? (await defaultRunFileDeps().catch(() => NO_FILES));
    // The window's models, the one the instance came from first.
    const compared = evalModelsFrom(tickedRows);
    const models = [model, ...compared.filter((m) => m.key !== model.key)];
    const result = await showOnVideo(
      {
        runs: models.map((m) => ({
          runDir: m.key,
          split: m.metrics.split,
          modelName: m.name,
          centroid: m.metrics.mode === "centroid",
        })),
        metricsVideoPath: videoPath,
        frameIdx,
      },
      {
        labels: app.labels,
        nodeNames: app.skeleton?.nodes.map((n) => n.name) ?? model.nodes,
        goTo: (video, frame) => {
          app.setVideo(video);
          app.setFrameIdx(frame);
          app.setInstance(null);
        },
        overlayFrames: (source, video) =>
          useModelOverlayStore.getState().models.find((m) => m.source === source && m.video === video)?.frames ?? null,
        addOverlay: (labels, m) => useModelOverlayStore.getState().addModels(labels, [m]),
      },
      deps,
    );
    // An overlay added earlier may have been hidden since: show them again.
    const shown = useModelOverlayStore.getState();
    const video = useAppStore.getState().video;
    const sources = new Set(models.map((m) => runSplitFiles(m.key, m.metrics.split).pr));
    const added = shown.models.filter((m) => sources.has(m.source) && m.video === video);
    for (const m of added) if (!m.visible) shown.setVisible(m.id, true);
    if (added.length > 0 && useModelOverlayStore.getState().hideModels) shown.toggleHideModels();
    // The way back: the Compare Model Predictions panel's "Back to evaluation"
    // button, shown while this is set.
    const backToEvaluation = () => {
      setReopenEval(true);
      onOpenChange(true);
    };
    useEvalReturnStore.getState().setReturnToEvaluation(backToEvaluation);
    // The toast says what was drawn (or why not). With predictions drawn, the
    // panel holds the way back, so the toast closes on its own; with none (a
    // centroid model, a missing file, no matching video) the panel isn't shown,
    // so the toast stays until used. One id: opening another frame replaces it.
    (result.ok ? toast.info : toast.error)(result.message, {
      id: BACK_TO_EVALUATION_TOAST,
      ...(added.length === 0 ? { duration: Infinity } : {}),
      action: { label: "Back to evaluation", onClick: backToEvaluation },
    });
  };

  const toggleTick = (path: string, on: boolean) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-5xl sm:max-w-5xl">
          <DialogHeader>
            <DialogTitle>Metrics for Trained Models</DialogTitle>
            <DialogDescription>
              Evaluation metrics for trained models. Click a row for detailed metrics, or tick models and choose
              Evaluate to compare them and find their worst predictions.
            </DialogDescription>
          </DialogHeader>

          {/* Both-axis scroll so the wide table stays inside the
              dialog instead of spilling past its right edge. */}
          {/* [&_[data-slot=table-container]]:overflow-visible neutralizes
              Table's own overflow-x-auto wrapper, which otherwise counts as
              its own scroll container and steals the sticky thead's "nearest
              scrolling ancestor" — making sticky a no-op. */}
          <div className="max-h-[60vh] w-full overflow-auto rounded-md border border-border/40 [&_[data-slot=table-container]]:overflow-visible">
            <Table className="min-w-[860px] border-separate border-spacing-0">
              <TableHeader className="sticky top-0 z-10 bg-background">
                <TableRow>
                  <TableHead className="w-8 border-b">
                    <span className="sr-only">Evaluate</span>
                  </TableHead>
                  {columns.map((c) => (
                    <TableHead key={c} className="text-[11px] border-b">
                      {c}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody className="select-text">
                {rows.length === 0 && !loading && (
                  <TableRow>
                    <TableCell colSpan={columns.length + 1} className="text-center text-muted-foreground text-xs py-6">
                      No trained models. Use “Add Trained Model(s)…” to add a run directory.
                    </TableCell>
                  </TableRow>
                )}
                {rows.map((row) => {
                  const s = row.summary;
                  return (
                    <TableRow
                      key={row.path}
                      className="cursor-pointer text-[11px]"
                      onClick={() => openDetail(row)}
                    >
                      <TableCell onClick={(e) => e.stopPropagation()}>
                        {hasInstanceErrors(row.metrics) ? (
                          <Checkbox
                            checked={ticked.has(row.path)}
                            onCheckedChange={(v) => toggleTick(row.path, v === true)}
                            aria-label={`Evaluate ${runDirName(row.path)}`}
                          />
                        ) : null}
                      </TableCell>
                      <TableCell className="font-mono max-w-[220px] truncate" title={row.path}>
                        {row.error && (
                          <AlertCircle className="inline h-3 w-3 mr-1 text-yellow-500 align-[-2px]" />
                        )}
                        {runDirName(row.path)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{row.timestamp ?? "—"}</TableCell>
                      <TableCell className="whitespace-nowrap">{row.modelType ?? "—"}</TableCell>
                      <TableCell className="whitespace-nowrap">{row.architecture ?? "—"}</TableCell>
                      <TableCell className="font-mono tabular-nums">{fmt(s?.oksMAP)}</TableCell>
                      <TableCell className="font-mono tabular-nums">{fmt(s?.visPrecision)}</TableCell>
                      <TableCell className="font-mono tabular-nums">{fmt(s?.visRecall)}</TableCell>
                      {showDetection && (
                        <>
                          <TableCell className="font-mono tabular-nums">{fmt(s?.detPrecision)}</TableCell>
                          <TableCell className="font-mono tabular-nums">{fmt(s?.detRecall)}</TableCell>
                        </>
                      )}
                      <TableCell className="font-mono tabular-nums">{fmt(s?.distP95)}</TableCell>
                      <TableCell className="font-mono tabular-nums">{fmt(s?.distP75)}</TableCell>
                      <TableCell className="font-mono tabular-nums">{fmt(s?.distAvg)}</TableCell>
                      {showBbox && (
                        <>
                          <TableCell className="font-mono tabular-nums">{fmt(s?.bboxMAP)}</TableCell>
                          <TableCell className="font-mono tabular-nums">{fmt(s?.bboxAP50)}</TableCell>
                          <TableCell className="font-mono tabular-nums">{fmt(s?.bboxAP75)}</TableCell>
                          <TableCell className="font-mono tabular-nums">{fmt(s?.bboxMeanIoU)}</TableCell>
                        </>
                      )}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          <DialogFooter className="sm:justify-between" showCloseButton>
            <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={handleAddModels}>
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
              ) : (
                <FolderPlus className="h-3.5 w-3.5 mr-1" />
              )}
              Add Trained Model(s)…
            </Button>
            <Button
              size="sm"
              disabled={tickedRows.length === 0}
              onClick={() => setEvalOpen(true)}
              title={evaluable.length === 0 ? "No model here has per-instance keypoint metrics yet" : undefined}
            >
              <BarChart3 className="h-3.5 w-3.5 mr-1" />
              {tickedRows.length > 1 ? `Compare ${tickedRows.length} Models…` : "Evaluate…"}
            </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DetailedModelMetricsDialog open={detailOpen} onOpenChange={setDetailOpen} row={selected} />
      <ModelEvaluationDialog open={evalOpen} onOpenChange={setEvalOpen} rows={tickedRows} onShow={showInstance} runFileDeps={runFileDeps} />
    </>
  );
}
