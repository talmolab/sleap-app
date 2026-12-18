/**
 * Drawing a grayscale video's decoder frame directly (lib/grayDisplayFastPath):
 * only under a wrapper known to collapse its frames, and only while the
 * decoder's frames really are gray.
 */
import { describe, it, expect } from "../bun-test";
import {
  RECHECK_EVERY,
  grayDisplaySource,
  isNeutralFrame,
  rejectGraySource,
  spreadOf,
} from "@/lib/grayDisplayFastPath";

const decoder = () => ({ getFrame: async () => null });
const bitmap = {} as ImageBitmap;

describe("grayDisplaySource", () => {
  it("is the decoder under a wrapper that collapses its frames", () => {
    const inner = decoder();
    expect(grayDisplaySource({ grayscale: true, inner })).toBe(inner);
  });

  it("leaves everything else to the backend's own getFrame", () => {
    const inner = decoder();
    expect(grayDisplaySource(null)).toBeNull();
    expect(grayDisplaySource(inner)).toBeNull(); // not wrapped
    expect(grayDisplaySource({ grayscale: false, inner })).toBeNull(); // kept in color
    expect(grayDisplaySource({ grayscale: null, inner })).toBeNull(); // still detecting
    expect(grayDisplaySource({ grayscale: true, inner: {} })).toBeNull(); // nothing to read
    // A crop (another wrapper) in between: its frames are not the decoder's.
    expect(grayDisplaySource({ grayscale: true, inner: { ...inner, inner: decoder() } })).toBeNull();
  });
});

describe("spreadOf", () => {
  it("is 0 for gray pixels and the largest channel difference otherwise", () => {
    expect(spreadOf([10, 10, 10, 255, 200, 200, 200, 255])).toBe(0);
    expect(spreadOf([10, 10, 10, 255, 200, 190, 205, 255])).toBe(15);
    expect(spreadOf([])).toBe(0);
  });
});

describe("isNeutralFrame", () => {
  it("checks a video's first frame, then only every so often", () => {
    const source = decoder();
    let samples = 0;
    const gray = () => {
      samples += 1;
      return 1;
    };
    for (let i = 0; i < RECHECK_EVERY; i += 1) {
      expect(isNeutralFrame(source, bitmap, gray)).toBe(true);
    }
    expect(samples).toBe(1);
    expect(isNeutralFrame(source, bitmap, gray)).toBe(true);
    expect(samples).toBe(2);
  });

  it("gives up on a video for good once a frame has color", () => {
    const source = decoder();
    expect(isNeutralFrame(source, bitmap, () => 0)).toBe(true);
    for (let i = 1; i < RECHECK_EVERY; i += 1) isNeutralFrame(source, bitmap, () => 0);
    // The recheck finds color (a color video that opened on a black frame).
    expect(isNeutralFrame(source, bitmap, () => 90)).toBe(false);
    let sampled = false;
    expect(
      isNeutralFrame(source, bitmap, () => {
        sampled = true;
        return 0;
      }),
    ).toBe(false);
    expect(sampled).toBe(false);
  });

  it("is not asked first again once its frames were ruled out", () => {
    // Asking the decoder and then the wrapper reads every frame twice.
    const colored = decoder();
    expect(grayDisplaySource({ grayscale: true, inner: colored })).toBe(colored);
    expect(isNeutralFrame(colored, bitmap, () => 120)).toBe(false);
    expect(grayDisplaySource({ grayscale: true, inner: colored })).toBeNull();

    const notBitmaps = decoder();
    rejectGraySource(notBitmaps);
    expect(grayDisplaySource({ grayscale: true, inner: notBitmaps })).toBeNull();
  });

  it("tolerates rounding, and takes the slow path where it can't sample", () => {
    expect(isNeutralFrame(decoder(), bitmap, () => 3)).toBe(true);
    expect(isNeutralFrame(decoder(), bitmap, () => 4)).toBe(false);
    expect(isNeutralFrame(decoder(), bitmap, () => null)).toBe(false);
  });
});
