/**
 * The Preferences window must never take the app down: a saved page this
 * version doesn't have is ignored, and an error inside the window closes the
 * window only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, act } from "@testing-library/react";

// Read once, when the store loads, so it has to be there before the import.
localStorage.setItem("sleap-app-preferences-window", "a-page-from-another-version");
const { usePreferencesStore } = await import("@/stores/preferencesStore");
const initialPage = usePreferencesStore.getState().page;
const { PreferencesWindow } = await import("@/components/preferences/PreferencesWindow");
const { getPage, SETTINGS_PAGES } = await import("@/lib/settings/pageList");
const { getSetting } = await import("@/lib/settings/registry");

const open = () => act(() => usePreferencesStore.getState().openPreferences());

describe("a saved page this version doesn't have", () => {
  afterEach(() => {
    cleanup();
    act(() => usePreferencesStore.getState().closePreferences());
  });

  it("is ignored when the store loads", () => {
    expect(initialPage).toBe("display");
  });

  it("falls back to the first page", () => {
    expect(getPage("gone" as never).id).toBe(SETTINGS_PAGES[0].id);
  });

  it("still opens the window", () => {
    usePreferencesStore.setState({ page: "gone" as never });
    open();
    render(<PreferencesWindow />);
    expect(screen.getByRole("heading", { name: SETTINGS_PAGES[0].title })).toBeTruthy();
  });
});

describe("an error inside the window", () => {
  const def = getSetting("display.predictedEdgesDashed")!;
  const hidden = def.hidden;
  const consoleError = console.error;
  beforeEach(() => {
    console.error = vi.fn();
    act(() => usePreferencesStore.getState().setPage("display"));
  });
  afterEach(() => {
    def.hidden = hidden;
    console.error = consoleError;
    cleanup();
  });

  it("closes the window, leaves the app up, and lets it reopen", () => {
    def.hidden = () => {
      throw new Error("broken setting");
    };
    render(
      <>
        <p>the app</p>
        <PreferencesWindow />
      </>,
    );
    open();
    expect(screen.getByText("the app")).toBeTruthy();
    expect(usePreferencesStore.getState().open).toBe(false);
    expect(screen.queryByRole("dialog", { name: "Preferences" })).toBeNull();

    // Reopening starts on a page that didn't fail.
    open();
    expect(screen.getByRole("dialog", { name: "Preferences" })).toBeTruthy();
    expect(usePreferencesStore.getState().page).toBe("general");
    act(() => usePreferencesStore.getState().closePreferences());
  });
});
