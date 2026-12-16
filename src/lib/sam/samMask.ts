/**
 * Pure helpers for SAM (Segment Anything) box prompts: the coordinate scaling
 * into the model's input, choosing the best of SAM's candidate masks, and
 * turning its output tensor into a binary raster. Kept free of Transformers.js
 * so they run (and are tested) without the model. The worker
 * (`sam.worker.ts`) uses them; the logic follows the vibes `sam3-segmenter`
 * app, where it was first worked out.
 */

/** The model, as in the vibes app: the ONNX export of SAM3's tracker (no login needed). */
export const SAM_MODEL_ID = "onnx-community/sam3-tracker-ONNX";

/** A box prompt `[x1, y1, x2, y2]` in frame pixels. */
export type SamBox = [number, number, number, number];

/** A binary mask SAM returned for one prompt, at frame resolution. */
export interface SamMaskResult {
  /** 1 inside the mask, 0 outside; row-major, `height * width`. */
  mask: Uint8Array;
  height: number;
  width: number;
  /** SAM's predicted IoU for the chosen mask (0-1). */
  score: number;
}

/**
 * `[height, width]` from a processor size field, which Transformers.js gives
 * as a Tensor, a nested array (`[[h, w]]`) or a flat one (`[h, w]`).
 */
export function unpackSize(value: unknown): [number, number] {
  let v: unknown = value;
  if (v && typeof (v as { tolist?: unknown }).tolist === "function") {
    v = (v as { tolist: () => unknown }).tolist();
  } else if (v && typeof v === "object" && "data" in (v as object)) {
    v = Array.from((v as { data: ArrayLike<number | bigint> }).data, Number);
  }
  if (!Array.isArray(v)) throw new Error("SAM: unexpected image size field");
  const pair = Array.isArray(v[0]) ? (v[0] as unknown[]) : v;
  const h = Number(pair[0]);
  const w = Number(pair[1]);
  if (!(h > 0) || !(w > 0)) throw new Error("SAM: unexpected image size field");
  return [h, w];
}

/** Scale a box from frame pixels into the model's resized input. */
export function boxToModel(box: SamBox, original: [number, number], reshaped: [number, number]): SamBox {
  const sy = reshaped[0] / original[0];
  const sx = reshaped[1] / original[1];
  return [box[0] * sx, box[1] * sy, box[2] * sx, box[3] * sy];
}

/**
 * Clamp a box to a `width` x `height` frame and order its corners. Returns
 * null when nothing of it is left on the frame.
 */
export function clampBox(box: SamBox, width: number, height: number): SamBox | null {
  const x1 = Math.max(0, Math.min(box[0], box[2]));
  const y1 = Math.max(0, Math.min(box[1], box[3]));
  const x2 = Math.min(width, Math.max(box[0], box[2]));
  const y2 = Math.min(height, Math.max(box[1], box[3]));
  return x2 - x1 >= 1 && y2 - y1 >= 1 ? [x1, y1, x2, y2] : null;
}

/** Index of the highest score (SAM's predicted IoU); 0 when there are none. */
export function bestMaskIndex(scores: ArrayLike<number> | null | undefined): number {
  let best = 0;
  if (!scores) return best;
  for (let i = 1; i < scores.length; i++) {
    if (Number(scores[i]) > Number(scores[best])) best = i;
  }
  return best;
}

/**
 * The `index`-th mask of a post-processed mask tensor, as a binary raster.
 * `dims` may be `[n, h, w]`, `[1, n, h, w]` or `[1, 1, n, h, w]`.
 */
export function extractMask(
  data: ArrayLike<number | boolean | bigint | string>,
  dims: readonly number[],
  index: number,
): { mask: Uint8Array; height: number; width: number } {
  if (dims.length < 3 || dims.length > 5) {
    throw new Error(`SAM: unexpected mask dims [${dims.join(", ")}]`);
  }
  const [n, height, width] = dims.slice(-3);
  if (!(index >= 0 && index < n)) throw new Error(`SAM: no mask ${index} of ${n}`);
  const size = height * width;
  const offset = index * size;
  const mask = new Uint8Array(size);
  for (let i = 0; i < size; i++) mask[i] = data[offset + i] ? 1 : 0;
  return { mask, height, width };
}

/** Number of foreground pixels. */
export function maskArea(mask: ArrayLike<number>): number {
  let n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) n++;
  return n;
}

/**
 * Shown when there is no WebGPU. SAM runs only on the GPU: on the CPU one
 * frame takes minutes, too slow to annotate with.
 */
export const SAM_NO_WEBGPU =
  "SAM needs WebGPU, which this browser or window doesn't have. Chrome and Edge have it.";

/**
 * The message for a SAM failure at `stage`: loading the model, or running it
 * (on the GPU). The underlying error is kept, shortened, for bug reports;
 * SAM's own messages (e.g. {@link SAM_NO_WEBGPU}) pass through.
 */
export function samFailureMessage(stage: "load" | "run", err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  if (detail.startsWith("SAM ")) return detail;
  const short = detail.length > 200 ? `${detail.slice(0, 200)}…` : detail;
  return stage === "load"
    ? `SAM couldn't load its model: ${short}`
    : `SAM couldn't run on the GPU here: ${short}`;
}
