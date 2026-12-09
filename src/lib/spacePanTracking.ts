/**
 * Cross-cutting flag distinguishing a plain tap of Space (Play/Pause by
 * default, or the next/prev suggestion keys if the user binds Space to them,
 * as in legacy SLEAP) from a hold-Space-then-drag pan gesture (which should
 * not also toggle playback or jump frames).
 *
 * Space triggers independent behaviors in this app: the global Space-tap
 * shortcuts (useKeyboardShortcuts.ts, lib/spaceTap.ts) and VideoPlayer's
 * temporary hold-to-pan mode. Both listen to the same physical key, so
 * without this flag, merely pressing Space to start a pan-drag would also
 * fire the tap action out from under the drag.
 *
 * VideoPlayer.tsx sets this when a mouse-drag starts while Space is held, and
 * clears it on a fresh press; useKeyboardShortcuts.ts's Space-release handlers
 * read it to decide whether the tap action should actually fire.
 */
export const spacePanState = { draggedWhileHeld: false };
