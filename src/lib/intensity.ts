/**
 * Intensity window, gamma, invert and colormap for the video display — in the
 * video's NATIVE units (uint16 counts, float values), not just 0-255.
 *
 * Everything that turns a pixel value into a displayed color is composed into
 * ONE lookup table and applied in a single pass ({@link applyAdjustRaw} for
 * native frames from `Video.getRawFrame`, {@link applyAdjustRgba} for 8-bit
 * RGBA frames). {@link AdjustedFrameCache} keeps the adjusted frame keyed on
 * (frame version, window, gamma, invert, colormap), so pan/zoom/resize redraws
 * only blit it; it is recomputed only when the frame or an adjustment changes.
 *
 * The mapping, for a value `v` with window `[lo, hi]`:
 *   t = clamp((v - lo) / (hi - lo), 0, 1)     (hi <= lo: t = v > lo ? 1 : 0)
 *   t = t ** gamma                             (gamma < 1 brightens)
 *   t = invert ? 1 - t : t
 *   level = round(t * 255);  color = colormap[level] (gray when none)
 * NaN (float data) is drawn black. Pure (no DOM), so it is unit-tested.
 */

import type { PixelDtype, RawPixelFrame } from "@talmolab/sleap-io.js";
import { COLORMAPS } from "@/lib/colormaps";

/** An intensity window `[min, max]` in native units. */
export type IntensityWindow = [number, number];

/** Everything that maps a value to a displayed color. */
export interface DisplayAdjust {
  lo: number;
  hi: number;
  gamma: number;
  invert: boolean;
  /** A key of {@link COLORMAPS} ("grayscale" = none). */
  colormap: string;
}

/** The 8-bit window: what an unadjusted 8-bit frame shows. */
export const WINDOW_8BIT: IntensityWindow = [0, 255];

/** True for float sample types (fractional windows, quantized lookup). */
export function isFloatDtype(dtype: PixelDtype | null | undefined): boolean {
  return dtype === "float32" || dtype === "float64";
}

/** True when the lookup is indexed by value directly (≤ 16-bit integers). */
function directLookup(dtype: PixelDtype): { size: number; offset: number } | null {
  switch (dtype) {
    case "uint8":
      return { size: 256, offset: 0 };
    case "int8":
      return { size: 256, offset: 128 };
    case "uint16":
      return { size: 65536, offset: 0 };
    case "int16":
      return { size: 65536, offset: 32768 };
    default:
      return null;
  }
}

/** Entries of the quantized lookup for float / 32-bit integer data. */
export const QUANTIZED_LUT_SIZE = 4096;

/**
 * Display level (0-255) of value `v` under `adj` (the module's mapping); the
 * reference the lookup tables are built from. NaN → 0. Pure.
 */
export function displayLevel(v: number, adj: Pick<DisplayAdjust, "lo" | "hi" | "gamma" | "invert">): number {
  if (Number.isNaN(v)) return 0;
  const span = adj.hi - adj.lo;
  let t = span > 0 ? (v - adj.lo) / span : v > adj.lo ? 1 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  if (adj.gamma !== 1 && adj.gamma > 0) t = t ** adj.gamma;
  if (adj.invert) t = 1 - t;
  return Math.round(t * 255);
}

