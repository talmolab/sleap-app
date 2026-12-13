/**
 * Preferences ▸ Navigation & playback ▸ Memory & read-ahead
 * (src/lib/videoBuffers.ts and its rows in src/lib/settings/pages/general.ts):
 * the sizes a video reader is built with come from the saved preferences, an
 * untouched size preference opens a video with sleap-io.js's own sizes, a bad
 * saved value can't reach a reader, every reader the viewer opens shares one
 * memory budget, and a changed preference reaches what is already open.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import { FrameCacheBudget } from "@talmolab/sleap-io.js";
import {
  DEFAULT_CACHE_BUDGET_MB,
  DEFAULT_VIDEO_BUFFERS,
  VIDEO_BUFFER_LIMITS,
  cacheBudgetBytes,
  currentVideoBufferOptions,
  frameCacheMegabytes,
  maxUsefulLookahead,
  sharedFrameCacheBudget,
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
    const untouched = { videoFrameCacheSize: 120, videoDecodeLookahead: 60, tiffCacheMb: 256 };
    expect(videoBufferOptions(untouched)).toEqual({
      mp4: { cacheSize: 120, lookahead: 60 },
      frameCache: { cacheSize: 120 },
      tiff: { cacheBytes: 256 * MB },
      image: {},
      factory: { cacheSize: 120, lookahead: 60, cacheBytes: 256 * MB },
    });
    // A private reader (frame check, re-encode) is built with exactly these.
    expect(DEFAULT_VIDEO_BUFFERS).toEqual(videoBufferOptions(untouched));
    const sizes: Record<string, unknown> = { ...currentVideoBufferOptions().factory };
    delete sizes.cacheBudget;
    expect(sizes).toEqual({ ...DEFAULT_VIDEO_BUFFERS.factory });
  });

  it("hands each reader the saved sizes", () => {
    useAppStore.setState({ videoFrameCacheSize: 200, videoDecodeLookahead: 30, tiffCacheMb: 64 });
    const cacheBudget = sharedFrameCacheBudget();
    expect(currentVideoBufferOptions()).toEqual({
      mp4: { cacheSize: 200, lookahead: 30, cacheBudget },
      frameCache: { cacheSize: 200, cacheBudget },
      tiff: { cacheBytes: 64 * MB, cacheBudget },
      image: { cacheBudget },
      factory: { cacheSize: 200, lookahead: 30, cacheBytes: 64 * MB, cacheBudget },
    });
    // A private reader keeps the built-in ones.
    expect(DEFAULT_VIDEO_BUFFERS.mp4).toEqual({ cacheSize: 120, lookahead: 60 });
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
      image: {},
      factory: { cacheSize: frameCacheSize.min, lookahead: 0, cacheBytes: tiffCacheMb.min * MB },
    });
    expect(videoBufferOptions({ videoFrameCacheSize: NaN, videoDecodeLookahead: NaN, tiffCacheMb: NaN })).toEqual({
      mp4: { cacheSize: 120, lookahead: 60 },
      frameCache: { cacheSize: 120 },
      tiff: { cacheBytes: 256 * MB },
      image: {},
      factory: { cacheSize: 120, lookahead: 60, cacheBytes: 256 * MB },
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

describe("the memory budget all open videos share", () => {
  it("is one budget for every reader the viewer opens, and none for a private reader", () => {
    const { mp4, frameCache, tiff, image, factory } = currentVideoBufferOptions();
    const budget = sharedFrameCacheBudget();
    expect(budget).toBeInstanceOf(FrameCacheBudget);
    for (const group of [mp4, frameCache, tiff, image, factory]) expect(group.cacheBudget).toBe(budget);
    expect(currentVideoBufferOptions().mp4.cacheBudget).toBe(budget);

    const { mp4: m, frameCache: f, tiff: t, image: i, factory: all } = DEFAULT_VIDEO_BUFFERS;
    for (const group of [m, f, t, i, all]) expect("cacheBudget" in group).toBe(false);
  });

  it("starts at the saved total and follows the preference while videos are open", () => {
    expect(useAppStore.getInitialState().videoCacheBudgetMb).toBe(DEFAULT_CACHE_BUDGET_MB);
    const budget = sharedFrameCacheBudget();
    expect(budget.maxBytes).toBe(DEFAULT_CACHE_BUDGET_MB * MB);
    useAppStore.setState({ videoCacheBudgetMb: 512 });
    expect(budget.maxBytes).toBe(512 * MB);
  });

  it("clamps a saved total that is out of range or not a number", () => {
    const { min, max } = VIDEO_BUFFER_LIMITS.cacheBudgetMb;
    expect(cacheBudgetBytes(1)).toBe(min * MB);
    expect(cacheBudgetBytes(1e12)).toBe(max * MB);
    expect(cacheBudgetBytes(NaN)).toBe(DEFAULT_CACHE_BUDGET_MB * MB);
  });

  it("resizes the readers of the open project when a size changes", () => {
    sharedFrameCacheBudget();
    const calls: Record<string, unknown[]> = { a: [], b: [] };
    const resizable = (name: string) => ({ setCacheOptions: (o: unknown) => void calls[name].push(o) });
    const refusing = {
      setCacheOptions: () => {
        throw new RangeError("no");
      },
    };
    const videos = [
      { backend: resizable("a") },
      { backend: refusing }, // must not keep the next ones on the old sizes
      { backend: {} }, // a reader with no cache to resize (embedded frames)
      { backend: null }, // a video that isn't open
      { backend: resizable("b") },
    ];
    const warn = console.warn;
    console.warn = () => {};
    try {
      useAppStore.setState({ labels: { videos } as never });
      expect(calls.a).toEqual([]);
      useAppStore.setState({ videoFrameCacheSize: 40 });
    } finally {
      console.warn = warn;
    }
    const sizes = { cacheSize: 40, lookahead: 29, cacheBytes: 256 * MB };
    expect(calls).toEqual({ a: [sizes], b: [sizes] });

    // An unrelated preference doesn't touch the readers.
    useAppStore.setState({ decodeAheadOnPlay: false });
    expect(calls.a).toHaveLength(1);
  });
});

describe("Memory & read-ahead preferences", () => {
  const IDS = [
    "navigation.frameCacheSize",
    "navigation.cacheBudgetMb",
    "navigation.decodeLookahead",
    "navigation.decodeAheadOnPlay",
    "navigation.imageReadAhead",
    "navigation.tiffCacheMb",
  ];

  it("are saved with the other preferences", () => {
    for (const key of [
      "videoFrameCacheSize",
      "videoCacheBudgetMb",
      "videoDecodeLookahead",
      "decodeAheadOnPlay",
      "imageReadAhead",
      "tiffCacheMb",
    ] as const) {
      expect(PERSISTED_KEYS).toContain(key);
    }
    for (const id of IDS) expect(getSetting(id)?.section).toBe("Memory & read-ahead");
  });

  it("change what the next video is opened with, and reject sizes out of range", async () => {
    const apply = usePreferencesStore.getState().applySetting;
    expect(await apply("navigation.frameCacheSize", 40)).toBeNull();
    expect(currentVideoBufferOptions().mp4).toMatchObject({ cacheSize: 40, lookahead: 29 });
    expect(getSetting("navigation.decodeLookahead")?.note?.()).toBe("Limited to 29 by Frames kept in memory.");

    expect(await apply("navigation.frameCacheSize", 4)).toBe("Use a whole number from 16 to 600.");
    expect(await apply("navigation.decodeLookahead", 1.5)).toBe("Use a whole number from 0 to 300.");
    expect(await apply("navigation.tiffCacheMb", 99999)).toBe("Use a whole number from 16 to 4096.");
    expect(await apply("navigation.cacheBudgetMb", 100)).toBe("Use a whole number from 256 to 65536.");
    expect(currentVideoBufferOptions().mp4.cacheSize).toBe(40);
  });

  it("apply to the videos already open, with no reopen needed", () => {
    for (const id of ["navigation.frameCacheSize", "navigation.decodeLookahead", "navigation.tiffCacheMb", "navigation.cacheBudgetMb"]) {
      expect(getSetting(id)?.apply).toBeUndefined();
      expect(getSetting(id)?.applyNote).toBeUndefined();
    }
  });

  it("show how many videos like the open one the total holds", async () => {
    const note = getSetting("navigation.cacheBudgetMb")?.note;
    expect(note?.()).toBeNull();
    useAppStore.setState({ video: { shape: [1000, 960, 1600, 1] } as never });
    // 2048 MB over 703 MB a video.
    expect(note?.()).toBe("Enough for about 2 videos like the open one (1600×960).");
    expect(await usePreferencesStore.getState().applySetting("navigation.cacheBudgetMb", 1024)).toBeNull();
    expect(note?.()).toBe("Enough for about 1 video like the open one (1600×960).");
    useAppStore.setState({ videoFrameCacheSize: 600 });
    expect(note?.()).toBe("Less than one video like the open one (1600×960). The video you are viewing is never trimmed.");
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
