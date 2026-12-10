/**
 * Drives the in-app model exporter (Export to ONNX / TensorRT). A single export
 * runs at a time; the ExportModelDialog subscribes to this store for its open
 * state, the streaming log, and status. Mirrors the streaming-store shape used
 * by environmentStore's install flow (accumulate log lines from ProcessEvents,
 * flip status on `finished`).
 */

import { create } from "zustand";
import { runExport } from "@/platform/backend";
import type { ExportFormat, ExportPrecision, QuantizedExportOptions } from "@/platform/exportArgs";
import { planModelExports, type DetectorExportOptions, type ExportPlan } from "@/lib/exportPlan";

type ExportJobs = Extract<ExportPlan, { jobs: unknown }>["jobs"];

/** What one Export press asks for, beyond the model folders. */
export interface ExportRequest {
  format: ExportFormat;
  precision: ExportPrecision;
  /** `mxfp8` / `nvfp4` options (calibration files, ranges file, layer globs). */
  quant?: QuantizedExportOptions;
  /** Box detector / DETR options (ignored for other models). */
  detector?: DetectorExportOptions;
}

export type ExportStatus = "idle" | "exporting" | "done" | "error";

interface ExportState {
  open: boolean;
  /** Run directories to export: one, or two for a top-down bundle (centroid + centered_instance). */
  modelPaths: string[];
  status: ExportStatus;
  log: string[];
  /** Where the exported model was/will be written (<first model dir>/exported). */
  outputDir: string | null;
  /** Each export job's folder (two for a box detector + pose pair). */
  outputDirs: string[];
  /** Each picked folder's head (`training_config.yaml`), `null` when unreadable; absent while it's being read. */
  heads: Record<string, string | null>;
  setHead: (path: string, headKey: string | null) => void;
  /** Set by `openExport(…, { outputDir })`; used instead of the default when exporting. */
  outputDirOverride: string | null;
  /** `outputDir` overrides `<first model dir's parent>/exported` (e.g. a pipeline whose first model is reused from another project). */
  openExport: (modelPaths: string[], opts?: { outputDir?: string }) => void;
  /** Replace the run directories to export (used by the in-dialog model picker). */
  setModelPaths: (paths: string[]) => void;
  /**
   * Append run directories from the in-dialog picker, deduping against the
   * existing selection and within the incoming batch. Lets a top-down bundle
   * (centroid + centered_instance) be picked in a single multi-select dialog.
   */
  addModelPaths: (paths: string[]) => void;
  close: () => void;
  startExport: (request: ExportRequest) => Promise<void>;
}

/** The export plan for the current picks (see lib/exportPlan.ts). */
export function planFor(
  modelPaths: readonly string[],
  heads: Record<string, string | null>,
  outputDir: string,
  request: ExportRequest,
): ExportPlan {
  return planModelExports(
    modelPaths.map((path) => ({ path, headKey: heads[path] ?? null })),
    outputDir,
    { format: request.format, precision: request.precision, quant: request.quant, detector: request.detector },
  );
}

/**
 * Default export output dir: `<run dirs' parent>/exported` (e.g. `models/exported`).
 * A top-down export bundles BOTH heads (centroid + centered_instance) into a single
 * `model.onnx`, so nesting it under the first (centroid) run dir read as "centroid
 * only". Placing it in the parent keeps it neutral. Falls back to `<dir>/exported`
 * when the first path has no parent segment.
 */
export function defaultExportOutputDir(modelPaths: string[]): string {
  const first = (modelPaths[0] ?? "").replace(/[/\\]+$/, "");
  const parent = first.replace(/[/\\][^/\\]+$/, "");
  return `${parent && parent !== first ? parent : first}/exported`;
}

/** True if the export log shows onnx/onnxruntime is missing (the [export] extra isn't installed). */
export function logIndicatesMissingExportSupport(log: string[]): boolean {
  return log.some((line) =>
    /ModuleNotFoundError|No module named ['"]?(onnx|onnxruntime|tensorrt)/i.test(line),
  );
}

export const useExportStore = create<ExportState>((set, get) => ({
  open: false,
  modelPaths: [],
  status: "idle",
  log: [],
  outputDir: null,
  outputDirs: [],
  heads: {},
  outputDirOverride: null,

  setHead: (path, headKey) => set((s) => ({ heads: { ...s.heads, [path]: headKey } })),

  openExport: (modelPaths, opts) =>
    set({ open: true, modelPaths, status: "idle", log: [], outputDir: null, outputDirs: [], outputDirOverride: opts?.outputDir ?? null }),

  setModelPaths: (paths) => set({ modelPaths: paths }),

  addModelPaths: (paths) =>
    set((s) => {
      const merged = [...s.modelPaths];
      for (const p of paths) {
        if (!merged.includes(p)) merged.push(p);
      }
      return { modelPaths: merged };
    }),

  close: () => set({ open: false }),

  startExport: async (request) => {
    const { modelPaths, heads } = get();
    if (modelPaths.length === 0) return;
    const outputDir = get().outputDirOverride ?? defaultExportOutputDir(modelPaths);
    const plan = planFor(modelPaths, heads, outputDir, request);
    if ("problem" in plan) {
      set({ status: "error", log: [plan.problem], outputDir: null, outputDirs: [] });
      return;
    }
    set({ status: "exporting", log: [], outputDir, outputDirs: plan.jobs.map((j) => j.outputDir) });

    // nvfp4 calibration files: when one is the open project, sleap-nn < 0.4.0a5
    // can't read it if it's an SLP 3.0 file, so it reads the job's 2.x copy.
    const needsLabels = plan.jobs.some((j) => (j.quant?.calibration ?? []).length > 0);
    const { createJobLabelsCopy, jobLabelsPath } = needsLabels
      ? await import("@/lib/jobLabelsFile")
      : { createJobLabelsCopy: null, jobLabelsPath: null };
    const labelsCopy = createJobLabelsCopy?.("inference", (line) => set((s) => ({ log: [...s.log, line] })));
    try {
      if (labelsCopy && jobLabelsPath) {
        for (const job of plan.jobs) {
          if (!job.quant?.calibration?.length) continue;
          const calibration = await Promise.all(job.quant.calibration.map((p) => jobLabelsPath(p, labelsCopy)));
          job.quant = { ...job.quant, calibration };
        }
      }
      await runJobs(plan.jobs);
    } catch (e) {
      set((s) => ({ status: "error", log: [...s.log, e instanceof Error ? e.message : String(e)] }));
    } finally {
      await labelsCopy?.release();
    }
  },
}));

/** Run export jobs one at a time (see startExport). */
async function runJobs(jobs: ExportJobs): Promise<void> {
  const set = useExportStore.setState;
  // One job at a time; a box pair's pose export only runs once the detector's worked.
  for (const job of jobs) {
    if (jobs.length > 1) set((s) => ({ log: [...s.log, `— Exporting ${job.modelPaths.join(", ")} → ${job.outputDir}`] }));
    let finished: boolean | null = null;
    const result = await runExport(job, (event) => {
      if (event.event === "stdout" || event.event === "stderr") {
        set((s) => ({ log: [...s.log, event.data.line] }));
      } else if (event.event === "finished") {
        finished = event.data.success;
      }
    });
    // Guard against a missing `finished` event (or the non-Tauri no-op path).
    if (!(finished ?? result.success)) {
      set({ status: "error" });
      return;
    }
  }
  set({ status: "done" });
}
