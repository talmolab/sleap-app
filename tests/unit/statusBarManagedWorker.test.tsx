/**
 * Desktop StatusBar managed-worker pill tests.
 * Isolated file because it mocks `@/platform/index` with `isTauri: true`.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { useManagedWorkerStore, type ManagedWorkerStatus } from "@/stores/managedWorkerStore";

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

function makeStatus(overrides: Partial<ManagedWorkerStatus> = {}): ManagedWorkerStatus {
  return {
    state: "stopped",
    pid: null,
    worker_name: null,
    node_id: null,
    network_scope: "lan",
    relay_host: null,
    port: null,
    shared_folders: [],
    paired_devices: [],
    running_jobs: 0,
    queued_jobs: 0,
    logs: [],
    external_workers: [],
    error: null,
    installed: true,
    sleap_connect_bin: "/usr/local/bin/sleap-connect",
    close_to_tray: false,
    local_gpu_busy: false,
    ...overrides,
  };
}

beforeEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
  useManagedWorkerStore.setState({ status: null });
});

afterEach(cleanup);

describe("StatusBar managed-worker pill", () => {
  it("hides the pill when the managed worker is stopped or in error", async () => {
    const { StatusBar } = await import("@/components/layout/StatusBar");
    useManagedWorkerStore.setState({ status: makeStatus({ state: "stopped" }) });
    const { rerender } = render(<StatusBar />);
    expect(screen.queryByTestId("status-managed-worker-pill")).not.toBeInTheDocument();

    act(() => {
      useManagedWorkerStore.setState({ status: makeStatus({ state: "error", error: "boom" }) });
    });
    rerender(<StatusBar />);
    expect(screen.queryByTestId("status-managed-worker-pill")).not.toBeInTheDocument();
  });

  it("shows live labels for Idle, Remote, Starting, and active jobs, and opens Connect -> This Computer on click", async () => {
    const { StatusBar, formatManagedWorkerStatusPill } = await import(
      "@/components/layout/StatusBar"
    );

    expect(formatManagedWorkerStatusPill(makeStatus({ state: "starting" }))).toBe(
      "Sharing · Starting…",
    );
    expect(
      formatManagedWorkerStatusPill(makeStatus({ state: "running", network_scope: "lan" })),
    ).toBe("Sharing · Idle");
    expect(
      formatManagedWorkerStatusPill(makeStatus({ state: "running", network_scope: "remote" })),
    ).toBe("Sharing · Remote");
    expect(
      formatManagedWorkerStatusPill(makeStatus({ state: "running", running_jobs: 1 })),
    ).toBe("Sharing · 1 job");
    expect(
      formatManagedWorkerStatusPill(makeStatus({ state: "running", running_jobs: 2 })),
    ).toBe("Sharing · 2 jobs");

    useManagedWorkerStore.setState({
      status: makeStatus({ state: "running", running_jobs: 1, network_scope: "remote" }),
    });
    render(<StatusBar />);

    const pill = screen.getByTestId("status-managed-worker-pill");
    expect(pill.textContent).toContain("Sharing · 1 job");

    expect(useAppStore.getState().connectWindowOpen).toBe(false);
    fireEvent.click(pill);
    expect(useAppStore.getState().connectWindowOpen).toBe(true);
    expect(useAppStore.getState().connectWindowTab).toBe("this-computer");
  });
});
