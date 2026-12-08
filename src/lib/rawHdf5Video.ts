/**
 * Raw HDF5 movies: a rank-4 pixel array (`[frames, H, W, C]`, or
 * `[frames, C, H, W]` when saved channels-first) stored as a plain HDF5
 * dataset — what PyQt SLEAP's "Import Videos" dialog offers for a `.h5` file
 * (`sleap/gui/dialogs/importvideos.py:140-157`): a menu of the file's rank-4
 * datasets plus a "channels_first / channels_last" choice.
 *
 * sleap-io.js ships no reader for these (its HDF5 backend reads SLEAP
 * packages' embedded PNG/JPEG frames; see `VideoBackend.readCrop`'s note), so
 * this is a thin app-side backend over the same shared {@link StreamingH5File}
 * reader: one `[i:i+1, :, :, :]` slice per frame. Deeper-than-8-bit movies
 * (uint16, float, ...) keep their native values for `getRawFrame` (the
 * viewer's intensity window works on them) and are mapped to 8 bits for
 * `getFrame` with ONE display range for the whole movie (no flicker), like
 * sleap-io.js's TIFF backend.
 * TODO(io): move into sleap-io.js as a raw rank-4 `HDF5Video` backend.
 */

import {
  pixelMinMax,
  rawToRgba,
  type GetRawFrameOptions,
  type PixelDtype,
  type PixelTypedArray,
  type RawPixelFrame,
  type StreamingH5File,
  type VideoBackend,
  type VideoFrame,
} from "@talmolab/sleap-io.js";

/** PyQt's `input_format` values (the radio-button labels, verbatim). */
export type Hdf5InputFormat = "channels_first" | "channels_last";

/** PyQt's order; the first one is selected by default (`importvideos.py`). */
export const HDF5_INPUT_FORMATS: readonly Hdf5InputFormat[] = [
  "channels_first",
  "channels_last",
];

/**
 * The slice of {@link StreamingH5File} the dataset search needs. Mind the
 * worker's semantics: `getKeys` returns `[]` for a DATASET (it never throws),
 * and `getDatasetMeta` on a GROUP resolves with an undefined `shape`. So "is
 * this a dataset?" must be asked of `getDatasetMeta`, not `getKeys`.
 */
export interface Hdf5Tree {
  keys(): string[];
  getKeys(path: string): Promise<string[]>;
  getDatasetMeta(
    path: string
  ): Promise<{ shape?: number[] | null; dtype?: string } | null | undefined>;
}

/** `"/box"` → `"box"`: the reader resolves paths from the root either way. */
function h5Path(dataset: string): string {
  return dataset.replace(/^\/+/, "");
}

/**
 * Every rank-4 dataset in the file, depth-first, as `"/group/name"` — PyQt's
 * `_find_h5_datasets`, which populates the dataset menu. A SLEAP package's
 * `video0/video` (1-D encoded frames) is not rank-4, so it is not listed.
 */
export async function findRank4Datasets(h5: Hdf5Tree): Promise<string[]> {
  const out: string[] = [];
  async function walk(prefix: string, names: string[]): Promise<void> {
    for (const name of names) {
      const path = `${prefix}/${name}`;
      let shape: number[] | null | undefined;
      try {
        shape = (await h5.getDatasetMeta(h5Path(path)))?.shape;
      } catch {
        shape = undefined; // not a dataset (or unreadable)
      }
      if (Array.isArray(shape)) {
        if (shape.length === 4) out.push(path);
        continue;
      }
      // A group: walk into it (PyQt recurses into every h5py Group).
      let children: string[] = [];
      try {
        children = await h5.getKeys(h5Path(path));
      } catch {
        children = []; /* unreadable: skip, as PyQt's try/except does */
      }
      await walk(path, children);
    }
  }
  await walk("", h5.keys());
  return out;
}

/**
 * `[frames, H, W, C]` from a stored shape read in `format`, exactly as Python
 * sleap-io's `HDF5Video` does (what PyQt and sleap-nn use): channels_first is
 * stored `(frames, C, W, H)` and each frame is `np.transpose(img, (2, 1, 0))`,
 * so a stored `(N, 3, 64, 96)` reads as `(N, 96, 64, 3)`.
 */
export function frameShapeFor(
  stored: readonly number[],
  format: Hdf5InputFormat
): [number, number, number, number] {
  const [n, a, b, c] = stored as [number, number, number, number];
  return format === "channels_first" ? [n, c, b, a] : [n, a, b, c];
}

