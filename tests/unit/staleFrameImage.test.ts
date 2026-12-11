/**
 * Tests for how the viewer marks a kept image that is not the current frame's
 * (src/lib/staleFrameImage.ts).
 *
 * The frame the viewer is on can have no image (its read stayed empty). The
 * last painted frame is kept, washed out. What must hold:
 * - moving on before the wash has started to show drops it, so a held arrow
 *   key or playback over a mix of good and empty frames never pulses;
 * - once it shows it stays until a frame is painted (not until the next frame
 *   is merely asked for), so the picture changes once per step, not twice;
 * - the CSS fade-in waits exactly as long as that hold: were it shorter, a
 *   dropped mark would already have flashed.
 */

import { describe, it, expect } from "../bun-test";
import {
  STALE_FRAME_FILTER,
  STALE_FRAME_HOLD_MS,
  dropStaleMarkOnRequest,
  staleFrameStyle,
} from "@/lib/staleFrameImage";

describe("dropStaleMarkOnRequest", () => {
  it("has nothing to drop when no mark was raised", () => {
    expect(dropStaleMarkOnRequest(null, 5000)).toBe(false);
  });

  it("drops a mark that has not started to show", () => {
    expect(dropStaleMarkOnRequest(1000, 1000)).toBe(true);
    // A held arrow key repeats about every 33 ms.
    expect(dropStaleMarkOnRequest(1000, 1033)).toBe(true);
    expect(dropStaleMarkOnRequest(1000, 1000 + STALE_FRAME_HOLD_MS - 1)).toBe(true);
  });

  it("keeps a mark that is showing, however long ago it was raised", () => {
    expect(dropStaleMarkOnRequest(1000, 1000 + STALE_FRAME_HOLD_MS)).toBe(false);
    expect(dropStaleMarkOnRequest(1000, 60_000)).toBe(false);
  });
});

describe("staleFrameStyle", () => {
  it("leaves the image untouched when it is the current frame's", () => {
    expect(staleFrameStyle(false).filter).toBe("none");
  });

  it("washes the image out when it is not", () => {
    expect(staleFrameStyle(true).filter).toBe(STALE_FRAME_FILTER);
  });

  it("changes lightness, not only colour, so it shows on grayscale footage", () => {
    expect(STALE_FRAME_FILTER).toMatch(/contrast\(0?\.\d+\)/);
    expect(STALE_FRAME_FILTER).toMatch(/brightness\(1\.\d+\)/);
  });

  it("starts to fade in only when the hold is over", () => {
    // CSS shorthand: the second time is the delay.
    const times = staleFrameStyle(true).transition.match(/\d+ms/g);
    expect(times?.[1]).toBe(`${STALE_FRAME_HOLD_MS}ms`);
  });

  it("clears without a delay once a frame is painted", () => {
    const t = staleFrameStyle(false).transition;
    expect(t.startsWith("filter ")).toBe(true);
    expect(t.match(/\d+ms/g)?.length).toBe(1);
  });
});
