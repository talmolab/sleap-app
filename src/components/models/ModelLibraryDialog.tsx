/**
 * Models ▸ Library: every model folder next to the project (trained runs,
 * exports, SLEAP 1.x models), and what to do with one: run it, see its
 * metrics, export it, find it on disk. One of the Models window's tabs
 * (ModelsWindowTabs): Train and Run are the Full Configuration windows.
 */
import { useEffect, useMemo, useState } from "react";
import { FolderOpen, Loader2, RefreshCw, Search } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useAppStore } from "@/stores/appStore";
import { useExportStore } from "@/stores/exportStore";
import { isTauri } from "@/platform";
import { toast } from "@/lib/notify";
import { readModelDir, scanModels, type DiscoveredModel } from "@/lib/modelDiscovery";
import { buildModelMetricsRow, parseTimestampFromRunName } from "@/lib/metrics/loadModelMetrics";
import type { ModelMetricsRow } from "@/lib/metrics/types";
import { modelHeadLabel, modelKindLabel, modelMatches, modelTargetLabel, modelUsedAs, pipelineSetFor } from "@/lib/models/library";
import { DetailedModelMetricsDialog } from "@/components/dialogs/DetailedModelMetricsDialog";
import { ModelsWindowTabs } from "@/components/models/ModelsWindowTabs";

function baseName(p: string): string {
  return p.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? p;
}

function trainedWhen(m: DiscoveredModel): string {
  const fromName = parseTimestampFromRunName(m.runName ?? baseName(m.path));
  if (fromName) return fromName;
  return m.mtimeMs > 0 ? new Date(m.mtimeMs).toLocaleDateString() : "—";
}

function fmt(n: number | null | undefined, digits = 2): string | null {
  return n == null || !Number.isFinite(n) ? null : n.toFixed(digits);
}

