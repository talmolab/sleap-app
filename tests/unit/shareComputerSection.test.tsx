/**
 * Desktop component tests for `ShareComputerSection`.
 * Isolated file because it mocks `@/platform/index` with `isTauri: true`.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  _resetManagedWorkerSyncFlagForTests,
  resetManagedWorkerBackend,
  setManagedWorkerBackend,
  useManagedWorkerStore,
  type ManagedWorkerBackend,
  type ManagedWorkerStatus,
} from "@/stores/managedWorkerStore";
import { useEnvironmentStore } from "@/stores/environmentStore";

vi.mock("@/platform/index", () => ({
  isTauri: true,
}));

let clipboardText: string | null = null;
const writeText = async (text: string) => {
  clipboardText = text;
};

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
});

function makeStatus(overrides: Partial<ManagedWorkerStatus> = {}): ManagedWorkerStatus {
  return {
    state: "stopped",
    pid: null,
    worker_name: null,
    node_id: null,
    network_scope: null,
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

function makeBackend(initial: ManagedWorkerStatus) {
  let current = { ...initial };
  const calls: string[] = [];
  const backend: ManagedWorkerBackend = {
    async status() {
      calls.push("status");
      return { ...current };
    },
    async start(opts) {
      calls.push(`start:${opts.networkScope}`);
      current = {
        ...current,
        state: "running",
        pid: 1234,
        worker_name: "Lab Mac",
        node_id: "ABCD1234EFGH5678",
        network_scope: opts.networkScope,
        relay_host: opts.networkScope === "remote" ? "us.relay.sleap.ai" : null,
        port: 9631,
        shared_folders: [...opts.sharedFolders],
        logs: ["[managed] listening on 127.0.0.1:9631", "[managed] ready"],
      };
      return { ...current };
    },
    async stop() {
      calls.push("stop");
      current = makeStatus({ close_to_tray: current.close_to_tray });
      return { ...current };
    },
    async pairCode() {
      calls.push("pairCode");
      return {
        code: "sleap1desktopcode999",
        expires_at: Math.floor(Date.now() / 1000) + 600,
        node_id: current.node_id,
      };
    },
    async revokeClient(nodeId) {
      calls.push(`revoke:${nodeId}`);
      current = {
        ...current,
        paired_devices: current.paired_devices.filter((d) => d.node_id !== nodeId),
      };
      return { ...current };
    },
    async stopExternal() {
      calls.push("stopExternal");
      current = { ...current, external_workers: [] };
      return { ...current };
    },
    async setCloseToTray(enabled) {
      calls.push(`setCloseToTray:${enabled}`);
      current = { ...current, close_to_tray: enabled };
      return { ...current };
    },
    async listenStatus() {
      return () => {};
    },
  };
  return {
    backend,
    calls,
    setStatus(next: ManagedWorkerStatus) {
      current = { ...next };
    },
  };
}

beforeEach(() => {
  cleanup();
  clipboardText = null;
  _resetManagedWorkerSyncFlagForTests();
  useManagedWorkerStore.setState({
    networkScope: "lan",
    sharedFolders: [],
    closeToTray: false,
    status: null,
    busy: false,
    error: null,
    folderWarning: null,
    pairCode: null,
    pairCodeBusy: false,
    revokingNodeId: null,
    stoppingExternal: false,
  });
});

afterEach(() => {
  cleanup();
  resetManagedWorkerBackend();
});

describe("ShareComputerSection", () => {
  it("shows 1-click install CTA when sleap-connect is not installed", async () => {
    const fake = makeBackend(makeStatus({ installed: false, sleap_connect_bin: null }));
    setManagedWorkerBackend(fake.backend);

    let installCalls = 0;
    useEnvironmentStore.setState({
      installSleapConnect: async () => {
        installCalls += 1;
        fake.setStatus(makeStatus({ installed: true }));
      },
    });

    const { ShareComputerSection } = await import("@/components/connect/ShareComputerSection");
    render(<ShareComputerSection />);

    await waitFor(() =>
      expect(screen.getByTestId("share-computer-install-cta")).toBeInTheDocument(),
    );
    const toggle = screen.getByRole("checkbox", {
      name: /Share this computer for remote training & inference/i,
    });
    expect(toggle).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /Install sleap-connect/i }));
    await waitFor(() => expect(installCalls).toBe(1));
    await waitFor(() =>
      expect(screen.queryByTestId("share-computer-install-cta")).not.toBeInTheDocument(),
    );
  });

  it("shows external CLI worker warning banner and stops it on 1-click", async () => {
    const fake = makeBackend(
      makeStatus({
        external_workers: [
          {
            data_dir: "/Users/alice/.sleap-connect",
            pid: 5555,
            hostname: "alice.local",
            different_host: false,
            mode: "foreground",
            background: false,
            worker_name: "CLI",
            node_id: "cli-1",
            network_scope: "lan",
            relay_host: null,
            port: 9631,
            running_jobs: 1,
            queued_jobs: 0,
          },
        ],
      }),
    );
    setManagedWorkerBackend(fake.backend);

    const { ShareComputerSection } = await import("@/components/connect/ShareComputerSection");
    render(<ShareComputerSection />);

    await waitFor(() => expect(screen.getByTestId("external-worker-banner")).toBeInTheDocument());
    expect(screen.getByText(/PID 5555/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Stop CLI worker/i }));
    await waitFor(() => expect(fake.calls).toContain("stopExternal"));
    await waitFor(() =>
      expect(screen.queryByTestId("external-worker-banner")).not.toBeInTheDocument(),
    );
  });

  it("rejects $HOME from folder picker inline and accepts a specific data folder", async () => {
    const fake = makeBackend(makeStatus());
    setManagedWorkerBackend(fake.backend);

    const picks = ["/Users/alice", "/Users/alice/experiments/mice"];
    const pickDirectory = async () => picks.shift() ?? null;
    const resolveHomeDir = async () => "/Users/alice";

    const { ShareComputerSection } = await import("@/components/connect/ShareComputerSection");
    render(
      <ShareComputerSection pickDirectory={pickDirectory} resolveHomeDir={resolveHomeDir} />,
    );

    await waitFor(() => expect(fake.calls).toContain("status"));

    // First pick returns $HOME -> inline rejection warning.
    fireEvent.click(screen.getByRole("button", { name: /Add folder/i }));
    await waitFor(() => expect(screen.getByTestId("share-folder-warning")).toBeInTheDocument());
    expect(screen.getByTestId("share-folder-warning").textContent).toMatch(/home folder/i);

    // Second pick returns a valid folder -> added to list, warning cleared.
    fireEvent.click(screen.getByRole("button", { name: /Add folder/i }));
    await waitFor(() => expect(screen.getByTestId("shared-folders-list")).toBeInTheDocument());
    expect(screen.getByText("/Users/alice/experiments/mice")).toBeInTheDocument();
    expect(screen.queryByTestId("share-folder-warning")).not.toBeInTheDocument();
  });

  it("runs full sharing workflow: copy pair code, revoke device, GPU warning, tray opt-in, logs", async () => {
    const fake = makeBackend(
      makeStatus({
        state: "running",
        pid: 8888,
        worker_name: "Lab RTX 4090",
        node_id: "ABCD1234EFGH5678",
        network_scope: "remote",
        relay_host: "us.relay.sleap.ai",
        port: 9631,
        running_jobs: 1,
        queued_jobs: 0,
        local_gpu_busy: true,
        logs: ["started worker", "accepted client MacBook"],
        paired_devices: [
          {
            node_id: "DEV99990000AAAA",
            name: "MacBook Pro",
            platform: "tauri",
            app_version: "0.2.0",
            paired_at: 1000,
            last_seen_at: 2000,
          },
        ],
      }),
    );
    setManagedWorkerBackend(fake.backend);

    const { ShareComputerSection } = await import("@/components/connect/ShareComputerSection");
    render(<ShareComputerSection />);

    await waitFor(() => expect(screen.getByText("Lab RTX 4090")).toBeInTheDocument());
    expect(screen.getByTestId("share-gpu-contention-warning")).toBeInTheDocument();
    expect(screen.getByText(/Remote via us\.relay\.sleap\.ai/)).toBeInTheDocument();
    expect(screen.getByText("MacBook Pro")).toBeInTheDocument();

    // Copy pairing code.
    fireEvent.click(screen.getByRole("button", { name: /Copy pairing code/i }));
    await waitFor(() =>
      expect(screen.getByTestId("managed-worker-pair-code")).toBeInTheDocument(),
    );
    expect(screen.getByText("sleap1desktopcode999")).toBeInTheDocument();
    expect(clipboardText).toBe("sleap1desktopcode999");

    // Toggle opt-in close-to-tray.
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /Keep serving in menu bar \/ system tray when window closes/i,
      }),
    );
    await waitFor(() => expect(fake.calls).toContain("setCloseToTray:true"));

    // Revoke paired device.
    fireEvent.click(screen.getByRole("button", { name: /Revoke/i }));
    await waitFor(() => expect(fake.calls).toContain("revoke:DEV99990000AAAA"));
    await waitFor(() => expect(screen.queryByText("MacBook Pro")).not.toBeInTheDocument());

    // Open collapsible log tail.
    fireEvent.click(screen.getByTestId("managed-worker-logs-toggle"));
    expect(screen.getByTestId("managed-worker-logs").textContent).toContain(
      "accepted client MacBook",
    );
  });
});
