/**
 * Shift + a frame-step key grows the seekbar selection, as in legacy SLEAP
 * (widgets/video.py `_select_on_possible_frame_movement`).
 */

/**
 * The seekbar selection after moving from frame `before` to `after` with
 * Shift held. With no selection it starts at `before`. Otherwise the end the
 * playhead left from moves and the other end stays put, so stepping back past
 * it flips the selection to the other side.
 */
export function extendFrameRange(
  range: [number, number] | null,
  before: number,
  after: number,
): [number, number] | null {
  if (before === after) return range;
  let anchor: number;
  if (!range) anchor = before;
  else if (before === range[1]) anchor = range[0];
  else if (before === range[0]) anchor = range[1];
  else anchor = range[0];
  return [Math.min(anchor, after), Math.max(anchor, after)];
}

/** `binding` with Shift added before its key, or null if it already has Shift. */
export function withShift(binding: string): string | null {
  const parts = binding.split("+");
  if (parts.includes("Shift")) return null;
  return [...parts.slice(0, -1), "Shift", parts[parts.length - 1]].join("+");
}

/** The actions whose Shift+key also extends the seekbar selection. */
export const SHIFT_SELECT_ACTIONS: readonly string[] = [
  "frame next",
  "frame prev",
  "frame next medium step",
  "frame prev medium step",
  "frame next large step",
  "frame prev large step",
  "goto start",
  "goto end",
];

/** Keys that aren't actions (can't be changed), for the Keyboard Shortcuts page in Preferences. */
export const OTHER_KEYS: { action: string; keys: string }[] = [
  { action: "Select the 1st–9th instance on the frame", keys: "1–9" },
  { action: "Extend the seekbar selection", keys: "Shift + a frame-step key, Home or End" },
];
