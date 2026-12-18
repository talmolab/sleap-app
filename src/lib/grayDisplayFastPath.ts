/**
 * Showing a grayscale video without a round trip through the CPU.
 *
 * A video marked grayscale (most lab cameras are monochrome) is wrapped in
 * sleap-io.js's `GrayscaleVideoBackend`, whose frames are one channel: what a
 * model is given, and what export and embedding write. To hand that out, the
 * wrapper reads the decoder's frame back from the GPU, keeps its first
 * channel, and returns the bytes; to show them, the viewer then expanded them
 * to RGBA again and uploaded them. Three passes over every pixel and a GPU
 * readback, about 12 ms for a 1280x1024 frame, on every frame shown: more
 * than everything else a frame step does.
 *
 * When the decoder's own frame is already gray (red, green and blue equal,
 * as a monochrome recording decodes), its first channel IS the frame, so
 * drawing the decoder's bitmap shows exactly what the wrapper would return.
 * {@link grayDisplaySource} gives the viewer that bitmap's source, and
 * {@link isNeutralFrame} checks that a frame really is gray: a color video
 * someone marked grayscale must still show its first channel, so it keeps the
 * slow path. Only what is drawn changes; every other reader of the video
 * still gets the wrapper's one-channel frames.
 */

/** The part of a video backend this module looks at. */
interface BackendLike {
  grayscale?: unknown;
  inner?: unknown;
  getFrame?: unknown;
}

/** A backend frames can be read from. */
export interface FrameSource {
  getFrame: (frameIndex: number, opts?: unknown) => Promise<unknown>;
}

/**
 * The decoder under a grayscale wrapper that is known to collapse its frames
 * (`grayscale === true`: forced, or already detected), or `null` when
 * `backend` is anything else. A wrapper still detecting (`grayscale ===
 * null`) is left alone: its own `getFrame` is what settles it. A crop
 * wrapper in between is left alone too (its frames are not the decoder's).
 */
export function grayDisplaySource(backend: unknown): FrameSource | null {
  const b = backend as BackendLike | null | undefined;
  if (!b || typeof b !== "object" || b.grayscale !== true) return null;
  const inner = b.inner as BackendLike | null | undefined;
  if (!inner || typeof inner !== "object" || typeof inner.getFrame !== "function") {
    return null;
  }
  // The decoder itself, not another wrapper around it.
  if (inner.inner) return null;
  // Ruled out before (frames with color, or not bitmaps): asking the decoder
  // first would only read every frame twice.
  if (neutralState.get(inner)?.neutral === false) return null;
  return inner as unknown as FrameSource;
}

/**
 * Rule `source` out for good: its frames can't be drawn directly (they are
 * not bitmaps, as an image sequence's or an HDF5 video's are not).
 */
export function rejectGraySource(source: object): void {
  neutralState.set(source, { neutral: false, sinceCheck: 0 });
}

/** Side of the grid of pixels sampled by {@link isNeutralFrame}. */
const SAMPLE_SIDE = 48;
/** Largest difference between two channels of a pixel that still counts as gray. */
const NEUTRAL_TOLERANCE = 3;
/** A video's frames are checked again every this many frames shown. */
export const RECHECK_EVERY = 16;

/** What is known about each decoder's frames. */
interface NeutralState {
  /** `false` once any checked frame had color: final. */
  neutral: boolean;
  /** Frames shown since the last check. */
  sinceCheck: number;
}
const neutralState = new WeakMap<object, NeutralState>();

let sampleCanvas: OffscreenCanvas | null = null;

/**
 * The largest difference between the color channels of any sampled pixel of
 * `bitmap` (0 for a gray frame), or `null` where it can't be sampled. Samples
 * a grid of real pixels (no smoothing, which would average a color away).
 */
export function maxChannelSpread(bitmap: ImageBitmap): number | null {
  if (typeof OffscreenCanvas === "undefined") return null;
  sampleCanvas ??= new OffscreenCanvas(SAMPLE_SIDE, SAMPLE_SIDE);
  const ctx = sampleCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(bitmap, 0, 0, SAMPLE_SIDE, SAMPLE_SIDE);
  const { data } = ctx.getImageData(0, 0, SAMPLE_SIDE, SAMPLE_SIDE);
  return spreadOf(data);
}

/** The largest channel difference in RGBA `data`. Exported for tests. */
export function spreadOf(data: ArrayLike<number>): number {
  let spread = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const d = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));
    if (d > spread) spread = d;
  }
  return spread;
}

/**
 * Whether `bitmap`, a frame of the decoder `source`, can be drawn as it is in
 * place of the grayscale wrapper's frame: its channels are equal. Checked on
 * a video's first frame and every {@link RECHECK_EVERY} frames after; a single
 * frame with color settles it for the rest of the session (a color video that
 * opens on a black frame is found out a few frames in). `sample` is the
 * measurement (tests pass their own).
 */
export function isNeutralFrame(
  source: object,
  bitmap: ImageBitmap,
  sample: (bitmap: ImageBitmap) => number | null = maxChannelSpread,
): boolean {
  let state = neutralState.get(source);
  if (state && !state.neutral) return false;
  if (state && state.sinceCheck < RECHECK_EVERY) {
    state.sinceCheck += 1;
    return true;
  }
  const spread = sample(bitmap);
  const neutral = spread !== null && spread <= NEUTRAL_TOLERANCE;
  state = { neutral, sinceCheck: 1 };
  neutralState.set(source, state);
  return neutral;
}
