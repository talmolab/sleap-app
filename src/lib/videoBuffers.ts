/**
 * How much the video readers keep in memory and decode ahead, from
 * Preferences ▸ Navigation & playback ▸ Memory & read-ahead.
 *
 * Two bounds apply together:
 * - each reader (sleap-io.js backend) has its own sizes, set when it is built
 *   and changed on the open ones when a preference changes;
 * - every reader the viewer opens also draws on one {@link FrameCacheBudget},
 *   so the total across all the videos of a project stays bounded. Past it,
 *   the least recently viewed video's frames go first; the video being read is
 *   never trimmed by the budget, and coming back to a trimmed one just decodes
 *   again.
 *
 * The defaults are sleap-io.js's own sizes, so untouched size preferences open
 * every video as before; only the total is new.
 *
 * Why they matter: every cached frame is a full decoded frame, 4 bytes a pixel.
 * 120 frames of a 1600x960 video is about 700 MB, per open video (issue #658).
 */

import { FrameCacheBudget, type VideoBackendCacheOptions, type VideoCacheOptions } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";

/** Allowed range of each size; the Preferences rows validate against these. */
export const VIDEO_BUFFER_LIMITS = {
  frameCacheSize: { min: 16, max: 600 },
  decodeLookahead: { min: 0, max: 300 },
  tiffCacheMb: { min: 16, max: 4096 },
  cacheBudgetMb: { min: 256, max: 65536 },
} as const;

/** Memory all open videos may use together when the preference was never set, in MB. */
export const DEFAULT_CACHE_BUDGET_MB = 2048;

const MB = 1024 * 1024;

export interface VideoBufferPrefs {
  videoFrameCacheSize: number;
  videoDecodeLookahead: number;
  tiffCacheMb: number;
}

const clampInt = (v: number, { min, max }: { min: number; max: number }, fallback: number): number =>
  Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;

/**
 * The most frames a decode can add to the cache past its target: the cache
 * keeps a quarter of its slots for frames already viewed (sleap-io.js
 * `viewedFrameCapacity`) and one for the target. Decoding further than this
 * is work whose frames are thrown away.
 */
export function maxUsefulLookahead(cacheSize: number): number {
  return Math.max(0, cacheSize - Math.floor(cacheSize / 4) - 1);
}

/** The shared budget a reader joins; absent for a private reader. */
interface Shared {
  cacheBudget?: FrameCacheBudget;
}

/** What each kind of reader is built with. */
export interface VideoBufferOptions {
  /** `Mp4BoxVideoBackend` / `WorkerMp4BoxBackend`. */
  mp4: { cacheSize: number; lookahead: number } & Shared;
  /** `MediaBunnyVideoBackend` / `AviVideoBackend` (a frame cache, no lookahead option). */
  frameCache: { cacheSize: number } & Shared;
  /** `TiffVideoBackend`. */
  tiff: { cacheBytes: number } & Shared;
  /** `ImageVideoBackend`: its own sizes stay sleap-io.js's. */
  image: Shared;
  /**
   * All of the above under sleap-io.js's option names, for a reader it builds
   * itself: `createVideoBackend` (a URL, a located image sequence) and
   * `loadSlp`'s `videoCache`. Each reader takes the names that apply to it.
   */
  factory: VideoBackendCacheOptions;
}

/**
 * What to hand each kind of reader. Pure: a saved value out of range is
 * clamped. Without `cacheBudget` the reader shares nothing (a private reader).
 */
export function videoBufferOptions(prefs: VideoBufferPrefs, cacheBudget?: FrameCacheBudget): VideoBufferOptions {
  const cacheSize = clampInt(prefs.videoFrameCacheSize, VIDEO_BUFFER_LIMITS.frameCacheSize, 120);
  const lookahead = Math.min(
    clampInt(prefs.videoDecodeLookahead, VIDEO_BUFFER_LIMITS.decodeLookahead, 60),
    maxUsefulLookahead(cacheSize),
  );
  const cacheBytes = clampInt(prefs.tiffCacheMb, VIDEO_BUFFER_LIMITS.tiffCacheMb, 256) * MB;
  const shared: Shared = cacheBudget ? { cacheBudget } : {};
  return {
    mp4: { cacheSize, lookahead, ...shared },
    frameCache: { cacheSize, ...shared },
    tiff: { cacheBytes, ...shared },
    image: { ...shared },
    factory: { cacheSize, lookahead, cacheBytes, ...shared },
  };
}

/** The budget in bytes for a saved "Memory for all videos" value (clamped). */
export function cacheBudgetBytes(megabytes: number): number {
  return clampInt(megabytes, VIDEO_BUFFER_LIMITS.cacheBudgetMb, DEFAULT_CACHE_BUDGET_MB) * MB;
}

const WATCHED_PREFS = ["videoFrameCacheSize", "videoDecodeLookahead", "tiffCacheMb", "videoCacheBudgetMb"] as const;

let sharedBudget: FrameCacheBudget | null = null;

/**
 * The one budget every reader the viewer opens draws on. Created with the
 * first reader; from then on a changed preference reaches it, and the readers
 * already open, at once (see {@link applyVideoBufferPrefs}).
 */
export function sharedFrameCacheBudget(): FrameCacheBudget {
  if (!sharedBudget) {
    sharedBudget = new FrameCacheBudget(cacheBudgetBytes(useAppStore.getState().videoCacheBudgetMb));
    useAppStore.subscribe((state, prev) => {
      if (WATCHED_PREFS.some((key) => state[key] !== prev[key])) applyVideoBufferPrefs();
    });
  }
  return sharedBudget;
}

/**
 * Apply the saved sizes to what is open now: the shared budget, and every
 * video of the open project whose reader can be resized (a smaller size frees
 * frames at once). Called when one of those preferences changes.
 */
export function applyVideoBufferPrefs(): void {
  const state = useAppStore.getState();
  sharedBudget?.setMaxBytes(cacheBudgetBytes(state.videoCacheBudgetMb));
  const { cacheSize, lookahead, cacheBytes } = videoBufferOptions(state).factory;
  const sizes: VideoCacheOptions = { cacheSize, lookahead, cacheBytes };
  for (const video of state.labels?.videos ?? []) {
    try {
      video.backend?.setCacheOptions?.(sizes);
    } catch (err) {
      // One reader refusing must not keep the others on the old sizes.
      console.warn("[video] couldn't resize a video's frame cache:", err);
    }
  }
}

/** What a reader being built now gets: the saved sizes and the shared budget. */
export function currentVideoBufferOptions(): VideoBufferOptions {
  return videoBufferOptions(useAppStore.getState(), sharedFrameCacheBudget());
}

/**
 * sleap-io.js's own sizes and no shared budget, for a reader that must not
 * follow Preferences: the frame check and re-encode read a video through a
 * private reader whose batching is tuned to them, and close it when done.
 */
export const DEFAULT_VIDEO_BUFFERS: VideoBufferOptions = videoBufferOptions({
  videoFrameCacheSize: 120,
  videoDecodeLookahead: 60,
  tiffCacheMb: 256,
});

/** Memory `frames` decoded frames of a `width` x `height` video take, in MB. */
export function frameCacheMegabytes(frames: number, width: number, height: number): number {
  return (frames * width * height * 4) / MB;
}
