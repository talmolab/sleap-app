/**
 * A keyup the page never gets (macOS's ⌘⇧4 screenshot tool takes the keyboard
 * mid-press) left Shift "held", so the magnifier stayed on whenever the cursor
 * came back over the canvas. Mouse events report the real modifier state.
 */

import { describe, it, expect } from "../bun-test";
import { NOTHING_HELD, reconcileWithMouse } from "@/lib/heldKeys";

const up = { shiftKey: false, metaKey: false, ctrlKey: false };
const allHeld = { shift: true, cmd: true, space: true };

describe("reconcileWithMouse", () => {
  it("releases Shift and ⌘/Ctrl that are no longer down", () => {
    expect(reconcileWithMouse(allHeld, up)).toEqual({ shift: false, cmd: false, space: true });
  });

  it("keeps keys that are really still down", () => {
    expect(reconcileWithMouse(allHeld, { shiftKey: true, metaKey: true, ctrlKey: false })).toEqual(allHeld);
    expect(reconcileWithMouse(allHeld, { shiftKey: false, metaKey: false, ctrlKey: true }).cmd).toBe(true);
  });

  it("never turns a key on", () => {
    expect(reconcileWithMouse(NOTHING_HELD, { shiftKey: true, metaKey: true, ctrlKey: true })).toEqual(NOTHING_HELD);
  });

  // A mouse event can't say whether Space is down; leaving the window does.
  it("leaves Space alone", () => {
    expect(reconcileWithMouse({ shift: false, cmd: false, space: true }, up).space).toBe(true);
  });
});
