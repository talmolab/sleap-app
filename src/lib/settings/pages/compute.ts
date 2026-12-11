/**
 * Compute: where jobs run, and the defaults new training, inference and
 * export runs start from. Every row only affects runs set up after the
 * change (`apply: "nextRun"`); a panel or config already open keeps its
 * values, except the Inference panel, which follows its saved settings.
 *
 * Also the Label QC defaults for new projects (on the Labeling page).
 */

import { useAppStore, PREFERENCES_STORAGE_KEY } from "@/stores/appStore";
import { useSkeletonInferenceSettingsStore } from "@/stores/inferenceStore";
import { useDefaultsEditorStore } from "@/stores/defaultsEditorStore";
import { confirmDialog } from "@/stores/confirmStore";
import {
  resolveSavedInferenceSettings,
  SAVED_INFERENCE_DEFAULTS,
  type SavedInferenceSettings,
} from "@/lib/inferenceSettings";
import {
  DEFAULT_MODEL_EXPORT,
  DEFAULT_TRAINING_DEFAULTS,
  MAX_DATALOADER_WORKERS,
  MAX_TRAINING_DEVICES,
  parseDeviceIndices,
  type ModelExportDefaults,
  type TrainingDefaults,
} from "@/lib/computeDefaults";
import { appSetting } from "../adapters";
import type { SelectOption, SettingDef } from "../types";

// ── Store helpers ──

/** Change some of the saved Inference panel settings (an open panel follows). */
export function patchInferenceSettings(patch: SavedInferenceSettings): void {
  const cur = useAppStore.getState().inferenceSettings;
  useAppStore.getState().set("inferenceSettings", { ...(cur ?? {}), ...patch });
}

/** Whether any inference setting differs from its default (saved panel settings or per-skeleton ones). */
export function inferenceDefaultsChanged(): boolean {
  const resolved = resolveSavedInferenceSettings(useAppStore.getState().inferenceSettings);
  return (
    JSON.stringify(resolved) !== JSON.stringify(resolveSavedInferenceSettings(null)) ||
    Object.keys(useSkeletonInferenceSettingsStore.getState().bySkeleton).length > 0
  );
}

/** Every inference setting back to its default: the panel's, and each skeleton's. */
export function resetInferenceDefaults(): void {
  useAppStore.getState().set("inferenceSettings", null);
  useSkeletonInferenceSettingsStore.getState().resetAll();
}

/** Ask, then reset the inference settings. */
async function confirmResetInferenceDefaults(): Promise<void> {
  const skeletons = Object.keys(useSkeletonInferenceSettingsStore.getState().bySkeleton).length;
  const ok = await confirmDialog({
    title: "Reset Inference Defaults",
    message:
      "Put every inference setting back to its default: the Inference panel's settings and its Full Configuration" +
      (skeletons > 0 ? `, and the settings saved for ${skeletons} skeleton${skeletons === 1 ? "" : "s"}` : "") +
      ".\n\nYour models and predictions are not touched.",
    confirmLabel: "Reset",
    destructive: true,
  });
  if (ok) resetInferenceDefaults();
}

type Binding<T> = Required<Pick<SettingDef<T>, "default" | "get" | "set" | "subscribe" | "persisted">>;

/** One field of a saved-defaults object in the app store (inferenceSettings, trainingDefaults, …). */
function objectField<T>(
  key: "inferenceSettings" | "trainingDefaults" | "modelExportDefaults",
  read: () => T,
  write: (v: T) => void,
  defaultValue: T,
): Binding<T> {
  return {
    default: defaultValue,
    get: read,
    set: write,
    subscribe: (onChange) => {
      let prev = read();
      return useAppStore.subscribe(
        (s) => s[key],
        () => {
          const next = read();
          if (next !== prev) {
            prev = next;
            onChange();
          }
        },
      );
    },
    persisted: { storageKey: PREFERENCES_STORAGE_KEY, path: key, live: () => useAppStore.getState()[key] },
  };
}

function inferenceField<K extends "device" | "runtime" | "batchSize">(key: K) {
  return objectField<Required<SavedInferenceSettings>[K]>(
    "inferenceSettings",
    () => resolveSavedInferenceSettings(useAppStore.getState().inferenceSettings)[key],
    (v) => patchInferenceSettings({ [key]: v } as SavedInferenceSettings),
    SAVED_INFERENCE_DEFAULTS[key],
  );
}

function trainingField<K extends keyof TrainingDefaults>(key: K) {
  return objectField<TrainingDefaults[K]>(
    "trainingDefaults",
    () => useAppStore.getState().trainingDefaults[key],
    (v) => useAppStore.getState().set("trainingDefaults", { ...useAppStore.getState().trainingDefaults, [key]: v }),
    DEFAULT_TRAINING_DEFAULTS[key],
  );
}

