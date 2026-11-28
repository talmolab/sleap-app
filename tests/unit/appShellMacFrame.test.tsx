/**
 * AppShell macOS native-menu-bar frame padding tests:
 * - On macOS desktop (`NATIVE_MENU_BAR === true`), the Welcome screen bleeds
 *   edge-to-edge (no `p-3` margin frame when `!projectLoaded`).
 * - Once a project is open (`projectLoaded === true`), the 12px (`p-3`) margin
 *   frame is applied around the viewer and sidebar.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "../bun-test";
import { render, screen, cleanup, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";

vi.mock("@/lib/menu/nativeMenuBar", () => ({
  NATIVE_MENU_BAR: true,
}));

vi.mock("@/components/video/VideoPlayer", () => ({
  VideoPlayer: () => <div data-testid="stub-video-player" />,
}));

vi.mock("@/components/layout/WelcomeScreen", () => ({
  WelcomeScreen: () => <div data-testid="stub-welcome-screen" />,
}));

vi.mock("@/components/layout/StatusBar", () => ({
  StatusBar: () => <div data-testid="stub-status-bar" />,
}));

vi.mock("@/components/connect/ConnectDialog", () => ({
  ConnectDialog: () => null,
}));

vi.mock("@/components/layout/UpdateIndicator", () => ({
  UpdatePingDot: () => null,
  UpdatePill: () => null,
  useEnvironmentUpdateStatus: () => ({
    available: false,
    title: "",
    label: "",
    onDismiss: () => {},
  }),
}));

vi.mock("@/hooks/useQuickVideoChecks", () => ({
  useQuickVideoChecks: () => {},
}));

vi.mock("@/lib/diagnostics", () => ({
  diagnosticsReady: Promise.resolve(),
  getPriorCrashInfo: () => null,
  collectDiagnostics: vi.fn(),
  saveDiagnosticsBundle: vi.fn(),
  initDiagnostics: vi.fn(),
}));

vi.mock("@/lib/labelsAutosave", () => ({
  setupLabelsAutosave: () => () => {},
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

describe("AppShell macOS WelcomeScreen full-bleed frame", () => {
  beforeEach(() => {
    cleanup();
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      projectLoaded: false,
      sidebarCollapsed: true,
      sidebarOpenPanels: [],
    });
  });

  afterEach(cleanup);

  it("omits p-3 padding on the macOS welcome screen and applies p-3 when a project is loaded", async () => {
    const { AppShell } = await import("@/components/layout/AppShell");
    render(<AppShell />);

    const content = screen.getByTestId("app-shell-content");
    expect(screen.getByTestId("stub-welcome-screen")).toBeInTheDocument();
    expect(content.className.split(/\s+/)).not.toContain("p-3");

    act(() => {
      useAppStore.setState({ projectLoaded: true });
    });

    expect(screen.getByTestId("stub-video-player")).toBeInTheDocument();
    expect(content.className.split(/\s+/)).toContain("p-3");
  });
});
