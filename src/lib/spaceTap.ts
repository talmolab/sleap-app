/**
 * Space as Play/Pause: a quick press-and-release toggles playback, while a
 * hold keeps doing what it always did (VideoPlayer's hold-to-pan, and its
 * double-tap zoom cycle). Pure — the clock and the store are passed in — so
 * the tap-versus-hold rules are unit-tested (tests/unit/spaceTap.test.ts).
 *
 * The rules:
 * - **Tap**: released within {@link SPACE_TAP_MAX_MS} of the press with no
 *   pan-drag in between (spacePanTracking.ts) → toggle playback, on release.
 * - **Hold**: held longer, or dragged while held → nothing here; the hold was
 *   for panning.
 * - **Double tap**: a second press within {@link SPACE_DOUBLE_TAP_MS} of the
 *   first is VideoPlayer's zoom cycle. The first tap already toggled playback
 *   on its release, so the second press puts it back (playing state and frame)
 *   and its own release does nothing — a double tap only zooms.
 */

/** Longest press (ms) that still counts as a tap rather than a hold. */
export const SPACE_TAP_MAX_MS = 300;

/**
 * Two presses closer than this (ms, press to press) are a double tap. Shared
 * with VideoPlayer's double-tap zoom cycle so both agree on what one is.
 */
export const SPACE_DOUBLE_TAP_MS = 300;

/** Whether a Space release ends a tap (true) or a hold (false). */
export function isSpaceTap(heldMs: number, draggedWhileHeld: boolean): boolean {
  return !draggedWhileHeld && heldMs >= 0 && heldMs <= SPACE_TAP_MAX_MS;
}

/** What the controller needs from the app. */
export interface SpacePlayPauseDeps {
  now: () => number;
  isPlaying: () => boolean;
  frameIdx: () => number;
  togglePlay: () => void;
  /** Put playback back the way a tap found it: playing or not, on this frame. */
  restore: (playing: boolean, frameIdx: number) => void;
  /** A pan-drag happened while Space was held (spacePanState). */
  draggedWhileHeld: () => boolean;
}

export interface SpacePlayPause {
  /** A Space keydown that isn't an auto-repeat. */
  press: () => void;
  /** The Space keyup. Returns true when it toggled playback. */
  release: () => boolean;
}

export function createSpacePlayPause(deps: SpacePlayPauseDeps): SpacePlayPause {
  let pressedAt: number | null = null;
  let lastPressAt = -Infinity;
  let doubleTap = false;
  // The last tap's toggle, so a double tap can undo it.
  let lastToggle: { at: number; wasPlaying: boolean; frameIdx: number } | null = null;

  return {
    press() {
      const now = deps.now();
      doubleTap = now - lastPressAt < SPACE_DOUBLE_TAP_MS;
      lastPressAt = now;
      pressedAt = now;
      if (doubleTap && lastToggle && now - lastToggle.at < SPACE_DOUBLE_TAP_MS) {
        deps.restore(lastToggle.wasPlaying, lastToggle.frameIdx);
      }
      if (doubleTap) lastToggle = null;
    },
    release() {
      const now = deps.now();
      const at = pressedAt;
      pressedAt = null;
      if (at === null || doubleTap) {
        doubleTap = false;
        return false;
      }
      if (!isSpaceTap(now - at, deps.draggedWhileHeld())) return false;
      lastToggle = { at: now, wasPlaying: deps.isPlaying(), frameIdx: deps.frameIdx() };
      deps.togglePlay();
      return true;
    },
  };
}
