/**
 * Space as Play/Pause: a quick press-and-release toggles playback, while a
 * hold keeps doing what it always did (VideoPlayer's hold-to-pan, and its
 * double-tap zoom cycle). The tap/hold rules are pure (the clock and the store
 * are passed in) and unit-tested in tests/unit/spaceTap.test.ts.
 *
 * The rules:
 * - **Tap**: released within {@link SPACE_TAP_MAX_MS} of the press with no
 *   pan-drag in between (spacePanTracking.ts) → toggle playback, on release.
 * - **Hold**: held longer, or dragged while held → nothing here; the hold was
 *   for panning.
 * - **Double tap**: a second press within {@link SPACE_DOUBLE_TAP_MS} of the
 *   first is VideoPlayer's zoom cycle. The first tap already toggled playback
 *   on its release (waiting to rule out a second press would put a 300 ms lag
 *   on every Play/Pause), so the second press puts it back (playing state and
 *   frame) and its own release does nothing — a double tap only zooms.
 *
 * Whether a press is the second of a double tap is decided ONCE per keydown by
 * {@link classifySpacePress}, which VideoPlayer (zoom cycle) and the Play/Pause
 * shortcut both call with the same event, so the two can never disagree.
 */

/** Longest press (ms) that still counts as a tap rather than a hold. */
export const SPACE_TAP_MAX_MS = 300;

/** Two presses closer than this (ms, press to press) are a double tap. */
export const SPACE_DOUBLE_TAP_MS = 300;

/** Whether a Space release ends a tap (true) or a hold (false). */
export function isSpaceTap(heldMs: number, draggedWhileHeld: boolean): boolean {
  return !draggedWhileHeld && heldMs >= 0 && heldMs <= SPACE_TAP_MAX_MS;
}

/** The key event's target is a text field, where Space types a space. */
export function isTextInputTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  const tag = el?.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable === true;
}

/**
 * The key event's target is in a dialog or an open menu, where Space presses
 * the focused button or item.
 */
export function isInDialogOrMenuTarget(target: EventTarget | null): boolean {
  const el = target as Element | null;
  return typeof el?.closest === "function" &&
    el.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') !== null;
}

/** What a Space keydown is, for the tap gestures. */
export type SpacePress = "single" | "double" | "ignore";

/** The fields of a keydown that {@link createSpacePressClassifier} reads. */
export interface SpaceKeyDown {
  code: string;
  repeat: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  target: EventTarget | null;
}

/**
 * Classify Space keydowns into the first press of a gesture or the second of a
 * double tap. Only a plain Space (no modifier, not an auto-repeat, not in a
 * text field, dialog or menu) counts, and only those presses start the
 * double-tap clock. The same event object gets the same answer however many
 * listeners ask, in whatever order.
 */
export function createSpacePressClassifier(now: () => number) {
  let lastPlainPressAt = -Infinity;
  let lastEvent: SpaceKeyDown | null = null;
  let lastResult: SpacePress = "ignore";
  return (e: SpaceKeyDown): SpacePress => {
    if (e === lastEvent) return lastResult;
    lastEvent = e;
    if (
      e.code !== "Space" || e.repeat ||
      e.shiftKey || e.ctrlKey || e.altKey || e.metaKey ||
      isTextInputTarget(e.target) || isInDialogOrMenuTarget(e.target)
    ) {
      lastResult = "ignore";
      return lastResult;
    }
    const t = now();
    lastResult = t - lastPlainPressAt < SPACE_DOUBLE_TAP_MS ? "double" : "single";
    lastPlainPressAt = t;
    return lastResult;
  };
}

/** The app's one classifier, shared by VideoPlayer and the shortcut handler. */
export const classifySpacePress = createSpacePressClassifier(() => performance.now());

/** What the Play/Pause controller needs from the app. */
export interface SpacePlayPauseDeps {
  now: () => number;
  /** A video is open (no project: Space does nothing). */
  canPlay: () => boolean;
  isPlaying: () => boolean;
  frameIdx: () => number;
  togglePlay: () => void;
  /** Put playback back the way a tap found it: playing or not, on this frame. */
  restore: (playing: boolean, frameIdx: number) => void;
  /** A pan-drag happened while Space was held (spacePanState). */
  draggedWhileHeld: () => boolean;
}

export interface SpacePlayPause {
  /** A plain Space keydown, already classified as the first or second press. */
  press: (kind: "single" | "double") => void;
  /** The Space keyup. Returns true when it toggled playback. */
  release: () => boolean;
}

export function createSpacePlayPause(deps: SpacePlayPauseDeps): SpacePlayPause {
  let pressedAt: number | null = null;
  let doubleTap = false;
  // The last tap's toggle, so a double tap can undo it.
  let lastToggle: { at: number; wasPlaying: boolean; frameIdx: number } | null = null;

  return {
    press(kind) {
      const now = deps.now();
      doubleTap = kind === "double";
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
      if (!deps.canPlay()) return false;
      lastToggle = { at: now, wasPlaying: deps.isPlaying(), frameIdx: deps.frameIdx() };
      deps.togglePlay();
      return true;
    },
  };
}
