/**
 * Desktop UI tests for Recent Projects in WelcomeScreen's `Open Project ▾`
 * dropdown (`RecentProjectsMenuItems`) and the in-window `MenuBar` (`File ▸ Open Recent`).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";

import * as realPlatform from "@/platform/index";

const openedPaths: string[] = [];

vi.mock("@/lib/platform", () => ({
  isTauri: true,
  isMac: false,
  modKey: "Ctrl",
  altKey: "Alt",
}));

vi.mock("@/platform/index", () => ({
  ...realPlatform,
  isTauri: true,
  getPlatform: async () => ({
    isTauri: true,
    exists: async () => true,
  }),
}));

vi.mock("@/lib/windowRouting", () => ({
  openOrFocusPath: async (path: string) => {
    openedPaths.push(path);
  },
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
  openedPaths.length = 0;
  useAppStore.setState(useAppStore.getInitialState());
});

afterEach(cleanup);

function openWelcomeDropdown() {
  const trigger = screen.getByRole("button", { name: "More ways to start" });
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  });
}

describe("WelcomeScreen RecentProjectsMenuItems (desktop)", () => {
  it("renders nothing extra when recentProjects is empty", async () => {
    await act(async () => {
      render(<WelcomeScreen />);
    });
    openWelcomeDropdown();
    expect(screen.getByText("Open from SLEAP Share / URL…")).toBeInTheDocument();
    expect(screen.queryByText("Recent Projects")).toBeNull();
    expect(screen.queryByText("Clear recent")).toBeNull();
  });

  it("lists recent projects with folder subtitles, opens on click, and clears on Clear recent", async () => {
    useAppStore.setState({
      recentProjects: [
        { path: "/Users/alice/projects/mice/session.slp", name: "session.slp", lastOpenedAt: 200 },
        { path: "C:\\Users\\Bob\\Lab\\flies.pkg.slp", name: "flies.pkg.slp", lastOpenedAt: 100 },
      ],
    });

    await act(async () => {
      render(<WelcomeScreen />);
    });
    openWelcomeDropdown();

    expect(screen.getByText("Recent Projects")).toBeInTheDocument();
    expect(screen.getByText("session.slp")).toBeInTheDocument();
    expect(screen.getByText("~/projects/mice")).toBeInTheDocument();
    expect(screen.getByText("flies.pkg.slp")).toBeInTheDocument();
    expect(screen.getByText("~\\Lab")).toBeInTheDocument();

    const firstItem = screen.getByText("session.slp").closest('[role="menuitem"]')!;
    expect(firstItem.getAttribute("title")).toBe("/Users/alice/projects/mice/session.slp");
    await act(async () => {
      fireEvent.click(firstItem);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(openedPaths).toEqual(["/Users/alice/projects/mice/session.slp"]);

    // Re-open dropdown and click Clear recent.
    openWelcomeDropdown();
    act(() => {
      fireEvent.click(screen.getByText("Clear recent"));
    });
    expect(useAppStore.getState().recentProjects).toEqual([]);
  });
});

describe("MenuBar File ▸ Open Recent (desktop)", () => {
  it("shows disabled Open Recent when empty and enabled when populated", () => {
    render(<MenuBar />);
    act(() => {
      fireEvent.pointerDown(screen.getByRole("menuitem", { name: "File" }), {
        button: 0,
        ctrlKey: false,
      });
    });
    const triggerEmpty = screen.getByRole("menuitem", { name: "Open Recent" });
    expect(triggerEmpty.hasAttribute("data-disabled")).toBe(true);

    cleanup();
    useAppStore.setState({
      recentProjects: [{ path: "/Users/alice/a.slp", name: "a.slp", lastOpenedAt: 10 }],
    });
    render(<MenuBar />);
    act(() => {
      fireEvent.pointerDown(screen.getByRole("menuitem", { name: "File" }), {
        button: 0,
        ctrlKey: false,
      });
    });
    const triggerPopulated = screen.getByRole("menuitem", { name: "Open Recent" });
    expect(triggerPopulated.hasAttribute("data-disabled")).toBe(false);
  });
});
