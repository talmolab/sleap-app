/**
 * Search Menus also finds settings, so one that moved from a menu to
 * Preferences is still found by the name it had there.
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { MenuSearchDialog } from "@/components/dialogs/MenuSearchDialog";

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ open: false });
  render(<MenuSearchDialog />);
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

  it("lists only menu commands until something is typed", () => {
    expect(screen.queryByText("Panels on the")).toBeNull();
  });
});