export function ModelLibraryDialog() {
  const open = useAppStore((s) => s.modelLibraryOpen);
  const projectPath = useAppStore((s) => s.projectPath);
  // Names a model's skeleton when its config doesn't (matched by node names).
  const projectSkeletons = useAppStore((s) => s.labels?.skeletons) ?? [];
  const close = () => useAppStore.getState().set("modelLibraryOpen", false);

  const [models, setModels] = useState<DiscoveredModel[] | null>(null);
  const [added, setAdded] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [scanSeq, setScanSeq] = useState(0);
  const [metricsRow, setMetricsRow] = useState<ModelMetricsRow | null>(null);
  const [metricsOpen, setMetricsOpen] = useState(false);

  // Scan the project's folder, its models/ and models/exported/, plus folders added by hand.
  useEffect(() => {
    if (!open || !isTauri || !projectPath) return;
    let live = true;
    setModels(null);
    (async () => {
      const { dirname, join } = await import("@tauri-apps/api/path");
      const dir = await dirname(projectPath);
      const modelsDir = await join(dir, "models");
      const found = await scanModels([modelsDir, await join(modelsDir, "exported"), dir]).catch(() => []);
      const extra = (await Promise.all(added.map((p) => readModelDir(p).catch(() => null)))).filter(
        (m): m is DiscoveredModel => !!m && !found.some((f) => f.path === m.path),
      );
      if (live) setModels([...found, ...extra]);
    })();
    return () => {
      live = false;
    };
  }, [open, projectPath, added, scanSeq]);

  const shown = useMemo(() => (models ?? []).filter((m) => modelMatches(m, query)), [models, query]);
  const current = shown.find((m) => m.path === selected) ?? shown[0] ?? null;

  // The selected model's metrics (trained runs write metrics.*.json).
  const currentPath = current?.path ?? null;
  const currentKind = current?.kind;
  useEffect(() => {
    setMetricsRow(null);
    if (!currentPath || currentKind !== "trained") return;
    let live = true;
    buildModelMetricsRow(currentPath).then((row) => {
      if (live) setMetricsRow(row);
    });
    return () => {
      live = false;
    };
  }, [currentPath, currentKind]);

  const runSet = current && models ? pipelineSetFor(current, models) : null;

  const addFolder = async () => {
    try {
      const { open: pick } = await import("@/lib/nativeDialog");
      const path = await pick({ directory: true, title: "Add a model folder" });
      if (!path || typeof path !== "string") return;
      if (!(await readModelDir(path).catch(() => null))) {
        toast.error("Not a model folder", { description: "It has no training_config.yaml, export or SLEAP model." });
        return;
      }
      setAdded((prev) => (prev.includes(path) ? prev : [...prev, path]));
      setSelected(path);
    } catch {
      // Cancelled.
    }
  };

  const runInference = () => {
    if (!runSet) return;
    const app = useAppStore.getState();
    app.set("inferenceModelsRequest", runSet);
    app.openPanel("inference");
    close();
  };

  const reveal = async (path: string) => {
    try {
      const [{ invoke }, { sleapCmd }] = await Promise.all([import("@tauri-apps/api/core"), import("@/lib/sleapPlugin")]);
      await invoke(sleapCmd("reveal_in_file_manager"), { path });
    } catch (e) {
      toast.error("Couldn't show the folder", { description: String(e) });
    }
  };

  const summary = metricsRow?.summary ?? null;
  const stats = [
    ["OKS mAP", fmt(summary?.oksMAP)],
    ["mOKS", fmt(summary?.mOKS)],
    ["Dist. p90 (px)", fmt(summary?.distP90, 1)],
  ].filter((s): s is [string, string] => s[1] != null);

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && close()}>
        <DialogContent
          showCloseButton={false}
          className="w-[92vw] h-[90vh] min-w-[640px] min-h-[480px] max-w-[96vw] sm:max-w-[96vw] p-0 flex flex-col gap-0 overflow-hidden"
          data-testid="model-library"
        >
          <div className="flex items-center gap-4 px-6 py-2.5 border-b shrink-0">
            <DialogTitle className="text-base font-semibold shrink-0">Models</DialogTitle>
            <ModelsWindowTabs active="library" onLeave={close} />
            <DialogDescription className="sr-only">Every model folder next to this project, and what to do with one.</DialogDescription>
            <span className="flex-1" />
            <button type="button" className="text-sm text-muted-foreground hover:text-foreground" onClick={close}>Close</button>
          </div>

          {!isTauri ? (
            <p className="p-6 text-sm text-muted-foreground">The Library lists model folders on this computer, so it needs the desktop app.</p>
          ) : !projectPath ? (
            <p className="p-6 text-sm text-muted-foreground">Open a project to see the models next to it.</p>
          ) : (
            <>
              <div className="flex items-center gap-2 px-6 py-2 border-b shrink-0">
                <div className="relative flex-1">
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search models…"
                    aria-label="Search models"
                    className="h-9 w-full rounded-md border bg-transparent pl-9 pr-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  />
                </div>
                <button type="button" onClick={() => setScanSeq((n) => n + 1)} className="h-9 px-3 rounded-md border text-sm hover:bg-muted flex items-center gap-1.5">
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh
                </button>
                <button type="button" onClick={addFolder} className="h-9 px-3 rounded-md border text-sm hover:bg-muted flex items-center gap-1.5">
                  <FolderOpen className="h-3.5 w-3.5" /> Add Model Folder…
                </button>
              </div>

              <div className="flex flex-1 min-h-0">
                <div className="flex-1 min-w-0 overflow-auto px-4 py-1">
                  {models === null ? (
                    <p className="p-4 text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Looking for models…</p>
                  ) : shown.length === 0 ? (
                    <p className="p-4 text-sm text-muted-foreground">
                      {models.length === 0 ? "No model folders next to this project. Train one, or add a folder." : "No model matches the search."}
                    </p>
                  ) : (
                    <table className="w-full text-sm border-separate border-spacing-0" data-testid="model-library-table">
                      <thead>
                        <tr className="text-left text-xs text-muted-foreground">
                          <th scope="col" className="font-medium py-2 px-2 border-b" style={{ width: "24%" }}>Run</th>
                          <th scope="col" className="font-medium py-2 px-2 border-b" style={{ width: "14%" }}>Target</th>
                          <th scope="col" className="font-medium py-2 px-2 border-b" style={{ width: "20%" }}>Model type</th>
                          <th scope="col" className="font-medium py-2 px-2 border-b" style={{ width: "12%" }}>Trained</th>
                          <th scope="col" className="font-medium py-2 px-2 border-b" style={{ width: "14%" }}>Weights</th>
                          <th scope="col" className="font-medium py-2 px-2 border-b" style={{ width: "16%" }}>Runs as is</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.map((m) => {
                          const sel = m.path === current?.path;
                          const cell = `py-1.5 px-2 border-b border-border/50 ${sel ? "bg-accent" : ""}`;
                          return (
                            <tr key={m.path} className="cursor-pointer hover:bg-muted/50" onClick={() => setSelected(m.path)} aria-selected={sel}>
                              <td className={`${cell} font-mono text-xs truncate max-w-0`} title={m.path}>{baseName(m.path)}</td>
                              <td className={`${cell} truncate max-w-0`} title={modelTargetLabel(m, projectSkeletons)} data-testid="model-library-target">
                                {modelTargetLabel(m, projectSkeletons)}
                              </td>
                              <td className={cell}>{modelHeadLabel(m)}</td>
                              <td className={`${cell} text-muted-foreground`}>{trainedWhen(m)}</td>
                              <td className={cell}>
                                {modelKindLabel(m)}
                                {m.exports && m.exports.length > 0 ? <span className="text-muted-foreground"> + export</span> : null}
                              </td>
                              <td className={cell}>
                                {m.runnable === false ? <span className="text-yellow-500">No best.ckpt yet</span> : <span className="text-green-500">Yes</span>}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>

                <div className="w-[340px] shrink-0 border-l px-6 py-4 flex flex-col gap-3 overflow-auto" data-testid="model-library-details">
                  {current ? (
                    <>
                      <div className="space-y-0.5">
                        <p className="font-mono text-sm break-all">{baseName(current.path)}</p>
                        {current.runName && current.runName !== baseName(current.path) && (
                          <p className="text-xs text-muted-foreground break-all">Run name: {current.runName}</p>
                        )}
                        <p className="text-sm text-muted-foreground">{modelHeadLabel(current)} · {modelKindLabel(current)}</p>
                      </div>
                      <dl className="text-sm space-y-1">
                        <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Target</dt><dd className="text-right">{modelTargetLabel(current, projectSkeletons)}</dd></div>
                        <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Used as</dt><dd className="text-right">{modelUsedAs(current).slice(0, 3).join("; ") || "—"}</dd></div>
                        <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Checkpoint</dt><dd className="font-mono text-xs">{current.checkpointFile ?? (current.kind === "trained" ? "model.safetensors" : "—")}</dd></div>
                        {stats.map(([k, v]) => (
                          <div key={k} className="flex justify-between gap-3"><dt className="text-muted-foreground">{k}</dt><dd>{v}</dd></div>
                        ))}
                        {current.exports && current.exports.length > 0 && (
                          <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Exports</dt><dd className="text-right">{current.exports.map(baseName).join(", ")}</dd></div>
                        )}
                      </dl>
                      {current.runnable === false && (
                        <p className="text-xs text-yellow-500">sleap-nn runs a model folder from its best.ckpt, which this run doesn&apos;t have yet. It can still be resumed.</p>
                      )}
                      <div className="grid grid-cols-2 gap-2 pt-1">
                        <button
                          type="button"
                          onClick={runInference}
                          disabled={!runSet}
                          title={runSet ? undefined : current.runnable === false ? "It has no best.ckpt yet." : "No trained model fills its pipeline's other stage."}
                          className="col-span-2 h-8 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 disabled:opacity-50"
                        >
                          Run Inference
                        </button>
                        <button
                          type="button"
                          onClick={() => setMetricsOpen(true)}
                          disabled={!metricsRow?.metrics}
                          className="h-8 rounded-md border text-sm hover:bg-muted disabled:opacity-50"
                        >
                          Metrics…
                        </button>
                        <button
                          type="button"
                          onClick={() => useExportStore.getState().openExport([current.path])}
                          disabled={current.kind !== "trained" || current.runnable === false}
                          className="h-8 rounded-md border text-sm hover:bg-muted disabled:opacity-50"
                        >
                          Export…
                        </button>
                        <button type="button" onClick={() => reveal(current.path)} className="h-8 rounded-md border text-sm hover:bg-muted">
                          Show in Folder
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(current.path);
                            toast.success("Path copied");
                          }}
                          className="h-8 rounded-md border text-sm hover:bg-muted"
                        >
                          Copy Path
                        </button>
                      </div>
                      {runSet && runSet.paths.length > 1 && (
                        <p className="text-xs text-muted-foreground">
                          Run Inference also takes {runSet.paths.filter((p) => p !== current.path).map(baseName).join(", ")} for the other stage.
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="text-sm text-muted-foreground">Select a model to see what you can do with it.</p>
                  )}
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
      <DetailedModelMetricsDialog open={metricsOpen} onOpenChange={setMetricsOpen} row={metricsRow} />
    </>
  );
}