/** Pack an opaque RGB color as a little-endian RGBA Uint32 (canvas byte order). */
export function packRgba(r: number, g: number, b: number): number {
  return ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

/** Packed colors of the 256 display levels under `colormap` (gray when none). */
export function levelColors(colormap: string): Uint32Array {
  const cmap = COLORMAPS[colormap] ?? null;
  const out = new Uint32Array(256);
  for (let l = 0; l < 256; l++) {
    const c = cmap ? cmap[l]! : null;
    out[l] = c ? packRgba(c[0], c[1], c[2]) : packRgba(l, l, l);
  }
  return out;
}

/** A composed lookup table for one dtype + adjustment. */
export interface DisplayLut {
  /** Level (0-255) per lookup index. */
  levels: Uint8Array;
  /** Packed color per lookup index (level → colormap). */
  colors: Uint32Array;
  /** Value → index: `direct` (value + offset) or `quantized` over the window. */
  mode: "direct" | "quantized";
  offset: number;
}

/**
 * Compose window + gamma + invert + colormap into one table for `dtype`.
 * ≤16-bit integers index by value (256 / 65536 entries); float and 32-bit
 * integers index a {@link QUANTIZED_LUT_SIZE}-entry table spanning the window
 * (values outside clamp to its ends). Pure.
 */
export function buildDisplayLut(dtype: PixelDtype, adj: DisplayAdjust): DisplayLut {
  const colorOf = levelColors(adj.colormap);
  const direct = directLookup(dtype);
  if (direct) {
    const levels = new Uint8Array(direct.size);
    const colors = new Uint32Array(direct.size);
    for (let k = 0; k < direct.size; k++) {
      const l = displayLevel(k - direct.offset, adj);
      levels[k] = l;
      colors[k] = colorOf[l]!;
    }
    return { levels, colors, mode: "direct", offset: direct.offset };
  }
  const n = adj.hi > adj.lo ? QUANTIZED_LUT_SIZE : 2;
  const levels = new Uint8Array(n);
  const colors = new Uint32Array(n);
  for (let k = 0; k < n; k++) {
    // Index k stands for the value at fraction k/(n-1) of the window (n = 2 for
    // a degenerate window: below/at lo vs above it).
    const v = n === 2 ? (k === 0 ? adj.lo : adj.lo + 1) : adj.lo + ((adj.hi - adj.lo) * k) / (n - 1);
    const l = displayLevel(n === 2 ? (k === 0 ? adj.lo : Infinity) : v, adj);
    levels[k] = l;
    colors[k] = colorOf[l]!;
  }
  return { levels, colors, mode: "quantized", offset: 0 };
}

/** Quantized index of `v` in a window lookup of `n` entries. */
function quantIndex(v: number, lo: number, scale: number, n: number, degenerate: boolean): number {
  if (degenerate) return v > lo ? 1 : 0;
  const x = (v - lo) * scale + 0.5;
  return x <= 0 ? 0 : x >= n ? n - 1 : x | 0;
}

/** Integer luma of an RGB triple: round(0.299 r + 0.587 g + 0.114 b). */
export function luma(r: number, g: number, b: number): number {
  return (r * 19595 + g * 38470 + b * 7471 + 32768) >> 16;
}

/**
 * Native frame → adjusted RGBA in one pass. Gray (1 channel, or channel 0 of
 * 2) uses the composed color table directly; RGB(A) maps each channel through
 * the level table, then (with a colormap) colors the luma. Pure.
 */
export function applyAdjustRaw(
  raw: Pick<RawPixelFrame, "data" | "width" | "height" | "channels" | "dtype">,
  lut: DisplayLut,
  adj: Pick<DisplayAdjust, "lo" | "hi" | "colormap">,
  out?: Uint8ClampedArray
): Uint8ClampedArray<ArrayBuffer> {
  const n = raw.width * raw.height;
  const rgba = (out && out.length === n * 4 ? out : new Uint8ClampedArray(n * 4)) as Uint8ClampedArray<ArrayBuffer>;
  const out32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const data = raw.data;
  const ch = raw.channels;
  const { levels, colors, offset } = lut;
  const black = packRgba(0, 0, 0);
  const rgb = ch >= 3;
  const cmapColors = rgb && (COLORMAPS[adj.colormap] ?? null) ? levelColors(adj.colormap) : null;

  if (lut.mode === "direct") {
    if (!rgb) {
      for (let i = 0, j = 0; i < n; i++, j += ch) out32[i] = colors[data[j]! + offset]!;
    } else if (cmapColors) {
      for (let i = 0, j = 0; i < n; i++, j += ch) {
        const r = levels[data[j]! + offset]!;
        const g = levels[data[j + 1]! + offset]!;
        const b = levels[data[j + 2]! + offset]!;
        out32[i] = cmapColors[luma(r, g, b)]!;
      }
    } else {
      for (let i = 0, j = 0, o = 0; i < n; i++, j += ch, o += 4) {
        rgba[o] = levels[data[j]! + offset]!;
        rgba[o + 1] = levels[data[j + 1]! + offset]!;
        rgba[o + 2] = levels[data[j + 2]! + offset]!;
        rgba[o + 3] = 255;
      }
    }
    return rgba;
  }

  const size = levels.length;
  const degenerate = size === 2 && !(adj.hi > adj.lo);
  const lo = adj.lo;
  const scale = adj.hi > adj.lo ? (size - 1) / (adj.hi - adj.lo) : 0;
  if (!rgb) {
    for (let i = 0, j = 0; i < n; i++, j += ch) {
      const v = data[j]!;
      out32[i] = v !== v ? black : colors[quantIndex(v, lo, scale, size, degenerate)]!;
    }
  } else {
    for (let i = 0, j = 0, o = 0; i < n; i++, j += ch, o += 4) {
      const vr = data[j]!;
      const vg = data[j + 1]!;
      const vb = data[j + 2]!;
      const r = vr !== vr ? 0 : levels[quantIndex(vr, lo, scale, size, degenerate)]!;
      const g = vg !== vg ? 0 : levels[quantIndex(vg, lo, scale, size, degenerate)]!;
      const b = vb !== vb ? 0 : levels[quantIndex(vb, lo, scale, size, degenerate)]!;
      if (cmapColors) {
        out32[i] = cmapColors[luma(r, g, b)]!;
      } else {
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = 255;
      }
    }
  }
  return rgba;
}

/**
 * 8-bit RGBA frame → adjusted RGBA in one pass: each channel through the
 * (uint8) level table; with a colormap, the luma of the adjusted pixel picks
 * the color (the viewer's long-standing behavior). Alpha is kept. Pure.
 */
export function applyAdjustRgba(
  src: Uint8ClampedArray | Uint8Array,
  lut: DisplayLut,
  colormap: string,
  out?: Uint8ClampedArray
): Uint8ClampedArray<ArrayBuffer> {
  const len = src.length;
  const rgba = (out && out.length === len ? out : new Uint8ClampedArray(len)) as Uint8ClampedArray<ArrayBuffer>;
  const levels = lut.levels;
  const cmap = COLORMAPS[colormap] ?? null;
  if (cmap) {
    const colors = levelColors(colormap);
    const out32 = new Uint32Array(rgba.buffer, rgba.byteOffset, len >> 2);
    for (let i = 0, p = 0; p < len; i++, p += 4) {
      out32[i] = colors[luma(levels[src[p]!]!, levels[src[p + 1]!]!, levels[src[p + 2]!]!)]!;
    }
    // Keep the source alpha (colors are packed opaque).
    for (let p = 3; p < len; p += 4) rgba[p] = src[p]!;
  } else {
    for (let p = 0; p < len; p += 4) {
      rgba[p] = levels[src[p]!]!;
      rgba[p + 1] = levels[src[p + 1]!]!;
      rgba[p + 2] = levels[src[p + 2]!]!;
      rgba[p + 3] = src[p + 3]!;
    }
  }
  return rgba;
}

/** True when `adj` would draw the frame exactly as it came (nothing to do). */
export function isIdentityAdjust(adj: DisplayAdjust, base: IntensityWindow): boolean {
  return (
    adj.lo === base[0] &&
    adj.hi === base[1] &&
    adj.gamma === 1 &&
    !adj.invert &&
    !(COLORMAPS[adj.colormap] ?? null)
  );
}

// ---------------------------------------------------------------------------
// Histogram + auto contrast

/** A histogram of one frame over `[lo, hi]` (native units). */
export interface FrameHistogram {
  counts: Uint32Array;
  lo: number;
  hi: number;
  /** Integer data: bins cover whole values (`[lo, hi]` inclusive). */
  integer: boolean;
}

/** Width of the value range a histogram's bins cover. */
function histSpan(h: Pick<FrameHistogram, "lo" | "hi" | "integer">): number {
  const span = h.hi - h.lo + (h.integer ? 1 : 0);
  return span > 0 ? span : 1;
}

/** Native value where bin `i` starts. */
export function binStart(h: FrameHistogram, i: number): number {
  return h.lo + (i * histSpan(h)) / h.counts.length;
}

/**
 * Histogram of a native frame over `[lo, hi]` with `bins` bins (gray: channel
 * 0; RGB(A): the three color channels). Integer data bins whole values, so an
 * 8-bit frame over [0, 255] with 256 bins counts each value in its own bin.
 * Values outside the range land in the end bins; NaN is skipped. Pure.
 */
export function computeHistogram(
  raw: Pick<RawPixelFrame, "data" | "channels" | "dtype">,
  lo: number,
  hi: number,
  bins = 256
): FrameHistogram {
  const integer = !isFloatDtype(raw.dtype);
  const h: FrameHistogram = { counts: new Uint32Array(bins), lo, hi, integer };
  const scale = bins / histSpan(h);
  const counts = h.counts;
  const data = raw.data;
  const ch = raw.channels;
  const use = ch >= 3 ? 3 : 1;
  for (let j = 0; j < data.length; j += ch) {
    for (let c = 0; c < use; c++) {
      const v = data[j + c]!;
      if (v !== v) continue;
      let b = Math.floor((v - lo) * scale);
      b = b < 0 ? 0 : b >= bins ? bins - 1 : b;
      counts[b]!++;
    }
  }
  return h;
}

/**
 * Histogram of an 8-bit RGBA frame (its green channel, as the viewer always
 * showed), 256 bins over [0, 255]. Pure.
 */
export function histogramFromRgba(rgba: Uint8ClampedArray | Uint8Array): FrameHistogram {
  const counts = new Uint32Array(256);
  for (let i = 1; i < rgba.length; i += 4) counts[rgba[i]!]!++;
  return { counts, lo: 0, hi: 255, integer: true };
}

/** ImageJ's default "Auto": saturate 0.35% of pixels at each end. */
export const AUTO_SATURATION = 0.0035;

/**
 * Percentile auto-contrast from a histogram: the window that leaves
 * `saturation` of the counted pixels below its min and the same fraction
 * above its max (bin precision). Falls back to the histogram's range when the
 * data is flat. Pure.
 */
export function autoContrastWindow(h: FrameHistogram, saturation = AUTO_SATURATION): IntensityWindow {
  const counts = h.counts;
  const bins = counts.length;
  let total = 0;
  for (let i = 0; i < bins; i++) total += counts[i]!;
  if (total === 0) return [h.lo, h.hi];
  const limit = total * saturation;
  let acc = 0;
  let first = 0;
  for (; first < bins; first++) {
    acc += counts[first]!;
    if (acc > limit) break;
  }
  acc = 0;
  let last = bins - 1;
  for (; last >= 0; last--) {
    acc += counts[last]!;
    if (acc > limit) break;
  }
  if (last < first) return [h.lo, h.hi];
  const lo = binStart(h, first);
  const end = binStart(h, last + 1);
  let hi = h.integer ? Math.ceil(end) - 1 : end;
  let low = h.integer ? Math.floor(lo) : lo;
  if (!(hi > low)) {
    low = h.lo;
    hi = h.hi > h.lo ? h.hi : h.lo + 1;
  }
  return [low, hi];
}

// ---------------------------------------------------------------------------
// Per-video defaults

/** What the display needs to know about the current video's pixels. */
export interface IntensityInfo {
  dtype: PixelDtype;
  /** The window the video shows untouched (8-bit: [0, 255]; deep: auto range). */
  defaultWindow: IntensityWindow;
}

function validWindow(r: unknown): r is IntensityWindow {
  return (
    Array.isArray(r) &&
    r.length === 2 &&
    Number.isFinite(r[0]) &&
    Number.isFinite(r[1]) &&
    (r[1] as number) > (r[0] as number)
  );
}

/**
 * A deep video's default window: the display range its backend maps to 8 bits
 * for `getFrame` (TIFF: an auto range estimated once from a few frames; image
 * sequences: frame 0's range; raw HDF5: like TIFF), found through any
 * crop/grayscale wrappers — so the untouched window shows exactly what the
 * decoded frame shows. Falls back to `raw`'s min/max, then [0, 255].
 */
export async function defaultIntensityWindow(
  backend: unknown,
  raw: Pick<RawPixelFrame, "min" | "max"> | null
): Promise<IntensityWindow> {
  type RangeBackend = {
    inner?: unknown;
    getDisplayRange?: () => Promise<unknown>;
    displayRange?: unknown;
  };
  let cur = backend as RangeBackend | null | undefined;
  for (let depth = 0; cur && depth < 4; depth++) {
    if (typeof cur.getDisplayRange === "function") {
      try {
        const r = await cur.getDisplayRange();
        if (validWindow(r)) return [r[0], r[1]];
      } catch {
        /* fall through */
      }
    }
    if (validWindow(cur.displayRange)) return [cur.displayRange[0], cur.displayRange[1]];
    cur = cur.inner as RangeBackend | null | undefined;
  }
  if (raw && Number.isFinite(raw.min) && Number.isFinite(raw.max)) {
    return [raw.min, raw.max > raw.min ? raw.max : raw.min + 1];
  }
  return [...WINDOW_8BIT];
}

/**
 * True when a backend shows its native values inverted: a TIFF stack stored
 * white-is-zero (MinIsWhite), found through any crop/grayscale wrappers. The
 * native pixels are not inverted, so the display has to be, or adjusting the
 * window would flip black and white.
 */
export function isShownInverted(backend: unknown): boolean {
  type Wrapped = { inner?: unknown; invert?: unknown };
  let cur = backend as Wrapped | null | undefined;
  for (let depth = 0; cur && depth < 4; depth++) {
    if (cur.invert === true) return true;
    cur = cur.inner as Wrapped | null | undefined;
  }
  return false;
}

/**
 * The window to use after switching videos. 8-bit → 8-bit keeps the current
 * window (the viewer's long-standing global behavior); any change of dtype, or
 * of a deep video's native domain (its default window), resets to the new
 * video's default instead of carrying an out-of-domain range over. Pure.
 */
export function windowOnVideoSwitch(
  prev: IntensityInfo | null,
  next: IntensityInfo,
  current: IntensityWindow
): IntensityWindow {
  if (!prev) return next.dtype === "uint8" ? current : [...next.defaultWindow];
  if (prev.dtype === next.dtype) {
    if (next.dtype === "uint8") return current;
    const same =
      prev.defaultWindow[0] === next.defaultWindow[0] &&
      prev.defaultWindow[1] === next.defaultWindow[1];
    if (same) return current;
  }
  return [...next.defaultWindow];
}

/**
 * The histogram axis: the frame's data range joined with the default window
 * and the current window (so every handle is on the axis). Pure.
 */
export function intensityAxis(
  hist: Pick<FrameHistogram, "lo" | "hi"> | null,
  defaultWindow: IntensityWindow,
  window: IntensityWindow
): IntensityWindow {
  const lo = Math.min(hist?.lo ?? defaultWindow[0], defaultWindow[0], window[0]);
  const hi = Math.max(hist?.hi ?? defaultWindow[1], defaultWindow[1], window[1]);
  return [lo, hi > lo ? hi : lo + 1];
}

/** Input step for min/max in this dtype over an axis span (floats: ~1/1000). */
export function intensityStep(dtype: PixelDtype, span: number): number {
  if (!isFloatDtype(dtype)) return 1;
  if (!(span > 0)) return 0.001;
  const raw = span / 1000;
  return 10 ** Math.floor(Math.log10(raw));
}

/** A value rounded for display/input at `step` precision. */
export function roundToStep(v: number, step: number): number {
  if (step >= 1) return Math.round(v);
  const digits = Math.max(0, Math.min(10, -Math.floor(Math.log10(step))));
  return Number(v.toFixed(digits));
}

/**
 * The frame's native data range joined with the default window: where its
 * histogram is computed. Pure.
 */
export function histogramRange(
  raw: Pick<RawPixelFrame, "min" | "max">,
  defaultWindow: IntensityWindow
): IntensityWindow {
  const lo = Number.isFinite(raw.min) ? Math.min(raw.min, defaultWindow[0]) : defaultWindow[0];
  const hi = Number.isFinite(raw.max) ? Math.max(raw.max, defaultWindow[1]) : defaultWindow[1];
  return [lo, hi > lo ? hi : lo + 1];
}

// ---------------------------------------------------------------------------
// Adjusted-frame cache

/** The current frame, as the cache sees it. */
export interface AdjustSource {
  /** Changes whenever the shown frame changes (e.g. the bitmap version). */
  version: number;
  width: number;
  height: number;
  /** Native pixels (deep videos), if any. */
  raw?: RawPixelFrame | null;
  /** 8-bit RGBA pixels, read lazily (only when needed, once per version). */
  rgba?: () => Uint8ClampedArray | null;
}

/**
 * Holds the adjusted frame for the last (frame version, adjustment) and the
 * composed lookup table for the last (dtype, adjustment). `get` returns the
 * cached result when neither changed — so a pan/zoom/resize redraw is a plain
 * blit — and recomputes in one pass otherwise. `toCanvas` turns RGBA into
 * whatever the caller draws (an OffscreenCanvas in the viewer; anything in
 * tests), reusing the previous one when it can.
 */
export class AdjustedFrameCache<C> {
  /** How many times the adjusted frame was recomputed (for tests / perf). */
  recomputes = 0;
  private key: string | null = null;
  private result: C | null = null;
  private lutKey: string | null = null;
  private lut: DisplayLut | null = null;
  private buffer: Uint8ClampedArray | null = null;

  constructor(
    private readonly toCanvas: (
      rgba: Uint8ClampedArray<ArrayBuffer>,
      width: number,
      height: number,
      previous: C | null
    ) => C
  ) {}

  /** Drop everything (e.g. on video switch). */
  clear(): void {
    this.key = null;
    this.result = null;
    this.buffer = null;
  }

  /** The adjusted frame for `src` under `adj`, or null without pixels. */
  get(src: AdjustSource, adj: DisplayAdjust): C | null {
    const dtype: PixelDtype = src.raw?.dtype ?? "uint8";
    const adjKey = `${adj.lo}|${adj.hi}|${adj.gamma}|${adj.invert ? 1 : 0}|${adj.colormap}`;
    const key = `${src.version}|${dtype}|${adjKey}`;
    if (key === this.key && this.result) return this.result;
    const lutKey = `${dtype}|${adjKey}`;
    if (lutKey !== this.lutKey || !this.lut) {
      this.lut = buildDisplayLut(dtype, adj);
      this.lutKey = lutKey;
    }
    let rgba: Uint8ClampedArray<ArrayBuffer> | null = null;
    const reuse = this.buffer ?? undefined;
    if (src.raw) {
      rgba = applyAdjustRaw(src.raw, this.lut, adj, reuse);
    } else {
      const px = src.rgba?.() ?? null;
      if (px) rgba = applyAdjustRgba(px, this.lut, adj.colormap, reuse);
    }
    if (!rgba) return null;
    this.buffer = rgba;
    this.result = this.toCanvas(rgba, src.width, src.height, this.result);
    this.key = key;
    this.recomputes++;
    return this.result;
  }
}
