/**
 * Smart drag-and-drop routing on Welcome (`!projectLoaded`) and
 * `NewProjectDialog` pre-population via `newProjectSeedStore`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, waitFor, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { useNewProjectSeedStore } from "@/stores/newProjectSeedStore";

const mockToast = vi.fn();
const mockRouteSlpDrop = vi.fn(async () => {});

vi.mock("@/lib/notify", () => ({
  toast: Object.assign(mockToast, {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

vi.mock("@/lib/slpDrop", () => ({
  routeSlpDrop: mockRouteSlpDrop,
}));

function resetStores() {
  useAppStore.setState(useAppStore.getInitialState());
  useNewProjectSeedStore.setState({ pendingVideos: [] });
  mockToast.mockReset();
  mockRouteSlpDrop.mockReset();
}

describe("Welcome smart video drop -> NewProjectDialog pre-population", () => {
  beforeEach(() => {
    cleanup();
    resetStores();
  });

  afterEach(cleanup);

  it("routeDroppedPaths seeds NewProjectDialog with dropped video paths on Welcome", async () => {
    const { routeDroppedPaths } = await import("@/lib/windowDrop");
    const { NewProjectDialog } = await import(
      "@/components/dialogs/NewProjectDialog"
    );

    render(<NewProjectDialog />);

    await act(async () => {
      await routeDroppedPaths(["/data/exp/mice.mp4", "/data/exp/flies.avi"]);
    });

    expect(useAppStore.getState().newProjectDialogOpen).toBe(true);

    await waitFor(() => {
      expect(screen.getByText("mice.mp4")).toBeInTheDocument();
      expect(screen.getByText("flies.avi")).toBeInTheDocument();
    });

    // Seed store was drained once consumed by NewProjectDialog.
    expect(useNewProjectSeedStore.getState().pendingVideos).toHaveLength(0);

    // Closing and reopening starts fresh with an empty video list.
    act(() => {
      useAppStore.getState().setNewProjectDialogOpen(false);
    });
    act(() => {
      useAppStore.getState().setNewProjectDialogOpen(true);
    });
    await waitFor(() => {
      expect(screen.queryByText("mice.mp4")).not.toBeInTheDocument();
    });
  });

  it("routeDroppedPaths delegates .slp drops to routeSlpDrop and rejects unsupported files on Welcome", async () => {
    const { routeDroppedPaths } = await import("@/lib/windowDrop");

    await routeDroppedPaths(["/data/project.slp"]);
    expect(mockRouteSlpDrop).toHaveBeenCalledWith("/data/project.slp");
    expect(useAppStore.getState().newProjectDialogOpen).toBe(false);

    await routeDroppedPaths(["/data/readme.pdf"]);
    expect(useAppStore.getState().newProjectDialogOpen).toBe(false);
    expect(mockToast).toHaveBeenCalledWith(
      'Can\'t open "readme.pdf" — drop a .slp project or a supported video file.',
    );
  });

  it("routeDroppedFiles seeds NewProjectDialog with dropped browser video Files on Welcome", async () => {
    const { routeDroppedFiles } = await import("@/lib/windowDrop");
    const { NewProjectDialog } = await import(
      "@/components/dialogs/NewProjectDialog"
    );

    render(<NewProjectDialog />);

    const videoFile = new File(["bytes"], "trial_01.mp4", { type: "video/mp4" });
    await act(async () => {
      await routeDroppedFiles([videoFile]);
    });

    expect(useAppStore.getState().newProjectDialogOpen).toBe(true);
    await waitFor(() => {
      expect(screen.getByText("trial_01.mp4")).toBeInTheDocument();
    });
  });

  it("routeDroppedFiles rejects unsupported browser files on Welcome with a clear toast", async () => {
    const { routeDroppedFiles } = await import("@/lib/windowDrop");

    await routeDroppedFiles([new File(["hello"], "sheet.csv")]);
    expect(useAppStore.getState().newProjectDialogOpen).toBe(false);
    expect(mockToast).toHaveBeenCalledWith(
      'Can\'t open "sheet.csv" — drop a .slp project or a supported video file.',
    );
  });
});
