/**
 * How the video canvas is navigated: what a scroll-wheel event does, how much
 * it zooms, and what a press does in pan mode. Kept apart from VideoPlayer so
 * the decisions can be tested without a canvas.
 */

/** Preferences ▸ Display ▸ "Scroll wheel": what a plain scroll does on the video. */
export type ScrollWheelAction = "zoom" | "pan";

export const SCROLL_WHEEL_ACTIONS: readonly ScrollWheelAction[] = ["zoom", "pan"];

export type WheelGesture = "rotate" | "zoom" | "pan";

export interface WheelInput {
  deltaX: number;
  deltaY: number;
  altKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
}

/**
 * Decide what one wheel event on the canvas does.
 *
 * - Alt + scroll rotates the selected instance, whatever the preference.
 * - Ctrl + scroll zooms, whatever the preference. A trackpad pinch arrives as
 *   Ctrl + scroll (Chrome and Edge synthesize ctrlKey for it), so it zooms too.
 * - "zoom" (the default): a plain scroll zooms toward the pointer. Shift +
 *   scroll pans, and so does a mostly sideways scroll (a tilt wheel, or a
 *   trackpad swiped left/right), since a sideways gesture has no zoom meaning.
 * - "pan": every plain scroll pans (the behavior before the preference
 *   existed, for trackpad users who two-finger pan).
 *
 * No guessing whether the device is a mouse or a trackpad: the same event
 * always does the same thing (#278/#282).
 */
export function resolveWheelGesture(e: WheelInput, mode: ScrollWheelAction): WheelGesture {
  if (e.altKey) return "rotate";
  if (e.ctrlKey) return "zoom";
  if (mode === "pan") return "pan";
  if (e.shiftKey) return "pan";
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return "pan";
  return "zoom";
}

/** WheelEvent.deltaMode values. */
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

/** Pixels per line / page when the browser reports wheel deltas in lines or pages. */
const LINE_PX = 40;
const PAGE_PX = 800;

/** The biggest single-event delta that counts, so one fast flick can't jump wildly. */
const MAX_DELTA_PX = 100;

/**
 * Zoom per pixel of scroll. A Ctrl + scroll / pinch keeps the rate it always
 * had. A plain scroll is gentler: a notched mouse wheel sends about 100 px a
 * notch, which zooms about 1.22× here (1.49× at the pinch rate, too jumpy to
 * stop where you want), and a trackpad's stream of small deltas zooms smoothly.
 */
const PINCH_ZOOM_RATE = 0.004;
const SCROLL_ZOOM_RATE = 0.002;

/** Normalize a wheel delta to pixels (line / page modes) and clamp it. */
export function normalizedWheelDelta(delta: number, deltaMode: number): number {
  let px = delta;
  if (deltaMode === DOM_DELTA_LINE) px *= LINE_PX;
  else if (deltaMode === DOM_DELTA_PAGE) px *= PAGE_PX;
  return Math.max(-MAX_DELTA_PX, Math.min(MAX_DELTA_PX, px));
}

/**
 * The zoom multiplier for one wheel event: above 1 zooms in (scrolling up /
 * away from you), below 1 zooms out. `pinch` is true for Ctrl + scroll and
 * trackpad pinch.
 */
export function wheelZoomFactor(
  e: { deltaY: number; deltaMode: number },
  pinch: boolean,
): number {
  const rate = pinch ? PINCH_ZOOM_RATE : SCROLL_ZOOM_RATE;
  return Math.exp(-normalizedWheelDelta(e.deltaY, e.deltaMode) * rate);
}

/** What a mouse-down does in pan mode, before the normal click handling. */
export type PanModePress =
  /**
   * Fall through to the normal (select-mode) click handling: drag a node,
   * place a node, or a Ctrl / Cmd press on an instance (Ctrl+drag clones).
   */
  | "default"
  /** Cmd / Ctrl + drag on empty canvas zooms by dragging. */
  | "zoom-drag"
  /** Alt + drag off a node draws a zoom box, as in select mode. */
  | "zoom-box"
  /** Drag pans the view; releasing without moving is a click (select / deselect). */
  | "pan";

export interface PanModePressInput {
  /**
   * The press landed on something a plain drag edits in select mode: a node
   * of a user instance, or a corner of the selected instance's box (scale).
   */
  onEditHandle: boolean;
  /**
   * The press landed on something select mode treats as a hit: any instance
   * (a node, user or predicted, or near its center), a bounding box, or, with
   * Alt, a Compare Model Predictions pose.
   */
  onAnnotation: boolean;
  /** Node placement mode is on: a click places the next node. */
  placingNodes: boolean;
  /** Cmd or Ctrl is held (pan mode's zoom-drag modifier; Ctrl+drag also clones). */
  zoomDragModifier: boolean;
  /** The Alt + drag zoom-box gesture (`isZoomBoxGesture`). */
  zoomBoxGesture: boolean;
}

/**
 * Route a pan-mode mouse-down. Gestures mean the same as in select mode
 * wherever they can; pan mode only takes over what select mode does on empty
 * canvas.
 *
 * - A plain drag on an edit handle (user node, scale corner) edits, and a
 *   placement click places, as in select mode.
 * - A modified press on an annotation does what select mode does: Ctrl+drag
 *   clones, Alt+drag moves the instance, Alt+click picks a model's pose. On
 *   empty canvas, Cmd / Ctrl + drag zooms by dragging (pan mode's own gesture;
 *   select mode draws a selection box there) and Alt + drag draws a zoom box.
 *   So for the one real overlap (Ctrl+drag: zoom vs. clone) what's under the
 *   pointer decides.
 * - Any other press pans; a click without moving selects (see the caller).
 */
export function panModePress(p: PanModePressInput): PanModePress {
  if (p.placingNodes || p.onEditHandle) return "default";
  if (p.zoomDragModifier) return p.onAnnotation ? "default" : "zoom-drag";
  if (p.zoomBoxGesture) return p.onAnnotation ? "default" : "zoom-box";
  return "pan";
}

/**
 * How far (screen px) a pan-mode press may move and still count as a click,
 * which selects what's under it (or clears the selection) like a click in
 * select mode.
 */
export const PAN_CLICK_MAX_MOVE_PX = 4;
