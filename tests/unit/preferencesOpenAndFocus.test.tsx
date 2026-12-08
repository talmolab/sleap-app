/**
 * Opening Preferences when it's already open focuses it instead of closing
 * it; only a key pressed in the window closes it, and Ctrl/⌘+S there neither
 * saves the project nor asks the browser to save the page.
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { render, screen, fireEvent, cleanup, act, createEvent } from "@testing-library/react";
import { isMac } from "@/lib/platform";
import { useAppStore } from "@/stores/appStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { currentAppMenu } from "@/lib/menu/useAppMenu";
import { menuItemForAction } from "@/lib/menu/menuShortcuts";
import { PreferencesWindow } from "@/components/preferences/PreferencesWindow";

const mod = isMac ? { metaKey: true } : { ctrlKey: true };
const isOpen = () => usePreferencesStore.getState().open;
const dialog = () => screen.getByRole("dialog", { name: "Preferences" });
const runMenuItem = () => act(() => void menuItemForAction(currentAppMenu(), "preferences")!.run());

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ open: false, history: [], toast: null, query: "", changedOnly: false });
  render(
    <>
      <button>elsewhere</button>
      <PreferencesWindow />
    </>,
  );
});
afterEach(() => cleanup());

describe("File ▸ Preferences…", () => {
  it("opens the window and focuses it", () => {
    runMenuItem();
    expect(isOpen()).toBe(true);
    expect(document.activeElement).toBe(dialog());
  });

  it("focuses an open window instead of closing it", () => {
    runMenuItem();
    fireEvent.pointerDown(screen.getByText("elsewhere"));
    act(() => screen.getByText("elsewhere").focus());
    expect(dialog().contains(document.activeElement)).toBe(false);
    runMenuItem();
    expect(isOpen()).toBe(true);
    expect(document.activeElement).toBe(dialog());
  });

  it("keeps focus when a closing menu hands it back, but not from a click", () => {
    runMenuItem();
    act(() => screen.getByText("elsewhere").focus());
    expect(document.activeElement).toBe(dialog());
    fireEvent.pointerDown(screen.getByText("elsewhere"));
    act(() => screen.getByText("elsewhere").focus());
    expect(document.activeElement).toBe(screen.getByText("elsewhere"));
  });

  it("leaves focus on a field of the window that has it", () => {
    runMenuItem();
    const search = screen.getByRole("textbox", { name: "Search settings" });
    act(() => search.focus());
    runMenuItem();
    expect(document.activeElement).toBe(search);
  });
});

describe("keys in the window", () => {
  it("closes it with the Preferences key", () => {
    runMenuItem();
    fireEvent.keyDown(dialog(), { key: ",", code: "Comma", ...mod });
    expect(isOpen()).toBe(false);
  });

  it("does nothing with Ctrl/⌘+S", () => {
    runMenuItem();
    let reached = false;
    const on = () => {
      reached = true;
    };
    window.addEventListener("keydown", on);
    const e = createEvent.keyDown(dialog(), { key: "s", code: "KeyS", ...mod });
    fireEvent(dialog(), e);
    window.removeEventListener("keydown", on);
    expect(reached).toBe(false);
    expect(e.defaultPrevented).toBe(true);
    expect(isOpen()).toBe(true);
  });
});
