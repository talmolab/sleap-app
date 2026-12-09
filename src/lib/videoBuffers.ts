/**
 * How much the video readers keep in memory and decode ahead, from
 * Preferences ▸ Navigation & playback ▸ Memory & read-ahead.
 *
 * A reader (sleap-io.js backend) takes these sizes when it is built and has no
 * way to change them afterwards, so a new value applies to videos opened from
 * then on. The defaults are sleap-io.js's own, so an untouched preference
 * opens every video exactly as before.
 *
 * They reach the readers this app builds itself: a video opened from a file or
 * a path (resolveVideos.ts). A video opened from a URL, and anything the `.slp`
 * loader opens on its own (embedded frames, image sequences), goes through
 * sleap-io.js's factory, which takes no sizes and keeps its defaults.
 *
 * Why they matter: every cached frame is a full decoded frame, 4 bytes a pixel.
 * 120 frames of a 1600x960 video is about 700 MB, per open video (issue #658).
 */

import { useAppStore } from "@/stores/appStore";

/** Allowed range of each size; the Preferences rows validate against these. */
export const VIDEO_BUFFER_LIMITS = {
  frameCacheSize: { min: 16, max: 600 },
  decodeLookahead: { min: 0, max: 300 },
  tiffCacheMb: { min: 16, max: 4096 },
} as const;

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

/** The sizes to hand each kind of reader. Pure: a saved value out of range is clamped. */
export function videoBufferOptions(prefs: VideoBufferPrefs): {
  /** `Mp4BoxVideoBackend` / `WorkerMp4BoxBackend`. */
  mp4: { cacheSize: number; lookahead: number };
  /** `MediaBunnyVideoBackend` / `AviVideoBackend` (a frame cache, no lookahead option). */
  frameCache: { cacheSize: number };
  /** `TiffVideoBackend`. */
  tiff: { cacheBytes: number };
} {
  const cacheSize = clampInt(prefs.videoFrameCacheSize, VIDEO_BUFFER_LIMITS.frameCacheSize, 120);
  const lookahead = Math.min(
    clampInt(prefs.videoDecodeLookahead, VIDEO_BUFFER_LIMITS.decodeLookahead, 60),
    maxUsefulLookahead(cacheSize),
  );
  const tiffMb = clampInt(prefs.tiffCacheMb, VIDEO_BUFFER_LIMITS.tiffCacheMb, 256);
  return {
    mp4: { cacheSize, lookahead },
    frameCache: { cacheSize },
    tiff: { cacheBytes: tiffMb * 1024 * 1024 },
  };
}

/** The sizes for a reader being built now, from the saved preferences. */
export function currentVideoBufferOptions() {
  return videoBufferOptions(useAppStore.getState());
}

/** Memory `frames` decoded frames of a `width` x `height` video take, in MB. */
export function frameCacheMegabytes(frames: number, width: number, height: number): number {
  return (frames * width * height * 4) / (1024 * 1024);
}
