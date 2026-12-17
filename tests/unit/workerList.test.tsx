/**
 * PR4b §4b.3 — WorkerList: card fields (status dot/label, specs, route),
 * filter chips, identity-mismatch → Re-pair, "+ Add Worker", empty state.
 * Selecting a card must only drive the window-local `onSelect` callback,
 * never connectStore's own `selectedWorkerId`/`connectToWorker`.
 */
import { workerCapabilityBadges } from "@/components/connect/workerBadges";
import { describe, it, expect, afterEach, beforeEach } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useConnectStore, type ConnectOptions, type PairedWorker } from "@/stores/connectStore";
import {
  WorkerList,
  classifyWorkerStatus,
  workerSpecsLine,
} from "@/components/connect/WorkerList";
import type { WorkerInfo } from "@/lib/protocolV1/client";

const GPU_INFO: WorkerInfo = {
  gpuModel: "RTX 4090",
  gpuMemoryMb: 24576,
  gpuCount: 1,
  cudaVersion: "12.4",
  sleapNnVersion: "0.3.1",
  features: [],
  busy: false,
};

const WORKER_A: PairedWorker = {
  nodeId: "node-a",
  label: "gpu-box",
  addrs: ["ws://a:1"],
  pairedAt: "2026-09-27T00:00:00Z",
};
const WORKER_B: PairedWorker = {
  nodeId: "node-b",
  label: "laptop",
  addrs: ["ws://b:1"],
  pairedAt: "2026-09-27T00:00:00Z",
};

function resetConnectStore() {
  useConnectStore.setState({
    pairedWorkers: [],
    connections: {},
    workerErrors: {},
    workerInfo: {},
    selectedWorkerId: null,
    forgetWorker: async () => {},
  });
}

beforeEach(resetConnectStore);
afterEach(cleanup);

describe("classifyWorkerStatus (pure logic)", () => {
  it("an unpaired worker is 'Unpaired' (red), whatever its link says", () => {
    const s = classifyWorkerStatus({ status: "connected", route: "ws" }, null, false, true);
    expect(s).toMatchObject({ bucket: "offline", label: "Unpaired", unpaired: true, dotClass: "bg-red-500" });
    expect(classifyWorkerStatus({ status: "unpaired", route: "ws" }, null, false).unpaired).toBe(true);
  });

  it("connected + not busy -> idle", () => {
    expect(classifyWorkerStatus({ status: "connected", route: "ws" }, null, false).bucket).toBe(
      "idle",
    );
  });

  it("connected + busy -> busy", () => {
    expect(classifyWorkerStatus({ status: "connected", route: "ws" }, null, true).bucket).toBe(
      "busy",
    );
  });

  it("no connection entry -> offline", () => {
    expect(classifyWorkerStatus(undefined, null, undefined).bucket).toBe("offline");
  });

  it("reconnecting -> offline bucket with a 'Reconnecting…' label", () => {
    const s = classifyWorkerStatus({ status: "reconnecting", route: "ws" }, null, undefined);
    expect(s.bucket).toBe("offline");
    expect(s.label).toBe("Reconnecting…");
  });

  it("an identity-mismatch error flags identityMismatch regardless of connection state", () => {
    const s = classifyWorkerStatus(
      { status: "connected", route: "ws" },
      "Worker at ws://x identified itself as a different node than expected",
      false,
    );
    expect(s.identityMismatch).toBe(true);
    expect(s.bucket).toBe("offline");
  });

  it("a non-identity error still classifies as offline, not a mismatch", () => {
    const s = classifyWorkerStatus(undefined, "Not connected", undefined);
    expect(s.identityMismatch).toBe(false);
    expect(s.bucket).toBe("offline");
  });
});

describe("workerSpecsLine (pure logic)", () => {
  it("leaves compute capability and Hugging Face login to the badges", () => {
    expect(workerSpecsLine({ ...GPU_INFO, gpuComputeCapability: "8.9", hfLoggedIn: true })).toBe(
      "RTX 4090 · 24 GB ×1 · CUDA 12.4 · sleap-nn 0.3.1",
    );
  });

  it("badges compute capability and Hugging Face login when the worker reports them", () => {
    const labels = (i: Parameters<typeof workerCapabilityBadges>[0]) =>
      workerCapabilityBadges(i).map((b) => [b.label, b.tone]);
    expect(labels({ ...GPU_INFO, gpuComputeCapability: "8.9", hfLoggedIn: true })).toEqual([
      ["sm 8.9", "neutral"],
      ["HF ✓", "direct"],
    ]);
    expect(labels({ ...GPU_INFO, hfLoggedIn: false })).toEqual([["HF ✗", "relayed"]]);
    expect(labels(GPU_INFO)).toEqual([]);
    expect(labels(undefined)).toEqual([]);
    expect(workerCapabilityBadges({ ...GPU_INFO, hfLoggedIn: false })[0]!.title).toMatch(/hf auth login/);
  });

  it("formats GPU model, memory, count, CUDA, and sleap-nn version", () => {
    expect(workerSpecsLine(GPU_INFO)).toBe("RTX 4090 · 24 GB ×1 · CUDA 12.4 · sleap-nn 0.3.1");
  });

  it("returns null when info is unknown", () => {
    expect(workerSpecsLine(undefined)).toBeNull();
  });
});

