/**
 * Web-mode UI tests confirming Recent Projects stays hidden in browser builds
 * (both WelcomeScreen's `Open Project ▾` dropdown and `MenuBar`'s File menu).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";

vi.mock("@/lib/platform", () => ({
  isTauri: false,
  isMac: false,
  modKey: "Ctrl",
  altKey: "Alt",
}));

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

const { useAppStore } = await import("@/stores/appStore");
const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
const { MenuBar } = await import("@/components/layout/MenuBar");

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture ??= () => false;
  proto.setPointerCapture ??= () => {};
  proto.releasePointerCapture ??= () => {};
  proto.scrollIntoView ??= () => {};
});

beforeEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
});

afterEach(cleanup);

describe("Recent Projects stays hidden in web builds", () => {
  it("hides RecentProjectsMenuItems in WelcomeScreen and Open Recent in MenuBar even if store has entries", async () => {
    useAppStore.setState({
      recentProjects: [
        { path: "/Users/alice/exp/labels.slp", name: "labels.slp", lastOpenedAt: 10 },
      ],
    });

    await act(async () => {
      render(<WelcomeScreen />);
    });
    act(() => {
      fireEvent.pointerDown(screen.getByRole("button", { name: "More ways to start" }), {
        button: 0,
        ctrlKey: false,
      });
    });
    expect(screen.getByText("Open from SLEAP Share / URL…")).toBeInTheDocument();
    expect(screen.queryByText("Recent Projects")).toBeNull();
    expect(screen.queryByText("labels.slp")).toBeNull();
    cleanup();

    render(<MenuBar />);
    act(() => {
      fireEvent.pointerDown(screen.getByRole("menuitem", { name: "File" }), {
        button: 0,
        ctrlKey: false,
      });
    });
    expect(screen.queryByText("Open Recent")).toBeNull();
  });
});
