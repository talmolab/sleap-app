/**
 * Keys the canvas treats as "held" (Shift shows the magnifier, ⌘/Ctrl turns a
 * pan-mode drag into a zoom, Space pans) are tracked from keydown/keyup. A
 * keyup the page never gets would leave one stuck: macOS's ⌘⇧4 screenshot
 * tool takes the keyboard mid-press, and switching windows does the same.
 */

export interface HeldKeys {
  shift: boolean;
  cmd: boolean;
  space: boolean;
}

/**
 * The held keys after a mouse event, which reports the modifiers really down
 * right now: Shift and ⌘/Ctrl let go of without a keyup are released. Space
 * isn't a modifier, so a mouse event can't tell; leaving the window releases
 * it (see {@link NOTHING_HELD}).
 */
export function reconcileWithMouse(
  held: HeldKeys,
  e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
): HeldKeys {
  return {
    shift: held.shift && e.shiftKey,
    cmd: held.cmd && (e.metaKey || e.ctrlKey),
    space: held.space,
  };
}

/** Nothing is held once the window loses focus. */
export const NOTHING_HELD: HeldKeys = { shift: false, cmd: false, space: false };
