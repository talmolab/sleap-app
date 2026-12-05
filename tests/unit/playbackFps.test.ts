/** The seekbar's play button runs at the video's own frame rate (else 30). */
import { describe, it, expect } from "../bun-test";
import { playbackFps, DEFAULT_PLAYBACK_FPS } from "@/lib/playbackFps";

describe("playbackFps", () => {
  it("uses the video's fps when it is a finite positive number", () => {
    expect(playbackFps({ fps: 25 })).toBe(25);
    expect(playbackFps({ fps: 59.94 })).toBe(59.94);
    expect(playbackFps({ fps: 120 })).toBe(120);
  });

  it("falls back to 30 for a missing, zero, negative or non-finite fps", () => {
    expect(DEFAULT_PLAYBACK_FPS).toBe(30);
    for (const fps of [null, undefined, 0, -12, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(playbackFps({ fps })).toBe(30);
    }
    expect(playbackFps(null)).toBe(30);
    expect(playbackFps(undefined)).toBe(30);
  });
});
