/**
 * Pure builder for the `sleap-nn export` CLI argv (exporting a trained model to
 * ONNX / TensorRT).
 *
 * Kept free of any Tauri / store imports so it is unit-testable in isolation
 * (see tests/unit/exportArgs.test.ts). `runExport` in ./backend.ts delegates the
 * argv assembly here — mirroring the buildTrainingArgs / buildInferenceArgs
 * split. Unlike `train` (Hydra), `export` is a plain click command, so values
 * are passed as ordinary flags with no Hydra quoting.
 *
 * CLI shape (sleap-nn export): `export MODEL_DIRS... --output <dir> --format
 * onnx|tensorrt|both|safetensors [--precision fp32|fp16|tf32|bf16|mxfp8|nvfp4]
 * [--network-only] [box detector and DETR options]`. MODEL_DIRS are positional
 * and must come first; a top-down model is exported by passing BOTH run dirs
 * (centroid + centered_instance) together.
 */

export type ExportFormat = "onnx" | "tensorrt" | "both" | "safetensors";
export type ExportPrecision = "fp32" | "fp16" | "bf16" | "tf32" | "mxfp8" | "nvfp4";

/**
 * sleap-nn 0.4's block-scaled precisions (experimental): the plain-ViT
 * encoder's linear layers run as FP8 (`mxfp8`) or FP4 (`nvfp4`) GEMMs. They
 * build TensorRT engines only, one model directory at a time, and need
 * TensorRT >= 11, a Blackwell GPU (compute capability >= 10.0) and
 * onnx >= 1.18 (sleap_nn/export/cli.py, docs/guides/export.md).
 */
export const QUANTIZED_PRECISIONS = ["mxfp8", "nvfp4"] as const;
export type QuantizedPrecision = (typeof QUANTIZED_PRECISIONS)[number];

export function isQuantizedPrecision(p: string): p is QuantizedPrecision {
  return (QUANTIZED_PRECISIONS as readonly string[]).includes(p);
}

/** Options of a quantized (`mxfp8` / `nvfp4`) export; ignored for the other precisions. */
export interface QuantizedExportOptions {
  /** `nvfp4`: held-out `.slp` files whose frames calibrate activation ranges (`--calibration`, repeatable; box detectors). */
  calibration?: string[];
  /** `--calibration-frames` (sleap-nn's default: 16). */
  calibrationFrames?: number | null;
  /** `nvfp4`: per-layer activation ranges JSON (`--act-amax`); default: the one a QAT run saved with the model. */
  actAmax?: string | null;
  /** `--quant-targets`: module-name globs of the linear layers to quantize (repeatable); default: the plain-ViT encoder's. */
  quantTargets?: string[];
}
/** Dtype of the exported graph's image input (`--input-dtype`): float32 only for box detectors and `--network-only`. */
export type ExportInputDtype = "auto" | "uint8" | "float32";

export interface BuildExportArgsOptions {
  /** Trained-model run DIRECTORIES to export (one, or two for a top-down bundle). */
  modelPaths: string[];
  /** Output directory for the exported model (model.onnx / model.trt). */
  outputDir: string;
  /** Target format. */
  format: ExportFormat;
  /**
   * TensorRT build precision. Only emitted for tensorrt/both (ONNX export
   * ignores it), so an ONNX-only run stays flag-clean. Defaults to fp16.
   */
  precision?: ExportPrecision;
  /**
   * Export centered_instance network alone (`--network-only`, sleap-nn >= 0.4)
   * so it can be paired with an exported box detector in `sleap-nn predict`.
   */
  networkOnly?: boolean;
  /** `mxfp8` / `nvfp4` options (only emitted with those precisions). */
  quant?: QuantizedExportOptions;
  /** Box detectors: the score threshold stored with the export (`--peak-threshold`). Omitted = sleap-nn's 0.2. */
  peakThreshold?: number | null;
  /** Most detections (boxes) per frame the export keeps (`--max-instances`). Omitted = sleap-nn's 20. */
  maxInstances?: number | null;
  /** `--input-dtype`; "auto" is sleap-nn's default and is not emitted. */
  inputDtype?: ExportInputDtype;
  /** DETR: the exported input size (`--input-height` / `--input-width`), multiples of the token stride. */
  inputHeight?: number | null;
  inputWidth?: number | null;
  /** DETR alone: also emit the decoder query embeddings (`--export-query-features`). */
  exportQueryFeatures?: boolean;
}

/**
 * Build the full `sleap-nn export ...` argv (excluding the `sleap-nn` program
 * token itself). Model dirs are positional and emitted first.
 */
export function buildExportArgs({
  modelPaths,
  outputDir,
  format,
  precision = "fp16",
  networkOnly = false,
  quant,
  peakThreshold = null,
  maxInstances = null,
  inputDtype = "auto",
  inputHeight = null,
  inputWidth = null,
  exportQueryFeatures = false,
}: BuildExportArgsOptions): string[] {
  const args = ["export", ...modelPaths, "--output", outputDir, "--format", format];
  // --precision is a TensorRT build knob; ONNX and safetensors exports ignore it.
  const tensorrt = format === "tensorrt" || format === "both";
  if (tensorrt) args.push("--precision", precision);
  if (networkOnly) {
    args.push("--network-only");
  }
  // sleap-nn refuses the quantization flags with any other precision.
  if (tensorrt && isQuantizedPrecision(precision)) {
    // The engine and the calibration pass run on the GPU it is built for.
    args.push("--device", "cuda");
    if (precision === "nvfp4") {
      for (const file of quant?.calibration ?? []) args.push("--calibration", file);
      if ((quant?.calibration?.length ?? 0) > 0 && quant?.calibrationFrames != null) {
        args.push("--calibration-frames", String(Math.max(1, Math.round(quant.calibrationFrames))));
      }
      if (quant?.actAmax) args.push("--act-amax", quant.actAmax);
    }
    for (const glob of quant?.quantTargets ?? []) {
      if (glob.trim()) args.push("--quant-targets", glob.trim());
    }
  }
  // The graph options mean nothing for a weights-only (safetensors) export.
  if (format !== "safetensors") {
    if (peakThreshold != null) args.push("--peak-threshold", String(peakThreshold));
    if (maxInstances != null) args.push("--max-instances", String(maxInstances));
    if (inputDtype !== "auto") args.push("--input-dtype", inputDtype);
    if (inputHeight != null) args.push("--input-height", String(inputHeight));
    if (inputWidth != null) args.push("--input-width", String(inputWidth));
    if (exportQueryFeatures) args.push("--export-query-features");
  }
  return args;
}
