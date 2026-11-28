/**
 * WelcomeScreen onboarding & layout tests:
 * - No redundant one-time "New to SLEAP?" hints toast next to the main card,
 *   keeping the New/Open Project card centered under the SLEAP logo.
 * - Surfacing a lightweight guided-tutorial CTA below the card that starts the
 *   interactive walkthrough via `requestStartTutorial` (distinct from the
 *   `Show labeling hints` checkbox).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";

vi.mock("@/hooks/useFileIO", () => ({
  useFileIO: () => ({
    openProject: vi.fn(),
    openFromDrop: vi.fn(),
    loading: false,
    error: null,
  }),
}));

vi.mock("@/lib/recoverableDrafts", () => ({
  loadRecoverableDrafts: async () => [],
}));

function resetStore() {
  useAppStore.setState(useAppStore.getInitialState());
}

describe("WelcomeScreen tutorial CTA and hints separation", () => {
  beforeEach(() => {
    cleanup();
    resetStore();
  });

  afterEach(cleanup);

  it("keeps the main New/Open card centered without rendering the redundant hints toast", async () => {
    useAppStore.setState({ hasSeenLabelingHintsPrompt: false });
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    const mainCard = screen.getByTestId("welcome-main-card");
    expect(mainCard).toBeInTheDocument();
    expect(screen.queryByTestId("welcome-hints-prompt")).not.toBeInTheDocument();

    // Main card sits inside the centered vertical column with no sibling toast
    // pushing it sideways.
    const column = mainCard.parentElement!;
    expect(column.className).toContain("flex-col");
    expect(column.className).toContain("items-center");
  });

  it("starts the guided tutorial from the WelcomeScreen CTA without toggling labeling hints", async () => {
    useAppStore.setState({ projectLoaded: false, showLabelingHints: false, tutorialActive: false });
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    const tutorialBtn = screen.getByTestId("welcome-tutorial-button");
    expect(tutorialBtn).toBeEnabled();
    expect(tutorialBtn.textContent).toMatch(/guided tutorial/i);

    await act(async () => {
      fireEvent.click(tutorialBtn);
    });

    expect(useAppStore.getState().tutorialActive).toBe(true);
    expect(useAppStore.getState().showLabelingHints).toBe(false);
    expect(tutorialBtn).toBeDisabled();
  });

  it("keeps the Show labeling hints checkbox working independently", async () => {
    useAppStore.setState({ showLabelingHints: true, tutorialActive: false });
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    const checkbox = screen.getByRole("checkbox", { name: /show labeling hints/i });
    expect(checkbox).toBeChecked();

    fireEvent.click(checkbox);
    expect(useAppStore.getState().showLabelingHints).toBe(false);
    expect(useAppStore.getState().tutorialActive).toBe(false);
  });
});
