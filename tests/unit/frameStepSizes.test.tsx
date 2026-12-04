/**
 * Settable medium / large frame step sizes (PyQt SLEAP's "medium step size" /
 * "large step size" preferences, fixed at 10 / 100 in sleap-app before):
 * Preferences ▸ Navigation (Go ▸ Frame Step Sizes… opens it there) sets them, Ctrl(+Shift)+arrow uses them, and they are
 * saved with the other preferences.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll } from "../bun-test";
import { renderHook, cleanup, act } from "@testing-library/react";
import { useAppStore, PERSISTED_KEYS, type AppState } from "@/stores/appStore";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { parseStepSize } from "@/lib/preferences";
import { MAX_STEP_SIZE } from "@/lib/shortcuts";
import { usePreferencesStore } from "@/stores/preferencesStore";

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
});
afterEach(() => cleanup());

describe("step size defaults and persistence", () => {
  // A fresh install keeps PyQt's 10 / 100.
  it("defaults to 10 and 100 frames", () => {
    expect(useAppStore.getState().mediumStepSize).toBe(10);
    expect(useAppStore.getState().largeStepSize).toBe(100);
  });

  // They must survive a restart like the other preferences.
  it("is saved with the preferences", () => {
    expect(PERSISTED_KEYS).toContain("mediumStepSize");
    expect(PERSISTED_KEYS).toContain("largeStepSize");
  });

  // A hand-edited or corrupt saved value must not break Ctrl+arrow.
  it("falls back to the default when a saved value is unusable", () => {
    const merge = useAppStore.persist.getOptions().merge!;
    const current = useAppStore.getInitialState();
    const bad = merge({ mediumStepSize: "abc", largeStepSize: 0 }, current) as AppState;
    expect(bad.mediumStepSize).toBe(10);
    expect(bad.largeStepSize).toBe(100);
    const good = merge({ mediumStepSize: 5, largeStepSize: 250 }, current) as AppState;
    expect(good.mediumStepSize).toBe(5);
    expect(good.largeStepSize).toBe(250);
  });
});

describe("parseStepSize", () => {
  // Only whole, positive frame counts make sense as a jump.
  it("accepts whole numbers from 1 up to the limit", () => {
    expect(parseStepSize("1")).toBe(1);
    expect(parseStepSize(" 25 ")).toBe(25);
    expect(parseStepSize(String(MAX_STEP_SIZE))).toBe(MAX_STEP_SIZE);
  });

  // Anything else is refused so the dialog can say so.
  it("rejects zero, negatives, decimals, empty and huge values", () => {
    for (const bad of ["0", "-5", "2.5", "", "ten", "1e3", String(MAX_STEP_SIZE + 1)]) {
      expect(parseStepSize(bad)).toBeNull();
    }
  });
});

describe("Ctrl+arrow uses the step size preferences", () => {
  const isMac = /Mac|iPod|iPhone|iPad/.test(navigator.platform);
  const press = (shiftKey: boolean, key: "ArrowRight" | "ArrowLeft") =>
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          code: key,
          shiftKey,
          metaKey: isMac,
          ctrlKey: !isMac,
          bubbles: true,
        }),
      );
    });

  // The shortcuts used to jump a hard-coded 10 / 100 frames.
  it("jumps by the medium and large step sizes the user set", () => {
    const steps: number[] = [];
    useAppStore.setState({
      mediumStepSize: 7,
      largeStepSize: 300,
      incrementFrameIdx: (step: number) => {
        steps.push(step);
      },
    });
    renderHook(() => useKeyboardShortcuts());
    press(false, "ArrowRight");
    press(false, "ArrowLeft");
    press(true, "ArrowRight");
    press(true, "ArrowLeft");
    expect(steps).toEqual([7, -7, 300, -300]);
  });

  // ⌘←/→ in a text field (like this dialog's own step fields) moves the caret;
  // it used to also jump frames behind the dialog and swallow the keystroke.
  it("leaves the keys to a focused text field", () => {
    const steps: number[] = [];
    useAppStore.setState({ incrementFrameIdx: (step: number) => void steps.push(step) });
    renderHook(() => useKeyboardShortcuts());
    const input = document.createElement("input");
    document.body.appendChild(input);
    for (const shiftKey of [false, true]) {
      const ev = new KeyboardEvent("keydown", {
        key: "ArrowRight",
        code: "ArrowRight",
        shiftKey,
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        input.dispatchEvent(ev);
      });
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(steps).toEqual([]);
    input.remove();
  });
});

describe("the step size settings in Preferences", () => {
  beforeEach(() => {
    localStorage.clear();
    usePreferencesStore.setState({ history: [], toast: null, flash: null, saveError: null });
  });

  // They replace the old Frame Step Sizes dialog: a change applies at once.
  it("applies a new step size at once", async () => {
    const apply = usePreferencesStore.getState().applySetting;
    expect(await apply("navigation.mediumStepSize", 15)).toBeNull();
    expect(await apply("navigation.largeStepSize", 500)).toBeNull();
    expect(useAppStore.getState().mediumStepSize).toBe(15);
    expect(useAppStore.getState().largeStepSize).toBe(500);
  });

  // A bad value is refused with the reason and the old one stays in force.
  it("refuses a step size that isn't a whole number of frames", async () => {
    const error = await usePreferencesStore.getState().applySetting("navigation.mediumStepSize", 0);
    expect(error).toMatch(/whole number of frames/);
    expect(useAppStore.getState().mediumStepSize).toBe(10);
  });
});
