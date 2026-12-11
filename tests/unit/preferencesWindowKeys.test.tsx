/**
 * Keys in the Preferences window: an open dropdown takes its own Esc, and a
 * key pressed here never acts on the project when it's released.
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { PreferencesWindow } from "@/components/preferences/PreferencesWindow";

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ open: false, history: [], toast: null, flash: null, saveError: null, query: "", changedOnly: false });
  act(() => usePreferencesStore.getState().openPreferences({ page: "display" }));
  render(<PreferencesWindow />);
});
afterEach(() => cleanup());

const dialog = () => screen.getByRole("dialog", { name: "Preferences" });

/** The keys of the events of `type` that reach the app's handlers while `run` runs. */
function reaching(type: "keydown" | "keyup", run: () => void): string[] {
  const seen: string[] = [];
  const on = (e: Event) => seen.push((e as KeyboardEvent).code);
  window.addEventListener(type, on);
  try {
    run();
  } finally {
    window.removeEventListener(type, on);
  }
  return seen;
}

describe("Esc in an open dropdown", () => {
  it("closes the dropdown, not the window; the next Esc closes the window", () => {
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Palette" }), { key: "Enter", code: "Enter" });
    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "Escape", code: "Escape" });
    expect(usePreferencesStore.getState().open).toBe(true);
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.keyDown(dialog(), { key: "Escape", code: "Escape" });
    expect(usePreferencesStore.getState().open).toBe(false);
  });
});

describe("releasing a key", () => {
  it("stays in the window when the key was pressed there", () => {
    const sw = screen.getByRole("switch", { name: "Dashed prediction edges" });
    const seen = reaching("keyup", () => {
      fireEvent.keyDown(sw, { key: " ", code: "Space" });
      fireEvent.keyUp(sw, { key: " ", code: "Space" });
    });
    expect(seen).toEqual([]);
  });

  it("reaches the app for a key pressed before the window had focus, so it isn't stuck down", () => {
    // Ctrl+, opens the window; Ctrl is let go with the window focused.
    const seen = reaching("keyup", () => fireEvent.keyUp(dialog(), { key: "Control", code: "ControlLeft" }));
    expect(seen).toEqual(["ControlLeft"]);
    expect(reaching("keyup", () => fireEvent.keyUp(dialog(), { key: " ", code: "Space" }))).toEqual(["Space"]);
  });
});
