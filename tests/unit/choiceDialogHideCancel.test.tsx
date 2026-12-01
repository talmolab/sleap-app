/**
 * `hideCancel` on a choice prompt: the edit-list prompt (#274) has exactly two
 * answers (Shift / Keep as is), so it must not show a third "Cancel" button.
 */
import { describe, it, expect, beforeAll, afterEach } from "../bun-test";
import { render, screen, cleanup, act } from "@testing-library/react";
import { ChoiceDialog } from "@/components/dialogs/ChoiceDialog";
import { choiceDialog, useChoiceStore } from "@/stores/choiceStore";

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(() => {
  act(() => useChoiceStore.getState().respond(null));
  cleanup();
});

describe("ChoiceDialog hideCancel", () => {
  // Default prompts keep their Cancel button.
  it("shows Cancel by default", () => {
    render(<ChoiceDialog />);
    act(() => {
      void choiceDialog({ message: "m", options: [{ key: "a", label: "A" }] });
    });
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeNull();
  });

  // hideCancel leaves only the given options.
  it("hides Cancel when asked", () => {
    render(<ChoiceDialog />);
    act(() => {
      void choiceDialog({
        message: "m",
        options: [
          { key: "shift", label: "Shift" },
          { key: "keep", label: "Keep as is", primary: true },
        ],
        hideCancel: true,
      });
    });
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getByRole("button", { name: "Keep as is" })).not.toBeNull();
  });
});

describe("ChoiceDialog default focus", () => {
  // The highlighted (primary) option is the default: it takes focus on open,
  // so Enter picks it — not whichever button happens to come first.
  it("focuses the primary option, not the first button", async () => {
    render(<ChoiceDialog />);
    act(() => {
      void choiceDialog({
        message: "m",
        options: [
          { key: "shift", label: "Shift" },
          { key: "keep", label: "Keep as is", primary: true },
        ],
        hideCancel: true,
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Keep as is" }));
  });

  // With no primary option, Radix keeps focusing the first button (Cancel).
  it("leaves the default focus alone without a primary option", async () => {
    render(<ChoiceDialog />);
    act(() => {
      void choiceDialog({ message: "m", options: [{ key: "a", label: "A" }] });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
  });
});