function exportField<K extends keyof ModelExportDefaults>(key: K) {
  return objectField<ModelExportDefaults[K]>(
    "modelExportDefaults",
    () => useAppStore.getState().modelExportDefaults[key],
    (v) => useAppStore.getState().set("modelExportDefaults", { ...useAppStore.getState().modelExportDefaults, [key]: v }),
    DEFAULT_MODEL_EXPORT[key],
  );
}

const label = (options: SelectOption[]) => (v: unknown) => options.find((o) => o.value === String(v))?.label ?? String(v);

// ── Options ──

const RUN_ON: SelectOption[] = [
  { value: "local", label: "This computer" },
  { value: "worker", label: "Last used worker" },
];
const DEVICES: SelectOption[] = [
  { value: "auto", label: "Auto" },
  { value: "cuda", label: "CUDA (GPU)" },
  { value: "cpu", label: "CPU" },
  { value: "mps", label: "MPS (Apple Silicon)" },
];
const RUNTIMES: SelectOption[] = [
  { value: "auto", label: "Auto" },
  { value: "onnx", label: "ONNX" },
  { value: "tensorrt", label: "TensorRT (NVIDIA only)" },
];
const ACCELERATORS: SelectOption[] = [
  { value: "auto", label: "Auto" },
  { value: "cuda", label: "CUDA (NVIDIA GPU)" },
  { value: "mps", label: "MPS (Apple Silicon)" },
  { value: "cpu", label: "CPU" },
];
const NUM_DEVICES: SelectOption[] = [
  { value: "auto", label: "Auto" },
  ...Array.from({ length: MAX_TRAINING_DEVICES }, (_, i) => ({ value: String(i + 1), label: String(i + 1) })),
];
const STRATEGIES: SelectOption[] = [
  { value: "auto", label: "Auto" },
  { value: "ddp", label: "DDP" },
  { value: "fsdp", label: "FSDP" },
];
const PIPELINES: SelectOption[] = [
  { value: "stream", label: "Stream (no caching)" },
  { value: "memory", label: "Cache in memory" },
  { value: "disk", label: "Cache to disk" },
];
const EXPORT_FORMATS: SelectOption[] = [
  { value: "onnx", label: "ONNX" },
  { value: "tensorrt", label: "TensorRT (NVIDIA only)" },
  { value: "both", label: "Both (NVIDIA only)" },
];
const PRECISIONS: SelectOption[] = [
  { value: "fp16", label: "fp16" },
  { value: "bf16", label: "bf16" },
  { value: "fp32", label: "fp32" },
  { value: "tf32", label: "tf32" },
];
const AFTER_TRAINING: SelectOption[] = [
  { value: "none", label: "Don't export" },
  { value: "onnx", label: "ONNX" },
  { value: "tensorrt", label: "TensorRT (NVIDIA only)" },
];

const nextRun = "nextRun" as const;

