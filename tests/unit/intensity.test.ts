/**
 * The intensity window in native units (`src/lib/intensity.ts`): the composed
 * lookup (window → gamma → invert → colormap) against hand-computed values,
 * native-range histograms (uint16, float32), percentile Auto, the cache that
 * keeps pan/zoom from recomputing, the reset on switching to a video with a
 * different native domain, and the raw HDF5 backend no longer saturating
 * 16-bit movies.
 */

import { describe, it, expect } from "../bun-test";
import path from "node:path";
import fs from "node:fs";
import { GrayscaleVideoBackend, TiffVideoBackend, type RawPixelFrame } from "@talmolab/sleap-io.js";
import {
  AdjustedFrameCache,
  WINDOW_8BIT,
  applyAdjustRaw,
  applyAdjustRgba,
  autoContrastWindow,
  binStart,
  buildDisplayLut,
  computeHistogram,
  defaultIntensityWindow,
  displayLevel,
  histogramFromRgba,
  histogramRange,
  intensityAxis,
  intensityStep,
  isIdentityAdjust,
  levelColors,
  luma,
  packRgba,
  roundToStep,
  windowOnVideoSwitch,
  type DisplayAdjust,
} from "@/lib/intensity";
import { COLORMAPS } from "@/lib/colormaps";
import { RawHdf5VideoBackend, sliceToRawFrame } from "@/lib/rawHdf5Video";
import type { StreamingH5File } from "@talmolab/sleap-io.js";

const adj = (lo: number, hi: number, more: Partial<DisplayAdjust> = {}): DisplayAdjust => ({
  lo,
  hi,
  gamma: 1,
  invert: false,
  colormap: "grayscale",
  ...more,
});

