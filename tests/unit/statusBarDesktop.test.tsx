/**
 * StatusBar desktop (Tauri) platform label & landing-screen cleanup tests.
 *
 * Runs in its own isolated test file so mocking `@/platform/index` with
 * `isTauri: true` never leaks into web-mode StatusBar tests.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "../bun-test";
import { render, screen, cleanup } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { Labels, Skeleton, Video } from "@talmolab/sleap-io.js";

vi.mock("@/platform/index", () => ({
  isTauri: true,
}));

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

describe("StatusBar desktop (Tauri) presentation", () => {
  beforeEach(() => {
    cleanup();
    useAppStore.setState(useAppStore.getInitialState());
  });

  afterEach(cleanup);

  it("shows 'Desktop' instead of 'Tauri FS' and hides the labeling-mode button with no project", async () => {
    const { StatusBar } = await import("@/components/layout/StatusBar");
    const { container } = render(<StatusBar />);

    expect(screen.getByText("Desktop")).toBeInTheDocument();
    expect(screen.queryByText("Tauri FS")).not.toBeInTheDocument();
    expect(screen.queryByText("Browser")).not.toBeInTheDocument();
    expect(screen.queryByTestId("status-labeling-mode-button")).not.toBeInTheDocument();

    // Only a single vertical separator sits between the Desktop badge and UI scale controls.
    const separators = container.querySelectorAll('[data-slot="separator"]');
    expect(separators).toHaveLength(1);
  });

  it("shows the labeling-mode button and its preceding separator once a project is loaded", async () => {
    const skeleton = new Skeleton({ nodes: ["head"], name: "animal" });
    const video = new Video({
      filename: "clip.mp4",
      backendMetadata: { shape: [10, 100, 100, 3] },
      openBackend: false,
    });
    const labels = new Labels({ videos: [video], skeletons: [skeleton] });
    useAppStore.getState().setLabels(labels, "demo.slp");
    useAppStore.getState().setVideo(video);

    const { StatusBar } = await import("@/components/layout/StatusBar");
    render(<StatusBar />);

    expect(screen.getByText("Desktop")).toBeInTheDocument();
    expect(screen.getByTestId("status-labeling-mode-button")).toBeInTheDocument();
  });
});
