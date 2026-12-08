/**
 * A 16-bit TIFF stored white-is-zero (MinIsWhite) is shown inverted. Its native
 * pixels are not inverted, so the intensity window has to invert them too:
 * otherwise touching the window flipped black and white.
 */
import { describe, it, expect } from "../bun-test";
import { TiffVideoBackend } from "@talmolab/sleap-io.js";
import { applyAdjustRaw, buildDisplayLut, isShownInverted } from "@/lib/intensity";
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
