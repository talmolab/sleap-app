/**
 * Preferences ▸ Navigation & playback ▸ Memory & read-ahead
 * (src/lib/videoBuffers.ts and its rows in src/lib/settings/pages/general.ts):
 * the sizes a video reader is built with come from the saved preferences, an
 * untouched preference opens a video exactly as sleap-io.js would by itself,
 * and a bad saved value can't reach a reader.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import {
  DEFAULT_VIDEO_BUFFERS,
  VIDEO_BUFFER_LIMITS,
  currentVideoBufferOptions,
  frameCacheMegabytes,
  maxUsefulLookahead,
  videoBufferOptions,
} from "@/lib/videoBuffers";
import { getSetting } from "@/lib/settings/registry";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { useAppStore, PERSISTED_KEYS } from "@/stores/appStore";

const MB = 1024 * 1024;

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ history: [], toast: null, flash: null, saveError: null, pendingRestart: [] });
});

describe("videoBufferOptions", () => {
  it("defaults to sleap-io.js's own sizes", () => {
    expect(currentVideoBufferOptions()).toEqual({
      mp4: { cacheSize: 120, lookahead: 60 },
      frameCache: { cacheSize: 120 },
      tiff: { cacheBytes: 256 * MB },
    });
  });

  it("hands each reader the saved sizes", () => {
    const builtIn = currentVideoBufferOptions();
    useAppStore.setState({ videoFrameCacheSize: 200, videoDecodeLookahead: 30, tiffCacheMb: 64 });
    // A private reader (frame check, re-encode) keeps the built-in ones.
    expect(DEFAULT_VIDEO_BUFFERS).toEqual(builtIn);
    expect(currentVideoBufferOptions()).toEqual({
      mp4: { cacheSize: 200, lookahead: 30 },
      frameCache: { cacheSize: 200 },
      tiff: { cacheBytes: 64 * MB },
    });
  });

  it("never decodes further ahead than the cache can keep", () => {
    // A 32-frame cache keeps 8 slots for viewed frames and 1 for the target.
    expect(maxUsefulLookahead(32)).toBe(23);
    const { mp4 } = videoBufferOptions({ videoFrameCacheSize: 32, videoDecodeLookahead: 60, tiffCacheMb: 256 });
    expect(mp4).toEqual({ cacheSize: 32, lookahead: 23 });
  });

  it("clamps a saved value that is out of range or not a number", () => {
    const { frameCacheSize, tiffCacheMb } = VIDEO_BUFFER_LIMITS;
    expect(videoBufferOptions({ videoFrameCacheSize: 1, videoDecodeLookahead: -5, tiffCacheMb: 0 })).toEqual({
      mp4: { cacheSize: frameCacheSize.min, lookahead: 0 },
      frameCache: { cacheSize: frameCacheSize.min },
      tiff: { cacheBytes: tiffCacheMb.min * MB },
    });
    expect(videoBufferOptions({ videoFrameCacheSize: NaN, videoDecodeLookahead: NaN, tiffCacheMb: NaN })).toEqual({
      mp4: { cacheSize: 120, lookahead: 60 },
      frameCache: { cacheSize: 120 },
      tiff: { cacheBytes: 256 * MB },
    });
    expect(videoBufferOptions({ videoFrameCacheSize: 1e9, videoDecodeLookahead: 1e9, tiffCacheMb: 1e9 }).mp4.cacheSize).toBe(
      frameCacheSize.max,
    );
  });

  it("prices a frame cache at 4 bytes a pixel", () => {
    // The video of issue #658: 120 frames of 1600x960.
    expect(Math.round(frameCacheMegabytes(120, 1600, 960))).toBe(703);
  });
});

describe("Memory & read-ahead preferences", () => {
  const IDS = [
    "navigation.frameCacheSize",
    "navigation.decodeLookahead",
    "navigation.decodeAheadOnPlay",
    "navigation.imageReadAhead",
    "navigation.tiffCacheMb",
  ];

  it("are saved with the other preferences", () => {
    for (const key of ["videoFrameCacheSize", "videoDecodeLookahead", "decodeAheadOnPlay", "imageReadAhead", "tiffCacheMb"] as const) {
      expect(PERSISTED_KEYS).toContain(key);
    }
    for (const id of IDS) expect(getSetting(id)?.section).toBe("Memory & read-ahead");
  });

  it("change what the next video is opened with, and reject sizes out of range", async () => {
    const apply = usePreferencesStore.getState().applySetting;
    expect(await apply("navigation.frameCacheSize", 40)).toBeNull();
    expect(currentVideoBufferOptions().mp4).toEqual({ cacheSize: 40, lookahead: 29 });
    expect(getSetting("navigation.decodeLookahead")?.note?.()).toBe("Limited to 29 by Frames kept in memory.");

    expect(await apply("navigation.frameCacheSize", 4)).toBe("Use a whole number from 16 to 600.");
    expect(await apply("navigation.decodeLookahead", 1.5)).toBe("Use a whole number from 0 to 300.");
    expect(await apply("navigation.tiffCacheMb", 99999)).toBe("Use a whole number from 16 to 4096.");
    expect(currentVideoBufferOptions().mp4.cacheSize).toBe(40);
  });

  it("show what the frame cache costs for the open video", () => {
    const note = getSetting("navigation.frameCacheSize")?.note;
    expect(note?.()).toBeNull();
    useAppStore.setState({ video: { shape: [1000, 960, 1600, 1] } as never });
    expect(note?.()).toBe("Up to about 703 MB for a 1600×960 video like the open one.");
    useAppStore.setState({ videoFrameCacheSize: 600 });
    expect(note?.()).toBe("Up to about 3.4 GB for a 1600×960 video like the open one.");
  });
});
