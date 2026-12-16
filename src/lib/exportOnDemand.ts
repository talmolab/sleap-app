/**
 * Run a checkpoint with ONNX or TensorRT by exporting it first ("Run with",
 * Inference panel). The export lands in a folder named after the models,
 * format and precision under their `models/exported/`, so the next run with
 * the same models and engine reuses it instead of exporting again. It is
 * exported again when a model's checkpoint is newer than its export.
 *
 * Pure: planning goes through `planModelExports` (lib/exportPlan.ts), the
 * planner the Export Model dialog and post-training export use.
 */
import { planModelExports, type ExportModel, type ExportPlan } from "@/lib/exportPlan";
import type { ExportPrecision } from "@/platform/exportArgs";

export type ExportEngine = "onnx" | "tensorrt";

function parentDir(p: string): string {
  const trimmed = p.replace(/[/\\]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i > 0 ? trimmed.slice(0, i) : trimmed;
}

function baseName(p: string): string {
  return p.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? p;
}

function sepOf(p: string): string {
  return p.includes("\\") && !p.includes("/") ? "\\" : "/";
}

/**
 * Where the export of `modelPaths` for `engine` goes: `exported/` next to
 * the first model, one folder per set of models, engine and (TensorRT)
 * precision. ONNX ignores the precision.
 */
export function onDemandExportDir(modelPaths: readonly string[], engine: ExportEngine, precision: ExportPrecision): string {
  const first = modelPaths[0];
  const sep = sepOf(first);
  const runs = modelPaths.map(baseName).join("+");
  const tag = engine === "onnx" ? "onnx" : `tensorrt.${precision}`;
  return `${parentDir(first)}${sep}exported${sep}${runs}.${tag}`;
}

/** The `sleap-nn export` call(s) that make `models` runnable with `engine`. */
export function planOnDemandExport(
  models: readonly ExportModel[],
  engine: ExportEngine,
  precision: ExportPrecision,
): ExportPlan {
  if (models.length === 0) return { problem: "Add a model to run." };
  return planModelExports(
    models,
    onDemandExportDir(
      models.map((m) => m.path),
      engine,
      precision,
    ),
    { format: engine, precision },
  );
}

/**
 * Whether a run must export first: it asks for ONNX or TensorRT, and at least
 * one of its models is a checkpoint rather than an export folder. `exported`
 * holds each model's export flag (`readModelHead`), `null` when unknown.
 */
export function needsOnDemandExport(runtime: string, exported: readonly (boolean | null)[]): boolean {
  if (runtime !== "onnx" && runtime !== "tensorrt") return false;
  return exported.some((e) => e !== true);
}

/**
 * Whether an existing export can be reused: every output folder has its
 * metadata, and none is older than the newest checkpoint it came from.
 */
export function exportIsFresh(
  outputs: readonly { hasMetadata: boolean; mtimeMs: number }[],
  newestCheckpointMs: number,
): boolean {
  return outputs.length > 0 && outputs.every((o) => o.hasMetadata && o.mtimeMs >= newestCheckpointMs);
}
