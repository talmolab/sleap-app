/**
 * The seekbar's play button runs at the video's own frame rate (Preferences ▸
 * Navigation & playback ▸ Frame rate: "Video's own frame rate"), else 30 fps,
 * capped at 60: the loop advances one frame per tick, so a 100-200 fps
 * behavior video would otherwise ask for decodes far faster than any display
 * shows them, and stutter.
 */
import { describe, it, expect } from "../bun-test";
import { FALLBACK_PLAYBACK_FPS, MAX_PLAYBACK_FPS, playbackFrameRate } from "@/lib/persistedUiState";

describe("playbackFrameRate", () => {
  it("uses the video's fps when it is a finite positive number up to 60", () => {
    expect(playbackFrameRate("video", 25)).toBe(25);
    expect(playbackFrameRate("video", 59.94)).toBe(59.94);
    expect(playbackFrameRate("video", 60)).toBe(60);
  });

  it("caps a high-speed video at 60 fps", () => {
    expect(MAX_PLAYBACK_FPS).toBe(60);
    expect(playbackFrameRate("video", 120)).toBe(60);
    expect(playbackFrameRate("video", 200)).toBe(60);
  });

  it("falls back to 30 for a missing, zero, negative or non-finite fps, or the 30 fps choice", () => {
    expect(FALLBACK_PLAYBACK_FPS).toBe(30);
    for (const fps of [null, undefined, 0, -12, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(playbackFrameRate("video", fps)).toBe(30);
    }
    expect(playbackFrameRate("30", 200)).toBe(30);
  });
});
