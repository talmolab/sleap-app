/**
 * The Preferences window: renders a page from the registry, applies a change
 * at once and says it was saved, offers Undo, marks changed settings, keeps
 * its key presses away from the app's shortcuts, and closes on Esc.
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { PreferencesWindow } from "@/components/preferences/PreferencesWindow";

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ open: false, history: [], toast: null, flash: null, saveError: null, query: "", changedOnly: false });
});
afterEach(() => cleanup());

function openAt(page: Parameters<ReturnType<typeof usePreferencesStore.getState>["openPreferences"]>[0]) {
  act(() => usePreferencesStore.getState().openPreferences(page));
  return render(<PreferencesWindow />);
}

describe("Preferences window", () => {
  it("renders nothing while closed", () => {
    const { container } = render(<PreferencesWindow />);
    expect(container.innerHTML).toBe("");
  });

  it("shows the page's intro, its guide link and its settings", () => {
    openAt({ page: "display" });
    expect(screen.getByRole("dialog", { name: "Preferences" })).toBeTruthy();
    expect(screen.getByText(/How poses, boxes and labels are drawn/)).toBeTruthy();
    expect(screen.getByText(/Guide: View & Display/)).toBeTruthy();
    expect(screen.getByText("Dashed prediction edges")).toBeTruthy();
    expect(screen.getByText("Draws predicted edges as dashed lines (Line edge style only).")).toBeTruthy();
  });

  it("applies a toggle at once, says it was saved, and offers Undo", async () => {
    openAt({ page: "display" });
    const sw = screen.getByRole("switch", { name: "Dashed prediction edges" });
    await act(async () => {
      fireEvent.click(sw);
    });
    await waitFor(() => expect(useAppStore.getState().predictedEdgesDashed).toBe(true));
    expect(screen.getByText("✓ Saved")).toBeTruthy();
    expect(screen.getByText(/All changes saved/)).toBeTruthy();
    expect(screen.getByText("Dashed prediction edges: Off → On")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reset Dashed prediction edges to its default" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    });
    expect(useAppStore.getState().predictedEdgesDashed).toBe(false);
  });

  it("refuses an invalid typed value and keeps the old one", async () => {
    openAt({ page: "navigation" });
    const input = screen.getByRole("textbox", { name: "Medium step" });
    fireEvent.change(input, { target: { value: "0" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(screen.getByRole("alert").textContent).toMatch(/Not saved\..*whole number.*previous value, 10 frames, is still in use/);
    expect(useAppStore.getState().mediumStepSize).toBe(10);
  });

  it("shows details with the default, other places and a docs link", () => {
    openAt({ page: "display" });
    fireEvent.click(screen.getByRole("button", { name: "Details for Show edges" }));
    expect(screen.getByText("View ▸ Show Edges")).toBeTruthy();
    expect(screen.getByText("Learn more")).toBeTruthy();
  });

  it("searches across pages", () => {
    openAt({ query: "frame step sizes" });
    expect(screen.getByText("Medium step")).toBeTruthy();
    expect(screen.queryByText("Dashed prediction edges")).toBeNull();
  });

  it("keeps key presses from reaching the app and closes on Esc", () => {
    openAt({ page: "display" });
    let reached = false;
    const onKey = () => {
      reached = true;
    };
    window.addEventListener("keydown", onKey);
    try {
      fireEvent.keyDown(screen.getByRole("dialog", { name: "Preferences" }), { key: "ArrowRight" });
      expect(reached).toBe(false);
      fireEvent.keyDown(screen.getByRole("dialog", { name: "Preferences" }), { key: "Escape" });
      expect(usePreferencesStore.getState().open).toBe(false);
    } finally {
      window.removeEventListener("keydown", onKey);
    }
  });
});
