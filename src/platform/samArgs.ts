/**
 * The sleap-nn command line for a batch of SAM boxes (lib/sam/sleapNnSamBackend):
 * `sleap-nn predict` with the SAM3 ONNX backend (no Hugging Face sign-in) and
 * the "boxes" prompt mode, which prompts SAM with each box in the input file and
 * names each mask after its box. The output is SLP 3.0 (`--slp_version v3`):
 * sleap-io.js reads a 3.0 file in full, masks included, while it streams a 2.x
 * one without its masks. Pure, so it is unit-tested.
 */

export interface SamArgsOptions {
  /** The job's .slp: the frames with the boxes to segment. */
  inputPath: string;
  /** Where sleap-nn writes the masks. */
  outputPath: string;
}

export function buildSamArgs({ inputPath, outputPath }: SamArgsOptions): string[] {
  return [
    "predict",
    "--data_path",
    inputPath,
    "--mask_backend",
    "sam3-onnx",
    "--sam_prompt_mode",
    "boxes",
    "--slp_version",
    "v3",
    "--output_path",
    outputPath,
  ];
}