/**
 * One frame's pixels as RGBA bytes for a `height` x `width` frame (the
 * {@link frameShapeFor} sizes). channels_last data is `(H, W, C)`;
 * channels_first data is the stored `(C, W, H)` block, read through Python's
 * `(2, 1, 0)` transpose: frame pixel (y, x, c) = stored [c, x, y].
 * 1 channel → gray, 3 → RGB, 4 → RGBA; values outside 0–255 are clamped
 * (8-bit data only: the backend maps deeper data with a display range first).
 */
export function rawFrameToRgba(
  data: ArrayLike<number>,
  height: number,
  width: number,
  channels: number,
  format: Hdf5InputFormat
): Uint8ClampedArray {
  const n = height * width;
  const rgba = new Uint8ClampedArray(n * 4);
  const at =
    format === "channels_first"
      ? (px: number, ch: number) =>
          data[ch * n + (px % width) * height + Math.floor(px / width)] ?? 0
      : (px: number, ch: number) => data[px * channels + ch] ?? 0;
  for (let px = 0; px < n; px++) {
    const o = px * 4;
    if (channels === 1) {
      const g = at(px, 0);
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = 255;
    } else {
      rgba[o] = at(px, 0);
      rgba[o + 1] = at(px, 1);
      rgba[o + 2] = at(px, 2);
      rgba[o + 3] = channels >= 4 ? at(px, 3) : 255;
    }
  }
  return rgba;
}

/** The {@link PixelDtype} of a typed array, or null for anything else. */
export function dtypeOfArray(a: unknown): PixelDtype | null {
  if (a instanceof Uint8Array || a instanceof Uint8ClampedArray) return "uint8";
  if (a instanceof Uint16Array) return "uint16";
  if (a instanceof Int16Array) return "int16";
  if (a instanceof Int8Array) return "int8";
  if (a instanceof Uint32Array) return "uint32";
  if (a instanceof Int32Array) return "int32";
  if (a instanceof Float32Array) return "float32";
  if (a instanceof Float64Array) return "float64";
  return null;
}

/**
 * One frame's slice as a native {@link RawPixelFrame}: channel-interleaved
 * (HWC), keeping the stored sample type (a non-typed or 64-bit-integer slice
 * becomes float64). channels_first data is read through Python's `(2, 1, 0)`
 * transpose, as in {@link rawFrameToRgba}. Pure.
 */
export function sliceToRawFrame(
  data: ArrayLike<number | bigint>,
  height: number,
  width: number,
  channels: number,
  format: Hdf5InputFormat
): RawPixelFrame {
  const n = height * width;
  let dtype = dtypeOfArray(data);
  let src: PixelTypedArray;
  if (dtype) {
    src = (data instanceof Uint8ClampedArray
      ? new Uint8Array(data.buffer, data.byteOffset, data.length)
      : data) as PixelTypedArray;
  } else {
    dtype = "float64";
    src = Float64Array.from(data as ArrayLike<number>, (v) => Number(v));
  }
  let out: PixelTypedArray = src;
  if (format === "channels_first") {
    const Ctor = src.constructor as new (len: number) => PixelTypedArray;
    out = new Ctor(n * channels);
    for (let px = 0; px < n; px++) {
      const x = px % width;
      const y = Math.floor(px / width);
      for (let c = 0; c < channels; c++) {
        out[px * channels + c] = src[c * n + x * height + y]!;
      }
    }
  }
  const { min, max } = pixelMinMax(out);
  return { data: out, width, height, channels, dtype, min, max };
}

/** A video backend over a raw rank-4 HDF5 dataset. */
export class RawHdf5VideoBackend implements VideoBackend {
  filename: string;
  dataset: string;
  shape: [number, number, number, number];
  fps?: number;
  /** PyQt's `input_format`; persisted into `backendMetadata.input_format`. */
  readonly inputFormat: Hdf5InputFormat;
  private readonly h5: StreamingH5File;
  private _dtype: PixelDtype | undefined;
  private lastRaw: { index: number; frame: RawPixelFrame } | null = null;
  private explicitRange: [number, number] | null = null;
  private autoRange: [number, number] | null = null;
  private autoRangePromise: Promise<[number, number]> | null = null;

