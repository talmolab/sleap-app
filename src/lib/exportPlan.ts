/**
 * Which `sleap-nn export` call(s) a set of trained models needs (#659).
 *
 * sleap-nn 0.4 can't export a box detector and the pose model it feeds as one
 * bundle ("A bounding-box detector + top-down model pair cannot be exported as
 * one bundle yet"). The pair is exported as two models instead — the detector,
 * and the crop model with `--network-only` — and `sleap-nn predict` runs the
 * two exported folders together. `--network-only` only applies to
 * centered-instance models, so a detector followed by any other model (e.g. a
 * multi-class top-down model) can't be exported yet.
 *
 * Pure (no store / Tauri imports): the Export Model dialog and post-training
 * export both plan through here.
 */
import { isBboxHeadKey } from "@/lib/bboxModels";
import type { BuildExportArgsOptions, ExportFormat, ExportInputDtype, ExportPrecision, QuantizedExportOptions } from "@/platform/exportArgs";

/** One trained model folder and its head (`null` when its config couldn't be read). */
export interface ExportModel {
  path: string;
  headKey: string | null;
}

/** Options that only apply to a box detector's export. */
export interface DetectorExportOptions {
  peakThreshold?: number | null;
  maxInstances?: number | null;
  inputDtype?: ExportInputDtype;
  /** DETR only. */
  inputHeight?: number | null;
  inputWidth?: number | null;
  /** DETR only, and only when the detector is exported alone. */
  exportQueryFeatures?: boolean;
}

export interface ExportPlanOptions {
  format: ExportFormat;
  precision?: ExportPrecision;
  /** `mxfp8` / `nvfp4` options, passed to every job. */
  quant?: QuantizedExportOptions;
  detector?: DetectorExportOptions;
}

export type ExportPlan =
  | {
      jobs: BuildExportArgsOptions[];
      /** How the models are exported, when it isn't one plain bundle. */
      note: string | null;
    }
  | { problem: string };

const NETWORK_ONLY_HEAD = "centered_instance";

/** Detector-only options for a detector exported alone (`alone`) or as the first of a pair. */
function detectorFields(headKey: string | null, alone: boolean, d: DetectorExportOptions | undefined): Partial<BuildExportArgsOptions> {
  if (!d) return {};
  const detr = headKey === "bbox_detr";
  return {
    peakThreshold: d.peakThreshold ?? null,
    maxInstances: d.maxInstances ?? null,
    inputDtype: d.inputDtype ?? "auto",
    inputHeight: detr ? (d.inputHeight ?? null) : null,
    inputWidth: detr ? (d.inputWidth ?? null) : null,
    exportQueryFeatures: detr && alone ? !!d.exportQueryFeatures : false,
  };
}

/**
 * Plan the exports for `models` into `baseOutputDir`. A box detector + its
 * centered-instance model become two jobs (`<base>/detector`, `<base>/pose`);
 * anything else is one bundle, as before.
 */
export function planModelExports(models: readonly ExportModel[], baseOutputDir: string, opts: ExportPlanOptions): ExportPlan {
  if (models.length === 0) return { problem: "Add a trained model folder to export." };
  const base = { format: opts.format, precision: opts.precision ?? "fp16", quant: opts.quant };
  // Weights-only: sleap-nn writes each folder's model.safetensors on its own
  // (to `<output>/<run name>` when there are several), so no bundle rules apply.
  if (opts.format === "safetensors") {
    return {
      jobs: [{ ...base, modelPaths: models.map((m) => m.path), outputDir: baseOutputDir }],
      note: models.length > 1 ? "Weights only: each model is written to its own folder, named after its run." : null,
    };
  }
  const detectors = models.filter((m) => isBboxHeadKey(m.headKey));
  if (detectors.length > 1) {
    return { problem: "Two box detectors were picked. Export one detector at a time (with its pose model, if any)." };
  }
  if (detectors.length === 0) {
    return { jobs: [{ ...base, modelPaths: models.map((m) => m.path), outputDir: baseOutputDir }], note: null };
  }

  const detector = detectors[0];
  const others = models.filter((m) => m !== detector);
  if (others.length === 0) {
    return {
      jobs: [{ ...base, ...detectorFields(detector.headKey, true, opts.detector), modelPaths: [detector.path], outputDir: baseOutputDir }],
      note: null,
    };
  }
  if (others.length > 1) {
    return { problem: "A box detector feeds one pose model. Pick the detector and one centered-instance model." };
  }
  const pose = others[0];
  if (pose.headKey !== NETWORK_ONLY_HEAD) {
    const what = pose.headKey ? `a ${pose.headKey} model` : "this model";
    return {
      problem:
        `sleap-nn can't export ${what} behind a box detector yet: only a centered-instance model can be exported ` +
        "on its own (--network-only) to run after a detector. Export the detector alone, or run inference with " +
        "the trained (PyTorch) models.",
    };
  }
  return {
    jobs: [
      { ...base, ...detectorFields(detector.headKey, false, opts.detector), modelPaths: [detector.path], outputDir: `${baseOutputDir}/detector` },
      { ...base, modelPaths: [pose.path], outputDir: `${baseOutputDir}/pose`, networkOnly: true },
    ],
    note:
      "A box detector and its pose model can't be one bundle: they're exported as two models (detector/ and pose/). " +
      "Add both exported folders to Inference to run them together.",
  };
}
