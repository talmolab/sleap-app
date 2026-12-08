/**
 * The defaults new training, inference and export runs start from, set on
 * Preferences ▸ Compute and saved with the other preferences (appStore).
 * A run already set up keeps its own values: these only seed what a panel,
 * config or dialog starts with.
 *
 * Pure (types, defaults, sanitizers) so the app store can sanitize what it
 * loads without importing the training store.
 */
import type { ConfigHyperparams, DataPipeline } from "@/stores/trainingStore";
import type { ExportFormat, ExportPrecision } from "@/platform/exportArgs";

// ── Where jobs run ──

/** Where a new Training or Inference panel starts: this computer, or the last worker used. */
export type RunJobsOn = "local" | "worker";

export const DEFAULT_RUN_JOBS_ON: RunJobsOn = "local";

export function sanitizeRunJobsOn(v: unknown): RunJobsOn {
  return v === "worker" ? "worker" : "local";
}

/**
 * Whether a Training or Inference panel starts on a worker. The web app has
 * no local runs, so it always does; the desktop starts on the last worker
 * used only when that's the preference and there is one.
 */
export function initialRemoteEnabled(
  desktop: boolean,
  runOn: RunJobsOn,
  selectedWorkerId: string | null,
): boolean {
  if (!desktop) return true;
  return runOn === "worker" && !!selectedWorkerId;
}

// ── Training ──

/**
 * The machine settings and W&B names new training configs start from.
 * Machine settings are never read from a loaded config (they describe the
 * computer that trained it), so every config gets these; W&B names fill in
 * only where a config doesn't name its own.
 */
export type TrainingDefaults = Pick<
  ConfigHyperparams,
  | "accelerator"
  | "numDevices"
  | "deviceIndices"
  | "trainerStrategy"
  | "dataloaderWorkers"
  | "dataPipeline"
  | "wandbEntity"
  | "wandbProject"
>;

/** Same values as `defaultHyperparams` (tests/unit/computeDefaults.test.ts checks). */
export const DEFAULT_TRAINING_DEFAULTS: Readonly<TrainingDefaults> = Object.freeze({
  accelerator: "auto",
  numDevices: "auto",
  deviceIndices: null,
  trainerStrategy: "auto",
  dataloaderWorkers: 2,
  dataPipeline: "memory",
  wandbEntity: "",
  wandbProject: "",
});

const ACCELERATORS = new Set(["auto", "cuda", "mps", "cpu"]);
const STRATEGIES = new Set(["auto", "ddp", "fsdp"]);
const PIPELINES = new Set<DataPipeline>(["stream", "memory", "disk"]);

/** Most dataloader workers offered (as in Full Configuration). */
export const MAX_DATALOADER_WORKERS = 16;
/** Most devices offered (as in Full Configuration). */
export const MAX_TRAINING_DEVICES = 8;

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** "0, 2" → [0, 2]; empty → null; anything else → undefined (invalid). */
export function parseDeviceIndices(text: string): number[] | null | undefined {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (!parts.every((p) => /^\d+$/.test(p))) return undefined;
  return [...new Set(parts.map(Number))];
}

/** Stored training defaults, with anything unknown or malformed back at its default. */
export function sanitizeTrainingDefaults(raw: unknown): TrainingDefaults {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_TRAINING_DEFAULTS;
  const indices = r.deviceIndices;
  return {
    accelerator: ACCELERATORS.has(r.accelerator as string)
      ? (r.accelerator as TrainingDefaults["accelerator"])
      : d.accelerator,
    numDevices:
      r.numDevices === "auto" || isInt(r.numDevices, 1, MAX_TRAINING_DEVICES)
        ? (r.numDevices as TrainingDefaults["numDevices"])
        : d.numDevices,
    deviceIndices:
      Array.isArray(indices) && indices.length > 0 && indices.every((i) => isInt(i, 0, 1024))
        ? [...new Set(indices as number[])]
        : null,
    trainerStrategy: STRATEGIES.has(r.trainerStrategy as string)
      ? (r.trainerStrategy as TrainingDefaults["trainerStrategy"])
      : d.trainerStrategy,
    dataloaderWorkers: isInt(r.dataloaderWorkers, 0, MAX_DATALOADER_WORKERS)
      ? r.dataloaderWorkers
      : d.dataloaderWorkers,
    dataPipeline: PIPELINES.has(r.dataPipeline as DataPipeline) ? (r.dataPipeline as DataPipeline) : d.dataPipeline,
    wandbEntity: typeof r.wandbEntity === "string" ? r.wandbEntity.trim() : d.wandbEntity,
    wandbProject: typeof r.wandbProject === "string" ? r.wandbProject.trim() : d.wandbProject,
  };
}

/**
 * A parsed config's hyperparameters with the training defaults applied:
 * machine settings always, W&B names where the config has none.
 */
export function withTrainingDefaults<T extends TrainingDefaults>(hp: T, defaults: TrainingDefaults): T {
  return {
    ...hp,
    accelerator: defaults.accelerator,
    numDevices: defaults.numDevices,
    deviceIndices: defaults.deviceIndices ? [...defaults.deviceIndices] : null,
    trainerStrategy: defaults.trainerStrategy,
    dataloaderWorkers: defaults.dataloaderWorkers,
    dataPipeline: defaults.dataPipeline,
    wandbEntity: hp.wandbEntity || defaults.wandbEntity,
    wandbProject: hp.wandbProject || defaults.wandbProject,
  };
}

// ── Model export ──

export type PostTrainingExport = "none" | "onnx" | "tensorrt";

export interface ModelExportDefaults {
  /** Export Model dialog's starting format. */
  format: ExportFormat;
  /** TensorRT build precision, for the dialog and the export after training. */
  precision: ExportPrecision;
  /** The Training panel's "Export Model" (after training) starting choice. */
  afterTraining: PostTrainingExport;
}

export const DEFAULT_MODEL_EXPORT: Readonly<ModelExportDefaults> = Object.freeze({
  format: "onnx",
  precision: "fp16",
  afterTraining: "none",
});

const FORMATS = new Set<ExportFormat>(["onnx", "tensorrt", "both"]);
const PRECISIONS = new Set<ExportPrecision>(["fp16", "bf16", "fp32", "tf32"]);
const AFTER = new Set<PostTrainingExport>(["none", "onnx", "tensorrt"]);

export function sanitizeModelExportDefaults(raw: unknown): ModelExportDefaults {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    format: FORMATS.has(r.format as ExportFormat) ? (r.format as ExportFormat) : DEFAULT_MODEL_EXPORT.format,
    precision: PRECISIONS.has(r.precision as ExportPrecision)
      ? (r.precision as ExportPrecision)
      : DEFAULT_MODEL_EXPORT.precision,
    afterTraining: AFTER.has(r.afterTraining as PostTrainingExport)
      ? (r.afterTraining as PostTrainingExport)
      : DEFAULT_MODEL_EXPORT.afterTraining,
  };
}

/** The Export Model dialog's starting format: TensorRT needs an NVIDIA GPU, so ONNX without one. */
export function startingExportFormat(defaults: ModelExportDefaults, gpuBackend: string | null): ExportFormat {
  return defaults.format !== "onnx" && gpuBackend !== "cuda" ? "onnx" : defaults.format;
}

/** The Training panel's starting "Export Model" choice, by the same rule. */
export function startingPostTrainingExport(defaults: ModelExportDefaults, gpuBackend: string | null): PostTrainingExport {
  return defaults.afterTraining === "tensorrt" && gpuBackend !== "cuda" ? "onnx" : defaults.afterTraining;
}