function raw(data: RawPixelFrame["data"], width: number, height: number, channels = 1): RawPixelFrame {
  let min = Infinity;
  let max = -Infinity;
  for (const v of Array.from(data as ArrayLike<number>)) {
    if (Number.isFinite(v)) {
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
  }
  const dtype =
    data instanceof Uint16Array ? "uint16" : data instanceof Float32Array ? "float32" : "uint8";
  return { data, width, height, channels, dtype, min, max };
}

/** RGBA quadruples of an output buffer. */
const px = (rgba: Uint8ClampedArray) =>
  Array.from({ length: rgba.length / 4 }, (_, i) => [...rgba.slice(i * 4, i * 4 + 4)]);

describe("display level (the mapping)", () => {
  it("windows linearly, clamps, rounds", () => {
    const a = adj(1000, 3000);
    expect(displayLevel(1000, a)).toBe(0);
    expect(displayLevel(2000, a)).toBe(128); // 127.5 rounds up
    expect(displayLevel(3000, a)).toBe(255);
    expect(displayLevel(500, a)).toBe(0);
    expect(displayLevel(65535, a)).toBe(255);
  });

  it("applies gamma after the window, then invert", () => {
    expect(displayLevel(2000, adj(1000, 3000, { gamma: 2 }))).toBe(64); // 0.25 * 255 = 63.75
    expect(displayLevel(2000, adj(1000, 3000, { gamma: 2, invert: true }))).toBe(191); // 0.75 * 255
    expect(displayLevel(1000, adj(1000, 3000, { invert: true }))).toBe(255);
  });

  it("thresholds a degenerate window and blacks out NaN", () => {
    expect(displayLevel(5, adj(5, 5))).toBe(0);
    expect(displayLevel(6, adj(5, 5))).toBe(255);
    expect(displayLevel(NaN, adj(0, 1))).toBe(0);
  });
});

describe("composed lookup table", () => {
  it("uint16: one entry per value, gray colors", () => {
    const lut = buildDisplayLut("uint16", adj(1000, 3000));
    expect(lut.mode).toBe("direct");
    expect(lut.levels.length).toBe(65536);
    expect(lut.levels[2000]).toBe(128);
    expect(lut.colors[2000]).toBe(packRgba(128, 128, 128));
  });

  it("composes the colormap last (level → colormap color)", () => {
    const lut = buildDisplayLut("uint16", adj(1000, 3000, { colormap: "viridis" }));
    const c = COLORMAPS.viridis![128]!;
    expect(lut.colors[2000]).toBe(packRgba(c[0], c[1], c[2]));
    expect(levelColors("viridis")[0]).toBe(packRgba(...COLORMAPS.viridis![0]!));
  });

  it("int16 is offset so negative values index the table", () => {
    const lut = buildDisplayLut("int16", adj(-100, 100));
    expect(lut.levels[-100 + lut.offset]).toBe(0);
    expect(lut.levels[0 + lut.offset]).toBe(128);
    expect(lut.levels[100 + lut.offset]).toBe(255);
  });

  it("float32: a quantized table over the window", () => {
    const lut = buildDisplayLut("float32", adj(-1, 1));
    expect(lut.mode).toBe("quantized");
    const out = applyAdjustRaw(raw(new Float32Array([-1, 0, 0.5, 1, 7, NaN]), 6, 1), lut, adj(-1, 1));
    expect(px(out).map((p) => p[0])).toEqual([0, 128, 191, 255, 255, 0]);
    expect(px(out)[5]).toEqual([0, 0, 0, 255]); // NaN → black
  });

  it("applies window + gamma + invert to a uint16 frame in one pass", () => {
    const a = adj(1000, 3000, { gamma: 2, invert: true });
    const out = applyAdjustRaw(raw(new Uint16Array([1000, 2000, 3000, 500]), 2, 2), buildDisplayLut("uint16", a), a);
    expect(px(out)).toEqual([
      [255, 255, 255, 255],
      [191, 191, 191, 255],
      [0, 0, 0, 255],
      [255, 255, 255, 255],
    ]);
  });

  it("RGB native frames: per-channel levels; with a colormap, the luma is colored", () => {
    const a = adj(0, 200);
    const frame = raw(new Uint16Array([0, 100, 200]), 1, 1, 3);
    expect(px(applyAdjustRaw(frame, buildDisplayLut("uint16", a), a))).toEqual([[0, 128, 255, 255]]);
    const m = adj(0, 200, { colormap: "magma" });
    const c = COLORMAPS.magma![luma(0, 128, 255)]!;
    expect(px(applyAdjustRaw(frame, buildDisplayLut("uint16", m), m))).toEqual([[c[0], c[1], c[2], 255]]);
  });

  it("8-bit RGBA frames: same mapping, alpha kept", () => {
    const a = adj(50, 150);
    const src = new Uint8ClampedArray([100, 50, 150, 200, 0, 255, 75, 255]);
    expect(px(applyAdjustRgba(src, buildDisplayLut("uint8", a), "grayscale"))).toEqual([
      [128, 0, 255, 200],
      [0, 255, 64, 255],
    ]);
  });

  it("identity only for the untouched default window, gamma 1, no invert, gray", () => {
    expect(isIdentityAdjust(adj(0, 255), WINDOW_8BIT)).toBe(true);
    expect(isIdentityAdjust(adj(0, 254), WINDOW_8BIT)).toBe(false);
    expect(isIdentityAdjust(adj(0, 255, { gamma: 0.5 }), WINDOW_8BIT)).toBe(false);
    expect(isIdentityAdjust(adj(0, 255, { invert: true }), WINDOW_8BIT)).toBe(false);
    expect(isIdentityAdjust(adj(0, 255, { colormap: "turbo" }), WINDOW_8BIT)).toBe(false);
    expect(isIdentityAdjust(adj(0, 5817), [0, 5817])).toBe(true);
  });
});

describe("native-range histogram", () => {
  it("uint16: integer bins over [lo, hi] inclusive", () => {
    const h = computeHistogram(raw(new Uint16Array([0, 3, 4, 1023, 5000]), 5, 1), 0, 1023);
    expect(h.integer).toBe(true);
    expect(h.counts[0]).toBe(2); // 0 and 3 (bin width 4)
    expect(h.counts[1]).toBe(1); // 4
    expect(h.counts[255]).toBe(2); // 1023, and 5000 clamps into the last bin
    expect(binStart(h, 1)).toBe(4);
  });

  it("float32: fractional bins, NaN skipped", () => {
    const h = computeHistogram(raw(new Float32Array([0, 0.5, 1, NaN]), 4, 1), 0, 1);
    expect(h.integer).toBe(false);
    expect(h.counts[0]).toBe(1);
    expect(h.counts[128]).toBe(1);
    expect(h.counts[255]).toBe(1);
    expect(h.counts.reduce((a, b) => a + b, 0)).toBe(3);
  });

  it("8-bit RGBA: green channel, one bin per value", () => {
    const h = histogramFromRgba(new Uint8ClampedArray([9, 7, 9, 255, 1, 7, 1, 255]));
    expect(h.counts[7]).toBe(2);
    expect([h.lo, h.hi]).toEqual([0, 255]);
  });

  it("covers the frame's data joined with the default window", () => {
    expect(histogramRange({ min: 100, max: 9000 }, [0, 5817])).toEqual([0, 9000]);
    expect(histogramRange({ min: NaN, max: NaN }, [0, 1])).toEqual([0, 1]);
  });

  it("puts both handles on the axis", () => {
    expect(intensityAxis({ lo: 0, hi: 4000 }, [0, 4000], [100, 5000])).toEqual([0, 5000]);
    expect(intensityAxis(null, [0, 255], [0, 255])).toEqual([0, 255]);
  });

  it("uses integer steps for integers and ~1/1000 of the axis for floats", () => {
    expect(intensityStep("uint16", 65535)).toBe(1);
    expect(intensityStep("float32", 2)).toBe(0.001);
    expect(intensityStep("float32", 61.75)).toBe(0.01);
    expect(roundToStep(0.12345, 0.001)).toBe(0.123);
    expect(roundToStep(41.6, 1)).toBe(42);
  });
});

describe("auto contrast (percentile)", () => {
  function hist8(fill: Record<number, number>) {
    const counts = new Uint32Array(256);
    for (const [k, v] of Object.entries(fill)) counts[Number(k)] = v;
    return { counts, lo: 0, hi: 255, integer: true };
  }

  it("saturates 0.35% at each end (8-bit)", () => {
    // 1000 pixels: 2 at 0 and 3 at 255 are under the 3.5-pixel limit.
    const h = hist8({ 0: 2, 1: 10, 100: 935, 254: 50, 255: 3 });
    expect(autoContrastWindow(h)).toEqual([1, 254]);
  });

  it("returns native units for a uint16 histogram", () => {
    const counts = new Uint32Array(256);
    counts[0] = 2;
    counts[1] = 10;
    counts[100] = 935;
    counts[254] = 50;
    counts[255] = 3;
    expect(autoContrastWindow({ counts, lo: 0, hi: 1023, integer: true })).toEqual([4, 1019]);
  });

  it("falls back to the full range for flat data", () => {
    expect(autoContrastWindow(hist8({ 50: 100 }))).toEqual([0, 255]);
    expect(autoContrastWindow(hist8({}))).toEqual([0, 255]);
  });
});

describe("adjusted-frame cache", () => {
  function cache() {
    let made = 0;
    const c = new AdjustedFrameCache<{ id: number; first: number }>((rgba, _w, _h, prev) => ({
      id: prev?.id ?? ++made,
      first: rgba[0]!,
    }));
    return c;
  }
  const frame = raw(new Uint16Array([1000, 2000, 3000, 500]), 2, 2);

  it("a pan/zoom redraw (same frame, same settings) does not recompute", () => {
    const c = cache();
    const src = { version: 1, width: 2, height: 2, raw: frame };
    const a = adj(1000, 3000);
    const first = c.get(src, a);
    expect(c.recomputes).toBe(1);
    for (let i = 0; i < 5; i++) expect(c.get(src, { ...a })).toBe(first);
    expect(c.recomputes).toBe(1);
  });

  it("recomputes when an adjustment or the frame changes, reusing the canvas", () => {
    const c = cache();
    const a = adj(1000, 3000);
    const r1 = c.get({ version: 1, width: 2, height: 2, raw: frame }, a)!;
    const r2 = c.get({ version: 1, width: 2, height: 2, raw: frame }, { ...a, gamma: 2 })!;
    expect(c.recomputes).toBe(2);
    c.get({ version: 2, width: 2, height: 2, raw: frame }, { ...a, gamma: 2 });
    expect(c.recomputes).toBe(3);
    expect(r2.id).toBe(r1.id);
  });

  it("reads 8-bit pixels lazily, once per frame", () => {
    const c = cache();
    let reads = 0;
    const rgba = () => {
      reads++;
      return new Uint8ClampedArray([100, 100, 100, 255]);
    };
    const src = { version: 7, width: 1, height: 1, rgba };
    c.get(src, adj(50, 150));
    c.get(src, adj(50, 150));
    expect(reads).toBe(1);
    expect(c.get(src, adj(0, 200))!.first).toBe(128);
  });
});

describe("per-video defaults", () => {
  const u8 = { dtype: "uint8" as const, defaultWindow: [0, 255] as [number, number] };
  const u16 = { dtype: "uint16" as const, defaultWindow: [0, 5817] as [number, number] };

  it("8-bit → 8-bit keeps the (global) window", () => {
    expect(windowOnVideoSwitch(u8, u8, [10, 200])).toEqual([10, 200]);
    expect(windowOnVideoSwitch(null, u8, [10, 200])).toEqual([10, 200]);
  });

  it("switching to a different dtype resets to that video's default", () => {
    expect(windowOnVideoSwitch(u8, u16, [10, 200])).toEqual([0, 5817]);
    expect(windowOnVideoSwitch(u16, u8, [100, 4000])).toEqual([0, 255]);
    expect(windowOnVideoSwitch(null, u16, [0, 255])).toEqual([0, 5817]);
  });

  it("same deep dtype: keeps the window only for the same native domain", () => {
    expect(windowOnVideoSwitch(u16, u16, [100, 4000])).toEqual([100, 4000]);
    const other = { dtype: "uint16" as const, defaultWindow: [0, 1289] as [number, number] };
    expect(windowOnVideoSwitch(u16, other, [100, 4000])).toEqual([0, 1289]);
  });

  it("a deep video's default is its backend's display range (through wrappers)", async () => {
    const name = "codec_lzw_u16_pred2.tif";
    const file = new File([fs.readFileSync(path.join(import.meta.dir, "..", "fixtures", "tiff", name))], name);
    const tiff = await TiffVideoBackend.create(file, { filename: name });
    expect(await defaultIntensityWindow(tiff, null)).toEqual([0, 5817]);
    const wrapped = GrayscaleVideoBackend.wrap({ inner: tiff, grayscale: true });
    expect(await defaultIntensityWindow(wrapped, null)).toEqual([0, 5817]);
    expect(await defaultIntensityWindow({}, { min: 3, max: 9 })).toEqual([3, 9]);
    expect(await defaultIntensityWindow(null, null)).toEqual([0, 255]);
  });
});

// happy-dom has no ImageData; the backend only needs the constructor shape.
(globalThis as { ImageData?: unknown }).ImageData ??= class {
  constructor(
    public data: Uint8ClampedArray,
    public width: number,
    public height: number
  ) {}
};

describe("raw HDF5 movies keep their bit depth", () => {
  /** A stand-in for the shared HDF5 reader: frame i of a [3, 2, 2, 1] uint16 movie. */
  function fakeH5(frames: number[][]): StreamingH5File {
    return {
      getDatasetValue: async (_p: string, sel: [number, number][]) => ({
        value: Uint16Array.from(frames[sel[0]![0]]!),
      }),
    } as unknown as StreamingH5File;
  }
  const movie = () =>
    new RawHdf5VideoBackend({
      filename: "m.h5",
      h5file: fakeH5([
        [0, 1000, 2000, 4000],
        [10, 20, 30, 40],
        [0, 0, 0, 3000],
      ]),
      dataset: "/box",
      storedShape: [3, 2, 2, 1],
      inputFormat: "channels_last",
    });

  it("reports uint16 and returns native frames", async () => {
    const b = movie();
    const r = await b.getRawFrame(0);
    expect(b.dtype).toBe("uint16");
    expect(r!.data).toBeInstanceOf(Uint16Array);
    expect([r!.min, r!.max]).toEqual([0, 4000]);
  });

  it("hands out copies of the frame it keeps", async () => {
    const b = movie();
    for (let i = 0; i < 2; i++) {
      const r = (await b.getRawFrame(0))!;
      expect([...r.data]).toEqual([0, 1000, 2000, 4000]);
      r.data.fill(7);
    }
    expect(((await b.getFrame(0)) as ImageData).data[12]).toBe(255);
  });

  it("maps 8-bit frames with one stable auto range instead of clamping at 255", async () => {
    const b = movie();
    expect(await b.getDisplayRange()).toEqual([0, 4000]);
    const f = (await b.getFrame(0)) as ImageData;
    // Before: 1000, 2000 and 4000 all rendered 255 (white).
    expect([f.data[0], f.data[4], f.data[8], f.data[12]]).toEqual([0, 64, 128, 255]);
    expect(await defaultIntensityWindow(b, null)).toEqual([0, 4000]);
  });

  it("reads channels_first slices through Python's transpose", () => {
    // stored (C=1, W=2, H=3) block → frame pixel (y, x) = stored[0, x, y]
    const r = sliceToRawFrame(Uint16Array.from([1, 2, 3, 4, 5, 6]), 3, 2, 1, "channels_first");
    expect([...r.data]).toEqual([1, 4, 2, 5, 3, 6]);
    expect(r.dtype).toBe("uint16");
  });
});