export const COMPUTE_SETTINGS: SettingDef[] = [
  {
    id: "compute.runJobsOn",
    page: "compute",
    section: "Where jobs run",
    label: "Run jobs on",
    description: "Where the Training and Inference panels start: here, or the worker you used last.",
    docs: "guides/remote-compute#running-a-job",
    alsoIn: "Training and Inference panels ▸ Backend",
    aliases: ["backend", "remote", "worker", "local", "sleap-connect"],
    platform: "desktop",
    apply: nextRun,
    applyNote: "For Training and Inference panels opened from now on.",
    control: { kind: "select", options: RUN_ON },
    format: label(RUN_ON),
    ...appSetting("runJobsOn"),
  },

  // ── Inference ──
  {
    id: "compute.inferenceDevice",
    page: "compute",
    section: "Inference",
    label: "Device",
    description: "The hardware inference runs on.",
    docs: "guides/inference#inference-settings",
    alsoIn: "Inference panel ▸ Inference",
    aliases: ["gpu", "cuda", "cpu", "mps", "inference device"],
    platform: "desktop",
    apply: nextRun,
    control: { kind: "select", options: DEVICES },
    format: label(DEVICES),
    ...inferenceField("device"),
  },
  {
    id: "compute.inferenceRuntime",
    page: "compute",
    section: "Inference",
    label: "Runtime",
    description: "The engine for exported models. Auto lets sleap-nn choose.",
    docs: "guides/inference#inference-settings",
    alsoIn: "Inference panel ▸ Inference",
    aliases: ["onnx", "tensorrt", "engine"],
    platform: "desktop",
    apply: nextRun,
    control: { kind: "select", options: RUNTIMES },
    format: label(RUNTIMES),
    ...inferenceField("runtime"),
  },
  {
    id: "compute.inferenceBatchSize",
    page: "compute",
    section: "Inference",
    label: "Batch size",
    description: "Frames predicted at once. Larger is faster but needs more memory.",
    docs: "guides/inference#inference-settings",
    alsoIn: "Inference panel ▸ Inference",
    aliases: ["batch", "memory"],
    apply: nextRun,
    control: { kind: "number", min: 1, max: 128, unit: "frames" },
    validate: (v) => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 128 ? null : "Use a whole number from 1 to 128."),
    ...inferenceField("batchSize"),
  },
  {
    id: "compute.inferenceDefaults",
    page: "compute",
    section: "Inference",
    label: "Other inference settings",
    description: "Peak threshold, tracking, filters and about 50 more, as in Full Configuration.",
    docs: "guides/inference#advanced-full-configuration",
    alsoIn: "Inference panel ▸ Full Configuration…",
    aliases: [
      "tracking", "tracker", "peak threshold", "max instances", "full configuration", "filters",
      "mot tracker", "sort", "bytetrack", "oc-sort", "deepsort", "strongsort", "bot-sort", "deep oc-sort",
      "identity linking", "track buffer", "appearance",
    ],
    control: { kind: "action", buttonLabel: "Edit defaults…", run: () => useDefaultsEditorStore.getState().openEditor("inference") },
  },
  {
    id: "compute.resetInferenceDefaults",
    page: "compute",
    section: "Inference",
    label: "Reset inference settings",
    description: "Every inference setting back to its default, including each skeleton's.",
    docs: "guides/inference#inference-settings",
    aliases: ["restore defaults"],
    control: { kind: "action", buttonLabel: "Reset…", run: () => confirmResetInferenceDefaults() },
  },

  // ── Training ──
  {
    id: "compute.trainAccelerator",
    page: "compute",
    section: "Training",
    label: "Accelerator",
    description: "The hardware new training configs train on.",
    docs: "guides/training#full-configuration",
    alsoIn: "Training ▸ Full Configuration ▸ Accelerator",
    aliases: ["gpu", "cuda", "mps", "cpu", "device"],
    apply: nextRun,
    control: { kind: "select", options: ACCELERATORS },
    format: label(ACCELERATORS),
    ...trainingField("accelerator"),
  },
  {
    id: "compute.trainNumDevices",
    page: "compute",
    section: "Training",
    label: "Number of devices",
    description: "How many GPUs to train on.",
    docs: "guides/training#full-configuration",
    alsoIn: "Training ▸ Full Configuration ▸ Number of Devices",
    aliases: ["gpus", "multi-gpu"],
    apply: nextRun,
    control: { kind: "select", options: NUM_DEVICES },
    format: label(NUM_DEVICES),
    ...(() => {
      const b = trainingField("numDevices");
      return {
        ...b,
        default: String(b.default),
        get: () => String(b.get()),
        set: (v: string) => b.set(v === "auto" ? "auto" : Number(v)),
      };
    })(),
  } as SettingDef,
  {
    id: "compute.trainGpuIndices",
    page: "compute",
    section: "Training",
    label: "GPU indices",
    description: "Which GPUs to train on, e.g. “1” or “0, 2”. Empty starts from GPU 0.",
    docs: "guides/training#full-configuration",
    alsoIn: "Training ▸ Full Configuration ▸ GPU Indices",
    aliases: ["gpu index", "cuda visible devices", "which gpu"],
    apply: nextRun,
    control: { kind: "text", placeholder: "All" },
    validate: (v) => (parseDeviceIndices(String(v ?? "")) === undefined ? "Use GPU numbers separated by commas, e.g. 0, 2." : null),
    ...(() => {
      const b = trainingField("deviceIndices");
      return {
        ...b,
        default: "",
        get: () => b.get()?.join(", ") ?? "",
        set: (v: string) => b.set(parseDeviceIndices(v) ?? null),
      };
    })(),
  } as SettingDef,
  {
    id: "compute.trainStrategy",
    page: "compute",
    section: "Training",
    label: "Multi-GPU strategy",
    description: "How training is split across GPUs. Only used with more than one.",
    docs: "guides/training#full-configuration",
    alsoIn: "Training ▸ Full Configuration ▸ Multi-GPU Strategy",
    aliases: ["ddp", "fsdp", "distributed"],
    apply: nextRun,
    control: { kind: "select", options: STRATEGIES },
    format: label(STRATEGIES),
    ...trainingField("trainerStrategy"),
  },
  {
    id: "compute.trainDataloaderWorkers",
    page: "compute",
    section: "Training",
    label: "Dataloader workers",
    description: "Processes loading training data. Only used with a caching data pipeline.",
    docs: "guides/training#full-configuration",
    alsoIn: "Training ▸ Full Configuration ▸ Dataloader Workers",
    aliases: ["num_workers", "workers", "cpu"],
    apply: nextRun,
    control: { kind: "number", min: 0, max: MAX_DATALOADER_WORKERS },
    validate: (v) =>
      Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_DATALOADER_WORKERS
        ? null
        : `Use a whole number from 0 to ${MAX_DATALOADER_WORKERS}.`,
    ...trainingField("dataloaderWorkers"),
  },
  {
    id: "compute.trainDataPipeline",
    page: "compute",
    section: "Training",
    label: "Data pipeline",
    description: "How training frames are loaded. Caching in memory is fastest but uses RAM.",
    docs: "guides/training#full-configuration",
    alsoIn: "Training ▸ Full Configuration ▸ Data Pipeline",
    aliases: ["cache", "stream", "memory", "disk"],
    apply: nextRun,
    control: { kind: "select", options: PIPELINES },
    format: label(PIPELINES),
    ...trainingField("dataPipeline"),
  },

  // ── Weights & Biases ──
  {
    id: "compute.wandbEntity",
    page: "compute",
    section: "Weights & Biases",
    label: "Entity",
    description: "The W&B team or user new training configs log to.",
    docs: "guides/training#full-configuration",
    alsoIn: "Training ▸ Full Configuration ▸ W&B ▸ Entity Name",
    aliases: ["wandb", "w&b", "weights and biases", "team"],
    apply: nextRun,
    applyNote: "For training configs set up from now on, unless a config names its own.",
    control: { kind: "text", placeholder: "Your W&B default", maxLength: 128 },
    ...trainingField("wandbEntity"),
  },
  {
    id: "compute.wandbProject",
    page: "compute",
    section: "Weights & Biases",
    label: "Project",
    description: "The W&B project new training configs log to.",
    docs: "guides/training#full-configuration",
    alsoIn: "Training ▸ Full Configuration ▸ W&B ▸ Project Name",
    aliases: ["wandb", "w&b", "weights and biases"],
    apply: nextRun,
    applyNote: "For training configs set up from now on, unless a config names its own.",
    control: { kind: "text", placeholder: "Your W&B default", maxLength: 128 },
    ...trainingField("wandbProject"),
  },

  // ── Model export ──
  {
    id: "compute.exportFormat",
    page: "compute",
    section: "Model export",
    label: "Export format",
    description: "The format Export Model starts with.",
    docs: "guides/inference#exporting-a-model",
    alsoIn: "Predict ▸ Export Model…",
    aliases: ["onnx", "tensorrt", "export"],
    platform: "desktop",
    apply: nextRun,
    applyNote: "The next time Export Model opens. Without an NVIDIA GPU it starts on ONNX.",
    control: { kind: "select", options: EXPORT_FORMATS },
    format: label(EXPORT_FORMATS),
    ...exportField("format"),
  },
  {
    id: "compute.exportPrecision",
    page: "compute",
    section: "Model export",
    label: "TensorRT precision",
    description: "Number precision of TensorRT exports. fp16 is fast and accurate enough for most.",
    docs: "guides/inference#exporting-a-model",
    alsoIn: "Predict ▸ Export Model… ▸ Precision",
    aliases: ["fp16", "fp32", "bf16", "tf32", "tensorrt"],
    platform: "desktop",
    apply: nextRun,
    control: { kind: "select", options: PRECISIONS },
    format: label(PRECISIONS),
    ...exportField("precision"),
  },
  {
    id: "compute.exportAfterTraining",
    page: "compute",
    section: "Model export",
    label: "Export after training",
    description: "Whether the Training panel exports each trained model, and to which format.",
    docs: "guides/inference#exporting-a-model",
    alsoIn: "Training ▸ Full Configuration ▸ Export Model",
    aliases: ["onnx", "tensorrt", "post-training export"],
    platform: "desktop",
    apply: nextRun,
    applyNote: "For Training panels opened from now on. Without an NVIDIA GPU, TensorRT starts on ONNX.",
    control: { kind: "select", options: AFTER_TRAINING },
    format: label(AFTER_TRAINING),
    ...exportField("afterTraining"),
  },
];

export const LABEL_QC_SETTINGS: SettingDef[] = [
  {
    id: "labeling.qcDefaults",
    page: "labeling",
    section: "Label QC",
    label: "Detector Settings for new projects",
    description: "Which Label QC checks run, and their thresholds, in projects without their own.",
    docs: "guides/label-qc#detector-settings",
    alsoIn: "Label QC ▸ Detector Settings ▸ Save as default for new projects",
    aliases: ["qc", "quality check", "detectors", "anomaly", "thresholds"],
    apply: "newProjects",
    control: { kind: "action", buttonLabel: "Edit defaults…", run: () => useDefaultsEditorStore.getState().openEditor("qc") },
  },
];
