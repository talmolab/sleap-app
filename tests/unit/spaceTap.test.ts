import { describe, expect, it } from "bun:test";
import {
  createSpacePlayPause,
  isSpaceTap,
  SPACE_DOUBLE_TAP_MS,
  SPACE_TAP_MAX_MS,
} from "@/lib/spaceTap";

/** A controller on a fake clock and a fake player. */
function setup() {
  const state = { t: 0, playing: false, frame: 10, dragged: false, restored: [] as Array<[boolean, number]> };
  const ctl = createSpacePlayPause({
    now: () => state.t,
    isPlaying: () => state.playing,
    frameIdx: () => state.frame,
    togglePlay: () => {
      state.playing = !state.playing;
    },
    restore: (playing, frame) => {
      state.restored.push([playing, frame]);
      state.playing = playing;
      state.frame = frame;
    },
    draggedWhileHeld: () => state.dragged,
  });
  const tap = (holdMs: number) => {
    ctl.press();
    state.t += holdMs;
    return ctl.release();
  };
  return { state, ctl, tap };
}

describe("isSpaceTap", () => {
  it("is a tap when released quickly without a drag", () => {
    expect(isSpaceTap(80, false)).toBe(true);
    expect(isSpaceTap(SPACE_TAP_MAX_MS, false)).toBe(true);
  });

  it("is a hold when held longer or dragged", () => {
    expect(isSpaceTap(SPACE_TAP_MAX_MS + 1, false)).toBe(false);
    expect(isSpaceTap(50, true)).toBe(false);
  });
});

describe("Space Play/Pause", () => {
  it("toggles playback on a tap, on release", () => {
    const { state, ctl } = setup();
    ctl.press();
    expect(state.playing).toBe(false); // nothing on press
    state.t += 100;
    expect(ctl.release()).toBe(true);
    expect(state.playing).toBe(true);
    state.t += 1000;
    ctl.press();
    state.t += 100;
    ctl.release();
    expect(state.playing).toBe(false);
  });

  it("leaves playback alone after a hold", () => {
    const { state, tap } = setup();
    expect(tap(SPACE_TAP_MAX_MS + 200)).toBe(false);
    expect(state.playing).toBe(false);
  });

  it("leaves playback alone after a pan-drag while held", () => {
    const { state, ctl } = setup();
    ctl.press();
    state.dragged = true;
    state.t += 100;
    expect(ctl.release()).toBe(false);
    expect(state.playing).toBe(false);
  });

  it("a double tap only zooms: the second press undoes the first tap", () => {
    const { state, ctl, tap } = setup();
    tap(60); // starts playing...
    expect(state.playing).toBe(true);
    state.frame = 14; // ...and playback moves on a few frames
    state.t += 60;
    ctl.press(); // second press within the double-tap window
    expect(state.restored).toEqual([[false, 10]]);
    expect(state.playing).toBe(false);
    expect(state.frame).toBe(10);
    state.t += 60;
    expect(ctl.release()).toBe(false); // the second release does nothing
    expect(state.playing).toBe(false);
  });

  it("a double tap while playing keeps playing", () => {
    const { state, ctl, tap } = setup();
    state.playing = true;
    tap(60); // pauses
    expect(state.playing).toBe(false);
    state.t += 60;
    ctl.press();
    expect(state.playing).toBe(true);
    state.t += 60;
    ctl.release();
    expect(state.playing).toBe(true);
  });

  it("two taps far enough apart toggle twice", () => {
    const { state, tap } = setup();
    tap(60);
    state.t += SPACE_DOUBLE_TAP_MS + 50;
    tap(60);
    expect(state.playing).toBe(false);
    expect(state.restored).toEqual([]);
  });

  it("ignores a release with no press (focus came from elsewhere)", () => {
    const { state, ctl } = setup();
    expect(ctl.release()).toBe(false);
    expect(state.playing).toBe(false);
  });
});
