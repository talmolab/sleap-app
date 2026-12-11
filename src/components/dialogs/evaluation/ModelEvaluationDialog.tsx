/**
 * Predict ▸ Evaluation Metrics ▸ Evaluate: compare trained models and find
 * their worst predictions, from the metrics sleap-nn writes after training
 * (`metrics.{split}.{idx}.json`).
 *
 * Overview: headline metrics side by side and comparison charts. Per video:
 * each video's error, PCK and OKS. Instances: matched instances ranked by a
 * metric, with filters, a per-frame timeline and a node × frame heatmap.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ScrollArea } from "@/components/ui/scroll-area";
import { AlertTriangle } from "lucide-react";
import { evalModelsFrom, frameOverlaps, pckThresholds, SAME_FRAMES_OVERLAP } from "@/lib/metrics/evaluation";
import type { ModelMetricsRow } from "@/lib/metrics/types";
import { EvalOverview } from "./EvalOverview";
import { EvalPerVideo } from "./EvalPerVideo";
import { DEFAULT_INSTANCES_VIEW, EvalInstances, type InstancesView, type ShowInstance } from "./EvalInstances";
import { EvalCoverage } from "./EvalCoverage";
import { EvalConfidence } from "./EvalConfidence";
import type { RunFileDeps } from "@/lib/metrics/evalOnVideo";
import type { RunFilesResult } from "@/lib/metrics/runFiles";

export interface ModelEvaluationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rows: ModelMetricsRow[];
  /** Open an instance's frame on the video (rows, timeline points, heatmap cells, coverage frames). */
  onShow?: ShowInstance;
  /** File access for the run folders' .slp files (defaults to the desktop filesystem). */
  runFileDeps?: RunFileDeps;
}

export function ModelEvaluationDialog({ open, onOpenChange, rows, onShow, runFileDeps }: ModelEvaluationDialogProps) {
  const models = useMemo(() => evalModelsFrom(rows), [rows]);
  const skipped = rows.length - models.length;
  const thresholds = useMemo(() => pckThresholds(models[0]?.metrics), [models]);
  const defaultThreshold = thresholds.includes(5) ? 5 : thresholds[Math.floor(thresholds.length / 2)];
  const [pckThreshold, setPckThreshold] = useState(defaultThreshold);
  useEffect(() => setPckThreshold(defaultThreshold), [defaultThreshold]);
  // Kept here, outside the dialog's content, so closing it to look at a frame
  // and coming back finds the same tab, ranking and filters.
  const [tab, setTab] = useState("overview");
  const [instancesView, setInstancesView] = useState<InstancesView>(DEFAULT_INSTANCES_VIEW);
  const modelKeys = models.map((m) => m.key).join("\u0000");
  useEffect(() => {
    setTab("overview");
    setInstancesView(DEFAULT_INSTANCES_VIEW);
  }, [modelKeys]);
  // The run folders' .slp files (Coverage and Confidence), kept here too so
  // switching tabs or coming back from a frame doesn't read them again. Tagged
  // with the models they belong to: a different set of models starts empty.
  const [runFiles, setRunFiles] = useState<{ keys: string; results: Record<string, RunFilesResult> }>({
    keys: modelKeys,
    results: {},
  });
  const runFileResults = runFiles.keys === modelKeys ? runFiles.results : {};
  const onRunFilesResult = useCallback(
    (runDir: string, result: RunFilesResult) =>
      setRunFiles((prev) => ({
        keys: modelKeys,
        results: { ...(prev.keys === modelKeys ? prev.results : {}), [runDir]: result },
      })),
    [modelKeys],
  );
  const splits = Array.from(new Set(models.map((m) => m.metrics.split)));
  // Models evaluated on (mostly) different frames: their numbers partly differ
  // because of the frames, not the models.
  const differentFrames = useMemo(
    () => frameOverlaps(models).filter((o) => o.overlap < SAME_FRAMES_OVERLAP),
    [models],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-6xl sm:max-w-6xl">
        <DialogHeader>
          <DialogTitle>{models.length > 1 ? `Compare ${models.length} Models` : "Evaluate Model"}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {models.map((m) => (
              <span key={m.key} className="inline-flex items-center gap-1.5" title={m.key}>
                <span className="h-2 w-2 rounded-full" style={{ background: m.color }} />
                {m.name}
              </span>
            ))}
            {splits.length > 0 && <span className="text-muted-foreground">· {splits.join(" / ")} split</span>}
            {skipped > 0 && (
              <span className="text-muted-foreground">
                · {skipped} model{skipped > 1 ? "s" : ""} without per-instance keypoint metrics left out
              </span>
            )}
          </DialogDescription>
        </DialogHeader>

        {differentFrames.length > 0 && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px]"
          >
            <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="space-y-0.5">
              <p className="font-medium">These models were evaluated on different frames.</p>
              <ul className="text-muted-foreground">
                {differentFrames.map((o) => (
                  <li key={o.model.key}>
                    {o.model.name} shares {o.shared} of its {o.frames} frames with {models[0].name} (
                    {Math.round(o.overlap * 100)}% overlap).
                  </li>
                ))}
              </ul>
              <p className="text-muted-foreground">
                Their differences may come partly from the frames, not only from the models. To compare on the same
                frames, train them with the same Random Seed on the same labels.
              </p>
            </div>
          </div>
        )}

        {models.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4">
            None of these models have per-instance keypoint metrics. They appear once sleap-nn has evaluated a pose
            model after training.
          </p>
        ) : (
          <Tabs value={tab} onValueChange={setTab} className="gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <TabsList>
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="videos">Per video</TabsTrigger>
                <TabsTrigger value="instances">Instances</TabsTrigger>
                <TabsTrigger value="coverage">Coverage</TabsTrigger>
                <TabsTrigger value="confidence">Confidence</TabsTrigger>
              </TabsList>
              <label className="flex items-center gap-1.5 text-[11px]">
                <span className="text-muted-foreground">PCK threshold</span>
                <Select value={String(pckThreshold)} onValueChange={(v) => setPckThreshold(Number(v))}>
                  <SelectTrigger size="sm" className="h-7 w-20 text-[11px]" aria-label="PCK threshold">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {thresholds.map((t) => (
                      <SelectItem key={t} value={String(t)} className="text-[11px]">
                        {t} px
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            </div>
            <ScrollArea className="max-h-[70vh] pr-3">
              <TabsContent value="overview">
                <EvalOverview models={models} pckThreshold={pckThreshold} />
              </TabsContent>
              <TabsContent value="videos">
                <EvalPerVideo models={models} pckThreshold={pckThreshold} />
              </TabsContent>
              <TabsContent value="instances">
                <EvalInstances
                  models={models}
                  pckThreshold={pckThreshold}
                  view={instancesView}
                  onViewChange={setInstancesView}
                  onShow={onShow}
                />
              </TabsContent>
              <TabsContent value="coverage">
                <EvalCoverage
                  models={models}
                  onShow={onShow}
                  deps={runFileDeps}
                  results={runFileResults}
                  onResult={onRunFilesResult}
                />
              </TabsContent>
              <TabsContent value="confidence">
                <EvalConfidence
                  models={models}
                  pckThreshold={pckThreshold}
                  deps={runFileDeps}
                  results={runFileResults}
                  onResult={onRunFilesResult}
                />
              </TabsContent>
            </ScrollArea>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}