  constructor(options: {
    filename: string;
    h5file: StreamingH5File;
    dataset: string;
    /** The dataset's stored shape (as `getDatasetMeta` reports it). */
    storedShape: readonly number[];
    inputFormat: Hdf5InputFormat;
    fps?: number;
  }) {
    this.filename = options.filename;
    this.h5 = options.h5file;
    this.dataset = options.dataset;
    this.inputFormat = options.inputFormat;
    this.shape = frameShapeFor(options.storedShape, options.inputFormat);
    this.fps = options.fps;
  }

  /**
   * Native sample type, known after the first frame read (the dataset's own
   * type: `"uint16"` for a 16-bit movie). `undefined` before that.
   */
  get dtype(): PixelDtype | undefined {
    return this._dtype;
  }

  /**
   * One frame in native units (HWC), with min/max. The caller's own copy. The
   * last frame read is kept, so `getFrame` followed by `getRawFrame` reads the
   * slice once.
   */
  async getRawFrame(
    frameIndex: number,
    opts?: GetRawFrameOptions
  ): Promise<RawPixelFrame | null> {
    const frame = await this.readRaw(frameIndex, opts);
    return frame && { ...frame, data: frame.data.slice() };
  }

  /** {@link getRawFrame} without the copy: the kept frame itself, not to be changed. */
  private async readRaw(
    frameIndex: number,
    opts?: GetRawFrameOptions
  ): Promise<RawPixelFrame | null> {
    const [frames, height, width, channels] = this.shape;
    if (frameIndex < 0 || frameIndex >= frames) return null;
    if (opts?.signal?.aborted) return null;
    if (this.lastRaw?.index === frameIndex) return this.lastRaw.frame;
    const { value } = await this.h5.getDatasetValue(h5Path(this.dataset), [
      [frameIndex, frameIndex + 1],
      [],
      [],
      [],
    ]);
    if (!value || typeof (value as ArrayLike<number>).length !== "number") {
      return null;
    }
    const frame = sliceToRawFrame(
      value as ArrayLike<number>,
      height,
      width,
      channels,
      this.inputFormat
    );
    this._dtype ??= frame.dtype;
    this.lastRaw = { index: frameIndex, frame };
    return frame;
  }

  /**
   * The `[min, max]` that {@link getFrame} maps to 0..255 for a deeper-than-8-bit
   * movie: an explicitly set range, else one estimated ONCE from the first,
   * middle and last frames (so frames don't flicker). `null` until known; 8-bit
   * movies are shown as stored.
   */
  get displayRange(): [number, number] | null {
    if (this.explicitRange) return [...this.explicitRange];
    if (this._dtype === "uint8") return [0, 255];
    return this.autoRange ? [...this.autoRange] : null;
  }

  set displayRange(range: [number, number] | null) {
    this.explicitRange = range ? [range[0], range[1]] : null;
  }

  /** The display range in effect, estimating the automatic one if needed. */
  async getDisplayRange(): Promise<[number, number]> {
    const current = this.displayRange;
    if (current) return current;
    if (!this.autoRangePromise) {
      this.autoRangePromise = (async () => {
        const n = this.shape[0];
        const picks = [...new Set([0, Math.floor((n - 1) / 2), n - 1])].filter(
          (i) => i >= 0 && i < n
        );
        let lo = Infinity;
        let hi = -Infinity;
        for (const i of picks) {
          const raw = await this.readRaw(i);
          if (!raw || Number.isNaN(raw.min)) continue;
          lo = Math.min(lo, raw.min);
          hi = Math.max(hi, raw.max);
        }
        const range: [number, number] = !Number.isFinite(lo)
          ? [0, 1]
          : hi > lo
            ? [lo, hi]
            : [lo, lo + 1];
        this.autoRange = range;
        return range;
      })();
      this.autoRangePromise.catch(() => {
        this.autoRangePromise = null;
      });
    }
    return this.autoRangePromise;
  }

  async getFrame(frameIndex: number): Promise<VideoFrame | null> {
    const raw = await this.readRaw(frameIndex);
    if (!raw) return null;
    const { width, height, channels } = raw;
    let rgba: Uint8ClampedArray;
    if (raw.dtype === "uint8") {
      // 8-bit: shown as stored (alpha kept for 4 channels), as always.
      rgba = rawFrameToRgba(raw.data, height, width, channels, "channels_last");
    } else {
      // Deeper data: one display range for the whole movie (not a clamp at
      // 255, which rendered a 16-bit movie white).
      const range = await this.getDisplayRange();
      rgba = rawToRgba(raw, range, { rgb: channels >= 3 });
    }
    return new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, width, height);
  }

  close(): void {
    // The container is shared per path (see hdf5VideoSource's openContainers).
  }
}
