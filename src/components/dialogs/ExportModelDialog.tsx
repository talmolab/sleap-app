/**
 * In-app model exporter — convert a trained model to ONNX / TensorRT for faster
 * inference. Driven by {@link useExportStore}; streams `sleap-nn export` progress
 * live. If the sleap-nn `[export]` extra isn't installed (onnxruntime missing),
 * the run fails with an import error and this dialog offers a one-click
 * on-demand install (+ retry). TensorRT is offered only on CUDA hosts.
 *
 * Rendered once near the app root (AppShell); `useExportStore.openExport(dirs)`
 * surfaces it for a given trained-model run directory (two dirs for a top-down
 * bundle: centroid + centered_instance).
 *
 * Box detectors (#659): a detector + centered-instance pair is exported as two
 * models (sleap-nn can't bundle them), a detector + any other model is refused
 * with the reason, and detectors get their own options (score threshold, max
 * boxes; DETR input size and query features). See lib/exportPlan.ts.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useExportStore, logIndicatesMissingExportSupport, planFor, defaultExportOutputDir, type ExportRequest } from "@/stores/exportStore";
import { readModelHead } from "@/lib/modelDiscovery";
import { isBboxHeadKey } from "@/lib/bboxModels";
import { NumberInput } from "@/components/NumberInput";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { detectGpu } from "@/platform/backend";
import { isTauri } from "@/platform/index";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { isQuantizedPrecision, type ExportFormat, type ExportPrecision, type QuantizedExportOptions } from "@/platform/exportArgs";
import { useAppStore } from "@/stores/appStore";
import { DEFAULT_MODEL_EXPORT, sanitizeModelExportDefaults, startingExportFormat } from "@/lib/computeDefaults";

export function ExportModelDialog() {
  const open = useExportStore((s) => s.open);
  const status = useExportStore((s) => s.status);
  const log = useExportStore((s) => s.log);
  const outputDir = useExportStore((s) => s.outputDir);
  const outputDirs = useExportStore((s) => s.outputDirs);
  const outputDirOverride = useExportStore((s) => s.outputDirOverride);
  const heads = useExportStore((s) => s.heads);
  const setHead = useExportStore((s) => s.setHead);
  const modelPaths = useExportStore((s) => s.modelPaths);
  const setModelPaths = useExportStore((s) => s.setModelPaths);
  const addModelPaths = useExportStore((s) => s.addModelPaths);
  const close = useExportStore((s) => s.close);
  const startExport = useExportStore((s) => s.startExport);

  const installStatus = useEnvironmentStore((s) => s.installStatus);
  const installLog = useEnvironmentStore((s) => s.installLog);
  const installExportExtra = useEnvironmentStore((s) => s.installExportExtra);

  const [format, setFormat] = useState<ExportFormat>(DEFAULT_MODEL_EXPORT.format);
  const [precision, setPrecision] = useState<ExportPrecision>(DEFAULT_MODEL_EXPORT.precision);
  const [gpuBackend, setGpuBackend] = useState<string | null>(null);
  // mxfp8 / nvfp4 (sleap-nn 0.4, experimental).
  const [calibration, setCalibration] = useState<string[]>([]);
  const [calibrationFrames, setCalibrationFrames] = useState<number>(16);
  const [actAmax, setActAmax] = useState<string | null>(null);
  const [quantTargets, setQuantTargets] = useState("");
  // Box detector options; empty = sleap-nn's default.
  const [peakThreshold, setPeakThreshold] = useState<number | null>(null);
  const [maxInstances, setMaxInstances] = useState<number | null>(null);
  const [inputHeight, setInputHeight] = useState<number | null>(null);
  const [inputWidth, setInputWidth] = useState<number | null>(null);
  const [queryFeatures, setQueryFeatures] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (isTauri) detectGpu().then(setGpuBackend).catch(() => setGpuBackend(null));
  }, []);

  // Each time it opens, start from Preferences ▸ Compute ▸ Model export.
  useEffect(() => {
    if (!open) return;
    const defaults = sanitizeModelExportDefaults(useAppStore.getState().modelExportDefaults);
    setFormat(startingExportFormat(defaults, gpuBackend));
    setPrecision(defaults.precision);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on open, not when the GPU check lands
  }, [open]);

  // Read each picked folder's head, so a box pair can be planned (and DETR options shown).
  useEffect(() => {
    if (!open) return;
    for (const p of modelPaths) {
      if (p in heads) continue;
      readModelHead(p)
        .then((h) => setHead(p, h?.headKey ?? null))
        .catch(() => setHead(p, null));
    }
  }, [open, modelPaths, heads, setHead]);

  const detectorHead = modelPaths.map((p) => heads[p]).find((h) => isBboxHeadKey(h)) ?? null;
  const isDetr = detectorHead === "bbox_detr";
  const detectorAlone = !!detectorHead && modelPaths.length === 1;
  const quantized = (format === "tensorrt" || format === "both") && isQuantizedPrecision(precision);
  // sleap-nn exports mxfp8 / nvfp4 one model directory at a time.
  const bundle = modelPaths.length > 1;
  const quant: QuantizedExportOptions | undefined = quantized
    ? {
        calibration,
        calibrationFrames,
        actAmax,
        quantTargets: quantTargets.split(/[\s,]+/).filter(Boolean),
      }
    : undefined;
  const quantBlocked = quantized && bundle;
  const request: ExportRequest = {
    format,
    precision,
    quant,
    detector: { peakThreshold, maxInstances, inputHeight, inputWidth, exportQueryFeatures: queryFeatures },
  };
  const headsPending = modelPaths.some((p) => !(p in heads));
  const plan = useMemo(
    () => (modelPaths.length > 0 && !headsPending
      ? planFor(modelPaths, heads, outputDirOverride ?? defaultExportOutputDir(modelPaths), request)
      : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `request` is rebuilt from the state listed here
    [modelPaths, heads, headsPending, outputDirOverride, format, precision, peakThreshold, maxInstances, inputHeight, inputWidth, queryFeatures, calibration, calibrationFrames, actAmax, quantTargets],
  );
  const planProblem = plan && "problem" in plan ? plan.problem : null;
  const planNote = plan && "note" in plan ? plan.note : null;

  // Auto-scroll the log to the bottom as lines stream in.
  useEffect(() => {
    logRef.current?.scrollTo(0, logRef.current.scrollHeight);
  }, [log, installLog]);

  const trtAvailable = gpuBackend === "cuda"; // TensorRT is NVIDIA/Linux/Windows only
  const installing = installStatus === "installing";
  const busy = status === "exporting" || installing;
  const missingSupport = status === "error" && logIndicatesMissingExportSupport(log);
  const shownLog = installing ? installLog : log;
  const pickFiles = async (title: string, extensions: string[], multiple: boolean): Promise<string[]> => {
    try {
      const { open: tauriOpen } = await import("@/lib/nativeDialog");
      const selected = await tauriOpen({ multiple, title, filters: [{ name: extensions.join(", "), extensions }] });
      return Array.isArray(selected) ? selected : selected ? [selected] : [];
    } catch {
      return [];
    }
  };

  const basename = (p: string) => p.split(/[/\\]+/).filter(Boolean).pop() ?? p;
  // Directory picker so the exporter is usable outside the post-training flow
  // (e.g. Predict > Export Model…): pick the trained run dir(s) — two for a
  // top-down bundle (centroid + centered_instance).
  const handleAddModelDir = async () => {
    try {
      const { open: tauriOpen } = await import("@/lib/nativeDialog");
      const selected = await tauriOpen({
        directory: true,
        multiple: true,
        title: "Select trained-model directory (two for a top-down bundle)",
      });
      // `multiple` yields string[]; guard the single/cancelled shapes too.
      const picked = Array.isArray(selected) ? selected : selected ? [selected] : [];
      if (picked.length > 0) addModelPaths(picked);
    } catch {
      /* cancelled */
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o && !busy) close();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Export model</DialogTitle>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            Convert the trained model to a portable runtime for faster inference.
            {modelPaths.length > 1 && !detectorHead
              ? " Top-down bundle (centroid + centered-instance) exported together."
              : ""}
          </p>
          {planNote && <p className="text-xs text-muted-foreground" data-testid="export-plan-note">{planNote}</p>}
          {planProblem && <p className="text-xs text-amber-500" data-testid="export-plan-problem">{planProblem}</p>}

          <div className="flex items-start gap-3">
            <span className="w-20 shrink-0 pt-1 text-sm">Model</span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              {modelPaths.length === 0 ? (
                <span className="text-xs text-muted-foreground">
                  No model selected — add the trained run directory (two for a top-down bundle).
                </span>
              ) : (
                modelPaths.map((p, i) => (
                  <div key={p} className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono text-xs" title={p}>{basename(p)}</span>
                    <button
                      type="button"
                      className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
                      onClick={() => setModelPaths(modelPaths.filter((_, j) => j !== i))}
                      disabled={busy}
                      aria-label={`Remove ${basename(p)}`}
                    >
                      ✕
                    </button>
                  </div>
                ))
              )}
              <Button variant="outline" size="sm" className="self-start" onClick={handleAddModelDir} disabled={busy}>
                Add directory…
              </Button>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <span className="w-20 text-sm">Format</span>
            <Select value={format} onValueChange={(v) => setFormat(v as ExportFormat)} disabled={busy}>
              <SelectTrigger className="h-8 w-40 text-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="onnx">ONNX</SelectItem>
                {/* Shown even off CUDA so the formats are discoverable; disabled items get
                    pointer-events-none, so the reason goes in the label, not a hover tooltip. */}
                <SelectItem value="tensorrt" disabled={!trtAvailable}>
                  {trtAvailable ? "TensorRT" : "TensorRT (requires NVIDIA GPU)"}
                </SelectItem>
                <SelectItem value="both" disabled={!trtAvailable}>
                  {trtAvailable ? "Both" : "Both (requires NVIDIA GPU)"}
                </SelectItem>
                <SelectItem value="safetensors">Weights only (safetensors)</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {(format === "tensorrt" || format === "both") && (
            <div className="flex items-center gap-3">
              <span className="w-20 text-sm">Precision</span>
              <Select value={precision} onValueChange={(v) => setPrecision(v as ExportPrecision)} disabled={busy}>
                <SelectTrigger className="h-8 w-60 text-sm"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="fp16">fp16</SelectItem>
                  <SelectItem value="bf16">bf16</SelectItem>
                  <SelectItem value="fp32">fp32</SelectItem>
                  <SelectItem value="tf32">tf32</SelectItem>
                  {/* Disabled items can't show a tooltip: the reason goes in the label. */}
                  <SelectItem value="mxfp8" disabled={bundle}>
                    {bundle ? "mxfp8 (one model at a time)" : "mxfp8 (Blackwell, experimental)"}
                  </SelectItem>
                  <SelectItem value="nvfp4" disabled={bundle}>
                    {bundle ? "nvfp4 (one model at a time)" : "nvfp4 (Blackwell, experimental)"}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}

          {quantized && (
            <div className="flex min-w-0 flex-col gap-2 rounded border border-amber-500/40 bg-amber-500/5 p-2 text-xs">
              <p className="text-amber-500">
                Needs TensorRT 11+, an NVIDIA Blackwell GPU (compute capability 10.0+) and onnx 1.18+ in the sleap-nn
                environment. Only a plain-ViT encoder&apos;s linear layers are quantized (validated on DINOv3 ViT-B DETR
                detectors); check the engine against fp16 on your own data.
              </p>
              {quantBlocked && (
                <p className="text-amber-500">Export one model directory at a time: remove the other one above.</p>
              )}
              {precision === "nvfp4" && (
                <>
                  <p className="text-muted-foreground">
                    NVFP4 needs each layer&apos;s activation range: from a model trained with quantization-aware training
                    (used automatically), from calibration frames, or from a ranges file. With none, the export stops.
                  </p>
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="w-28 shrink-0 pt-1">Calibration labels</span>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      {calibration.map((p, i) => (
                        <div key={p} className="flex min-w-0 items-center gap-2">
                          <span className="truncate font-mono" title={p}>{basename(p)}</span>
                          <button
                            type="button"
                            className="shrink-0 text-muted-foreground hover:text-foreground"
                            onClick={() => setCalibration(calibration.filter((_, j) => j !== i))}
                            disabled={busy}
                            aria-label={`Remove ${basename(p)}`}
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                      <Button
                        variant="outline"
                        size="sm"
                        className="self-start"
                        disabled={busy}
                        onClick={async () => {
                          const picked = await pickFiles("Held-out labels to calibrate NVFP4 ranges (box detectors)", ["slp"], true);
                          setCalibration([...new Set([...calibration, ...picked])]);
                        }}
                      >
                        Add .slp…
                      </Button>
                      <span className="text-muted-foreground">Held-out (validation) labels; box detectors only. Ranges are measured at this export&apos;s input size.</span>
                    </div>
                  </div>
                  {calibration.length > 0 && (
                    <div className="flex items-center gap-3">
                      <span className="w-28 shrink-0">Frames</span>
                      <NumberInput min={1} integer value={calibrationFrames} onCommit={(n) => setCalibrationFrames(n)} className="h-7 w-20 text-xs" />
                    </div>
                  )}
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="w-28 shrink-0">Ranges file</span>
                    {actAmax ? (
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono" title={actAmax}>{basename(actAmax)}</span>
                        <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setActAmax(null)} disabled={busy} aria-label="Remove ranges file">
                          ✕
                        </button>
                      </span>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={async () => {
                          const [picked] = await pickFiles("Activation ranges (nvfp4_act_amax.json)", ["json"], false);
                          if (picked) setActAmax(picked);
                        }}
                      >
                        Choose .json…
                      </Button>
                    )}
                  </div>
                </>
              )}
              <div className="flex min-w-0 items-center gap-3">
                <span className="w-28 shrink-0">Layers (optional)</span>
                <Input
                  aria-label="Module-name globs of the layers to quantize"
                  value={quantTargets}
                  onChange={(e) => setQuantTargets(e.target.value)}
                  disabled={busy}
                  placeholder="Default: the ViT encoder's linear layers"
                  className="h-7 min-w-0 flex-1 font-mono text-xs"
                />
              </div>
            </div>
          )}
          {detectorHead && format !== "safetensors" && (
            <div className="flex flex-col gap-2 rounded border border-border/50 p-2" data-testid="export-detector-options">
              <span className="text-xs font-medium">Box detector</span>
              <div className="flex items-center gap-3">
                <span className="w-32 text-xs text-muted-foreground">Score threshold</span>
                <NumberInput nullable min={0} max={1} step={0.05} value={peakThreshold} onCommit={setPeakThreshold}
                  placeholder="0.2" className="h-7 w-24 text-xs" disabled={busy} />
              </div>
              <div className="flex items-center gap-3">
                <span className="w-32 text-xs text-muted-foreground">Max boxes per frame</span>
                <NumberInput nullable integer min={1} step={1} value={maxInstances} onCommit={setMaxInstances}
                  placeholder="20" className="h-7 w-24 text-xs" disabled={busy} />
              </div>
              {isDetr && (
                <>
                  <div className="flex items-center gap-3">
                    <span className="w-32 text-xs text-muted-foreground">Input size (h × w)</span>
                    <NumberInput nullable integer min={16} step={16} value={inputHeight} onCommit={setInputHeight}
                      placeholder="Trained" className="h-7 w-20 text-xs" disabled={busy} aria-label="Input height" />
                    <NumberInput nullable integer min={16} step={16} value={inputWidth} onCommit={setInputWidth}
                      placeholder="Trained" className="h-7 w-20 text-xs" disabled={busy} aria-label="Input width" />
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Multiples of the backbone's token stride (16; patch × windows for windowed DINOv2). Empty keeps the training size.
                  </p>
                  {detectorAlone && (
                    <label className="flex items-center gap-2 text-xs">
                      <input type="checkbox" checked={queryFeatures} onChange={(e) => setQueryFeatures(e.target.checked)} disabled={busy} />
                      Also export query features (one vector per detection)
                    </label>
                  )}
                </>
              )}
            </div>
          )}

          {shownLog.length > 0 && (
            <pre
              ref={logRef}
              className="max-h-48 min-w-0 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-[11px]"
            >
              {shownLog.join("\n")}
            </pre>
          )}

          {status === "done" && (
            <p className="text-sm text-green-500 select-text">
              Exported to {outputDirs.length > 1 ? outputDirs.join(" and ") : outputDir}
            </p>
          )}

          {missingSupport && (
            <div className="flex flex-wrap items-center gap-2 text-sm text-amber-500">
              <span>ONNX/TensorRT support isn't installed in the sleap-nn environment.</span>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={async () => {
                  await installExportExtra(format !== "onnx" && trtAvailable);
                  await startExport(request);
                }}
              >
                Install support &amp; retry
              </Button>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close} disabled={busy}>
              {status === "done" ? "Close" : "Cancel"}
            </Button>
            <Button onClick={() => startExport(request)} disabled={busy || modelPaths.length === 0 || headsPending || !!planProblem || quantBlocked}>
              {status === "exporting" ? "Exporting…" : installing ? "Installing…" : "Export"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
