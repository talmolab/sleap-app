/**
 * How the viewer marks a video image that is standing in for a frame with no
 * image of its own.
 *
 * When the read of the frame the viewer is on comes back empty on every attempt
 * (LatestFrameLoader's `empty` hook), the last painted frame stays on screen
 * rather than a blank view, which is jarring when moving quickly through a
 * video with many such frames. It is shown washed out, so it is not taken for
 * the current frame's own image, until a frame is painted again.
 *
 * The look is a CSS filter on the image canvas only: poses and the other
 * overlays keep their full strength. Lower contrast lifts the darks, so it shows
 * on grayscale footage too, where desaturation alone would do nothing, and it
 * lightens the picture in the dark and the light theme alike (an opacity fade
 * would darken it in one and lighten it in the other).
 */
export const STALE_FRAME_FILTER = "saturate(0.5) contrast(0.7) brightness(1.15)";

/**
 * How long the mark is held back before it starts to show. Moving on within
 * this time drops it unseen (see {@link dropStaleMarkOnRequest}), so holding an
 * arrow key or playing across a mix of good and empty frames does not pulse.
 */
export const STALE_FRAME_HOLD_MS = 120;
/** Fade in once the hold is over. */
export const STALE_FRAME_FADE_IN_MS = 180;
/** Fade out when a frame is painted: quick, so the new frame is not held back. */
export const STALE_FRAME_FADE_OUT_MS = 80;

/** Inline style for the image canvas. The fade-in waits out the hold. */
export function staleFrameStyle(stale: boolean): { filter: string; transition: string } {
  return stale
    ? {
        filter: STALE_FRAME_FILTER,
        transition: `filter ${STALE_FRAME_FADE_IN_MS}ms ease-out ${STALE_FRAME_HOLD_MS}ms`,
      }
    : { filter: "none", transition: `filter ${STALE_FRAME_FADE_OUT_MS}ms ease-out` };
}

/**
 * Whether a mark raised at `since` is dropped when another frame is asked for
 * at `now` (both in ms, same clock; `since` is null when there is no mark).
 *
 * Still inside the hold, nothing has shown yet and the viewer is already on its
 * way to another frame: drop it. Past the hold it is on screen, and stays until
 * a frame is painted, so stepping from one empty frame to the next, or on to a
 * good one, changes the picture once instead of twice.
 */
export function dropStaleMarkOnRequest(since: number | null, now: number): boolean {
  return since !== null && now - since < STALE_FRAME_HOLD_MS;
}
