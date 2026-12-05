/**
 * The seekbar's play button runs at the video's own frame rate (else 30),
 * capped at 60: the loop advances one frame per tick, so a 100-200 fps
 * behavior video would otherwise ask for decodes far faster than any display
 * shows them and stutter.
 */
import { describe, it, expect } from "../bun-test";
import { playbackFps, DEFAULT_PLAYBACK_FPS, MAX_PLAYBACK_FPS } from "@/lib/playbackFps";

describe("playbackFps", () => {
  it("uses the video's fps when it is a finite positive number up to 60", () => {
    expect(playbackFps({ fps: 25 })).toBe(25);
    expect(playbackFps({ fps: 59.94 })).toBe(59.94);
    expect(playbackFps({ fps: 60 })).toBe(60);
  });

  it("caps a high-speed video at 60 fps", () => {
    expect(MAX_PLAYBACK_FPS).toBe(60);
    expect(playbackFps({ fps: 120 })).toBe(60);
    expect(playbackFps({ fps: 200 })).toBe(60);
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
