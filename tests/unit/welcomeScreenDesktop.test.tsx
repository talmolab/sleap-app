/**
 * Desktop (`isTauri: true`) WelcomeScreen & Environment drawer tests:
 * - Bottom-right Environment button is visible when the drawer is closed,
 *   hidden while the drawer is open (both via click and during the tutorial's
 *   CHECK_ENVIRONMENT_STEP), and reappears when closed.
 * - WelcomeEnvironmentsPanel renders a single "Environment" header (never
 *   doubled) with working Refresh and Close buttons.
 * - EnvironmentPanel rendered standalone (Sidebar mode) exposes Refresh without
 *   repeating an "Environment" title.
 * - Desktop `windowDragActive` activates the Welcome drop overlay.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { CHECK_ENVIRONMENT_STEP } from "@/lib/tutorial/steps";

vi.mock("@/platform/index", () => ({ isTauri: true }));
vi.mock("@/lib/platform", () => ({
  isTauri: true,
  isMac: false,
  modKey: "Ctrl",
  altKey: "Alt",
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.2.0" }));
vi.mock("@/lib/updateCheckCache", () => ({ checkUpdateCached: async () => null }));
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

const mockRefresh = vi.fn();

function resetStores() {
  useAppStore.setState(useAppStore.getInitialState());
  mockRefresh.mockReset();
  useEnvironmentStore.setState({
    ...useEnvironmentStore.getInitialState(),
    detectionStatus: "done",
    refresh: async () => {
      mockRefresh();
    },
  });
}

describe("WelcomeScreen & Environment drawer (desktop)", () => {
  beforeEach(() => {
    cleanup();
    resetStores();
  });

  afterEach(cleanup);

  it("hides the Environment corner button while the drawer is open and avoids duplicate Environment headers", async () => {
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    // Closed: corner button visible, drawer not mounted.
    const cornerBtn = screen.getByRole("button", { name: /Environment/i });
    expect(cornerBtn).toBeInTheDocument();
    expect(
      screen.queryByTestId("welcome-environments-panel"),
    ).not.toBeInTheDocument();

    // Open drawer: corner button hidden so it cannot float over the open drawer.
    await act(async () => {
      fireEvent.click(cornerBtn);
    });
    const drawer = screen.getByTestId("welcome-environments-panel");
    expect(drawer).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Environment$/i }),
    ).not.toBeInTheDocument();

    // Header title "Environment" appears exactly once inside the drawer.
    const envTitles = screen.getAllByText(/^Environment$/);
    expect(envTitles).toHaveLength(1);

    // Refresh button in the single drawer header triggers refresh.
    const refreshBtn = screen.getByTitle("Refresh environment detection");
    fireEvent.click(refreshBtn);
    expect(mockRefresh).toHaveBeenCalledTimes(1);

    // Close button closes drawer and brings back the corner button.
    const closeBtn = screen.getByRole("button", {
      name: /Close Environment panel/i,
    });
    await act(async () => {
      fireEvent.click(closeBtn);
    });
    expect(
      screen.queryByTestId("welcome-environments-panel"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Environment/i }),
    ).toBeInTheDocument();
  });

  it("also hides the Environment corner button when the tutorial opens the drawer", async () => {
    useAppStore.setState({
      tutorialActive: true,
      tutorialSteps: [CHECK_ENVIRONMENT_STEP],
      tutorialStepIndex: 0,
    });
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    expect(screen.getByTestId("welcome-environments-panel")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Environment$/i }),
    ).not.toBeInTheDocument();
  });

  it("renders EnvironmentPanel in Sidebar mode with Refresh and without repeating the Environment title", async () => {
    const { EnvironmentPanel } = await import(
      "@/components/panels/EnvironmentPanel"
    );
    await act(async () => {
      render(<EnvironmentPanel />);
    });

    // No duplicate "Environment" label inside the panel body (Sidebar supplies it).
    expect(screen.queryByText(/^Environment$/)).not.toBeInTheDocument();

    const refreshBtn = screen.getByTitle("Refresh environment detection");
    expect(refreshBtn).toBeInTheDocument();
    fireEvent.click(refreshBtn);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it("shows the Welcome drop overlay when desktop windowDragActive is true", async () => {
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    expect(screen.queryByTestId("welcome-drop-overlay")).not.toBeInTheDocument();
    act(() => {
      useAppStore.getState().setWindowDragActive(true);
    });
    expect(screen.getByTestId("welcome-drop-overlay")).toBeInTheDocument();
  });
});
