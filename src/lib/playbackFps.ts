/**
 * Frame rate the seekbar's play button runs at for a video.
 */

/** Used when a video reports no usable frame rate (image sequences, some HDF5). */
export const DEFAULT_PLAYBACK_FPS = 30;

/**
 * Highest base playback rate. The play loop advances one frame per tick, so a
 * 100-200 fps behavior video at its own rate would ask for decodes far faster
 * than a display shows them, and stutter.
 */
export const MAX_PLAYBACK_FPS = 60;

/**
 * The video's own frame rate when it is a finite positive number (what the
 * backend probed, or what the `.slp` recorded), capped at
 * {@link MAX_PLAYBACK_FPS}; else {@link DEFAULT_PLAYBACK_FPS}. Pure.
 */
export function playbackFps(video: { fps?: number | null } | null | undefined): number {
  const fps = video?.fps;
  return typeof fps === "number" && Number.isFinite(fps) && fps > 0
    ? Math.min(fps, MAX_PLAYBACK_FPS)
    : DEFAULT_PLAYBACK_FPS;
}
