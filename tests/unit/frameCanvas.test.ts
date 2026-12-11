/**
 * Tests for releaseCanvas (src/lib/frameCanvas.ts): freeing a frame canvas's
 * pixel memory by hand instead of leaving it to garbage collection (#658).
 */

import { describe, it, expect } from "../bun-test";
import { releaseCanvas } from "@/lib/frameCanvas";

describe("releaseCanvas", () => {
  it("resizes the canvas to 0x0, which drops its backing store", () => {
    const canvas = { width: 1600, height: 960 };
    releaseCanvas(canvas);
    expect(canvas).toEqual({ width: 0, height: 0 });
  });

  it("is safe to call twice and on nothing", () => {
    const canvas = { width: 4, height: 4 };
    releaseCanvas(canvas);
    releaseCanvas(canvas);
    releaseCanvas(null);
    releaseCanvas(undefined);
    expect(canvas).toEqual({ width: 0, height: 0 });
  });

  it("ignores a canvas that can't be resized (control transferred)", () => {
    const canvas = {
      get width() {
        return 8;
      },
      set width(_v: number) {
        throw new DOMException("transferred", "InvalidStateError");
      },
      height: 8,
    };
    expect(() => releaseCanvas(canvas)).not.toThrow();
  });
});
