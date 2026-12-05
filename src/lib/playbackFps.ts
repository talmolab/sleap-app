/**
 * Frame rate the seekbar's play button runs at for a video.
 */

/** Used when a video reports no usable frame rate (image sequences, some HDF5). */
export const DEFAULT_PLAYBACK_FPS = 30;

/**
 * The video's own frame rate when it is a finite positive number (what the
 * backend probed, or what the `.slp` recorded), else {@link DEFAULT_PLAYBACK_FPS}.
 * Pure.
 */
export function playbackFps(video: { fps?: number | null } | null | undefined): number {
  const fps = video?.fps;
  return typeof fps === "number" && Number.isFinite(fps) && fps > 0
    ? fps
    : DEFAULT_PLAYBACK_FPS;
}