describe("WorkerList rendering", () => {
  it("shows a clean empty state without conflicting sleap1 instructions when no workers are paired", () => {
    render(<WorkerList selectedId={null} onSelect={() => {}} />);
    expect(screen.getByText(/No workers paired yet/)).toBeInTheDocument();
    expect(screen.queryByText("sleap-connect pair")).not.toBeInTheDocument();
  });

  it("shows a card's label, status, specs line, and exposure/lifecycle badges", () => {
    useConnectStore.setState({
      pairedWorkers: [WORKER_A],
      connections: { "node-a": { status: "connected", route: "ws" } },
      workerInfo: {
        "node-a": {
          ...GPU_INFO,
          lifecycle: {
            mode: "background",
            startedAt: 1764300000,
            shutdownPolicy: "until_jobs_done",
            idleTimeoutSecs: null,
            idleShutdownAt: null,
            maxLifetimeAt: null,
            networkScope: "local",
            relayHost: null,
            activeClientsCount: 1,
            remoteStopAllowed: true,
          },
        },
      },
    });
    render(<WorkerList selectedId={null} onSelect={() => {}} />);
    expect(screen.getByText("gpu-box")).toBeInTheDocument();
    expect(screen.getByText("Idle")).toBeInTheDocument();
    expect(screen.getByText("RTX 4090 · 24 GB ×1 · CUDA 12.4 · sleap-nn 0.3.1")).toBeInTheDocument();
    expect(screen.getByText("Until jobs done")).toBeInTheDocument();
    expect(screen.getByText("Local")).toBeInTheDocument();
  });

  it("selecting a card calls onSelect only — never touches connectStore.selectedWorkerId", () => {
    useConnectStore.setState({ pairedWorkers: [WORKER_A] });
    // `vi.fn()` can't satisfy a strictly-typed `(id: string) => void` prop
    // (same limitation noted in hiddenVideosDialog.test.tsx) — track manually.
    const calls: string[] = [];
    render(<WorkerList selectedId={null} onSelect={(id) => calls.push(id)} />);
    fireEvent.click(screen.getByText("gpu-box"));
    expect(calls).toEqual(["node-a"]);
    expect(useConnectStore.getState().selectedWorkerId).toBeNull();
  });

  it("filter chips narrow the list and show correct counts", () => {
    useConnectStore.setState({
      pairedWorkers: [WORKER_A, WORKER_B],
      connections: {
        "node-a": { status: "connected", route: "ws" },
        "node-b": { status: "connected", route: "ws" },
      },
      workerInfo: {
        "node-a": { ...GPU_INFO, busy: true },
        "node-b": { ...GPU_INFO, busy: false },
      },
    });
    render(<WorkerList selectedId={null} onSelect={() => {}} />);
    expect(screen.getByRole("button", { name: "Busy (1)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Idle (1)" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Busy (1)" }));
    expect(screen.getByText("gpu-box")).toBeInTheDocument();
    expect(screen.queryByText("laptop")).not.toBeInTheDocument();
  });

  it("an identity mismatch shows 'has a new identity' and a Re-pair button that opens PairWorkerForm", () => {
    useConnectStore.setState({
      pairedWorkers: [WORKER_A],
      workerErrors: {
        "node-a": "Worker at ws://a:1 identified itself as a different node than expected",
      },
    });
    render(<WorkerList selectedId={null} onSelect={() => {}} />);
    expect(screen.getByText("gpu-box has a new identity.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Re-pair" }));
    expect(screen.getByText("Paste the worker's code")).toBeInTheDocument();
  });

  it("re-pairing forgets the old worker entry once the new ticket is claimed", async () => {
    const forgotten: string[] = [];
    const calls: Array<[string, string | undefined, ConnectOptions | undefined]> = [];
    useConnectStore.setState({
      pairedWorkers: [WORKER_A],
      workerErrors: {
        "node-a": "Worker at ws://a:1 identified itself as a different node than expected",
      },
      forgetWorker: async (id: string) => {
        forgotten.push(id);
      },
      pairWithTicket: async (ticketJson: string, addrOverride?: string, options?: ConnectOptions) => {
        calls.push([ticketJson, addrOverride, options]);
      },
    });
    render(<WorkerList selectedId={null} onSelect={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Re-pair" }));

    fireEvent.change(screen.getByPlaceholderText("sleap-…"), {
      target: { value: '{"node_id":"n2","secret":"s","addrs":["ws://a:1"]}' },
    });
    const pair = screen.getByRole("button", { name: /^Pair$/ });
    await waitFor(() => expect(pair).not.toBeDisabled());
    fireEvent.click(pair);

    await waitFor(() => expect(forgotten).toEqual(["node-a"]));
  });

  it("'+ Add Worker' opens the Add Worker window", () => {
    useConnectStore.setState({ pairedWorkers: [WORKER_A] });
    render(<WorkerList selectedId={null} onSelect={() => {}} />);
    expect(screen.queryByTestId("worker-quick-start")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "+ Add Worker" }));
    expect(screen.getByTestId("add-worker-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("worker-quick-start")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Start Worker/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Worker already running\?/ })).toBeInTheDocument();
  });

  it("shows an Ephemeral badge and Clear offline action for offline ephemeral workers", () => {
    useConnectStore.setState({
      pairedWorkers: [
        WORKER_A,
        { ...WORKER_B, label: "gpu-node-4 (SLURM 99)", ephemeral: true },
      ],
      connections: { "node-a": { status: "connected", route: "ws" } },
      trackedJobs: [],
    });
    render(<WorkerList selectedId={null} onSelect={() => {}} />);
    expect(screen.getByText("Ephemeral")).toBeInTheDocument();
    const clearBtn = screen.getByRole("button", { name: /Clear offline \(1\)/ });
    fireEvent.click(clearBtn);
    expect(useConnectStore.getState().pairedWorkers.map((w) => w.nodeId)).toEqual(["node-a"]);
  });
});
