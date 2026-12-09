/**
 * A 16-bit TIFF stored white-is-zero (MinIsWhite) is shown inverted. Its native
 * pixels are not inverted, so the intensity window has to invert them too:
 * otherwise touching the window flipped black and white.
 */
import { describe, it, expect } from "../bun-test";
import { GrayscaleVideoBackend, ImageVideoBackend, TiffVideoBackend, Video } from "@talmolab/sleap-io.js";
import { applyAdjustRaw, buildDisplayLut, defaultIntensityWindow, isShownInverted } from "@/lib/intensity";
import { NativeFrameReader } from "@/lib/nativeFrames";
import { tinyTiff } from "./helpers/tinyTiff";

const data = Uint16Array.from({ length: 48 }, (_, i) => 100 + i * 37);
const open = (photometric: 0 | 1) =>
  TiffVideoBackend.create(
    new File([tinyTiff({ width: 8, height: 6, data, photometric })], "stack.tif")
  );

describe("isShownInverted", () => {
  it("is true for a MinIsWhite stack, through wrappers too, and false otherwise", async () => {
    const white = await open(0);
    expect(isShownInverted(white)).toBe(true);
    expect(isShownInverted({ inner: { inner: white } })).toBe(true);
    expect(isShownInverted(await open(1))).toBe(false);
    expect(isShownInverted(null)).toBe(false);
  });

  it("makes the untouched window draw what the decoded frame shows", async () => {
    for (const photometric of [0, 1] as const) {
      const backend = await open(photometric);
      const shown = (await backend.getFrame(0)) as ImageData;
      const raw = (await backend.getRawFrame(0))!;
      const [lo, hi] = await backend.getDisplayRange();
      const adj = { lo, hi, gamma: 1, invert: isShownInverted(backend), colormap: "grayscale" };
      const drawn = applyAdjustRaw(raw, buildDisplayLut(raw.dtype, adj), adj);
      // Within one level: 1 - t and 255 - round(t * 255) can round apart.
      for (let i = 0; i < drawn.length; i++) {
        expect(Math.abs(drawn[i]! - shown.data[i]!)).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("a sequence of MinIsWhite images", () => {
  it("is drawn as decoded, file by file, also wrapped", async () => {
    // Stored both ways: each file is shown as its own header says.
    const photometrics = [0, 1, 0] as const;
    const files = photometrics.map(
      (photometric, i) => new File([tinyTiff({ width: 8, height: 6, data, photometric })], `f_${i}.tif`)
    );
    const inner = await ImageVideoBackend.create({ files });
    const video = new Video({ filename: inner.filename, openBackend: false });
    for (const backend of [inner, GrayscaleVideoBackend.wrap({ inner, grayscale: true })]) {
      video.backend = backend;
      const reader = new NativeFrameReader();
      // Twice: read, then kept.
      for (const i of [0, 1, 2, 0, 1, 2]) {
        const shown = (await inner.getFrame(i)) as ImageData;
        const { raw, inverted } = (await reader.read(video, i))!;
        expect(inverted).toBe(photometrics[i] === 0);
        const [lo, hi] = await defaultIntensityWindow(video.backend, raw);
        const adj = { lo, hi, gamma: 1, invert: inverted, colormap: "grayscale" };
        const drawn = applyAdjustRaw(raw, buildDisplayLut(raw.dtype, adj), adj);
        for (let p = 0; p < drawn.length; p++) {
          expect(Math.abs(drawn[p]! - shown.data[p]!)).toBeLessThanOrEqual(1);
        }
      }
    }
  });
});
