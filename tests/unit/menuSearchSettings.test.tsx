/**
 * Search Menus also finds settings, so one that moved from a menu to
 * Preferences is still found by the name it had there.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { getSetting } from "@/lib/settings/registry";
import { MenuSearchDialog } from "@/components/dialogs/MenuSearchDialog";

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ open: false });
  render(
    <>
      <p>the app</p>
      <MenuSearchDialog />
    </>,
  );
  act(() => useAppStore.getState().setMenuSearchDialogOpen(true));
});
afterEach(() => cleanup());

const type = (value: string) =>
  fireEvent.change(screen.getByRole("textbox", { name: "Filter menu commands" }), { target: { value } });

describe("settings in Search Menus", () => {
  it("finds a setting by its old menu name and opens Preferences there", async () => {
    type("sidebar on left");
    fireEvent.click(screen.getByText("Panels on the"));
    await waitFor(() => expect(usePreferencesStore.getState().open).toBe(true));
    expect(usePreferencesStore.getState().focusId).toBe("general.sidebarSide");
  });

  it("leaves out a setting whose check fails, and keeps the rest", () => {
    const def = getSetting("display.predictedEdgesDashed")!;
    const hidden = def.hidden;
    const consoleError = console.error;
    console.error = vi.fn();
    def.hidden = () => {
      throw new Error("broken setting");
    };
    try {
      type("bold");
      expect(screen.queryByText("Dashed prediction edges")).toBeNull();
      type("marker size");
      expect(screen.getByText("Marker size")).toBeTruthy();
    } finally {
      def.hidden = hidden;
      console.error = consoleError;
    }
  });

  it("closes, leaving the app up, if the search itself fails, and can be opened again", () => {
    const def = getSetting("display.predictedEdgesDashed")!;
    const label = Object.getOwnPropertyDescriptor(def, "label")!;
    const consoleError = console.error;
    console.error = vi.fn();
    Object.defineProperty(def, "label", {
      configurable: true,
      get: () => {
        throw new Error("broken setting");
      },
    });
    try {
      type("marker");
      expect(screen.getByText("the app")).toBeTruthy();
      expect(useAppStore.getState().menuSearchDialogOpen).toBe(false);
    } finally {
      Object.defineProperty(def, "label", label);
      console.error = consoleError;
    }
    act(() => useAppStore.getState().setMenuSearchDialogOpen(true));
    type("marker size");
    expect(screen.getByText("Marker size")).toBeTruthy();
  });

  it("lists only menu commands until something is typed", () => {
    expect(screen.queryByText("Panels on the")).toBeNull();
  });
});
