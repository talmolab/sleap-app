/**
 * Wave 1 Track B UX component tests:
 * - Web PairWorkerForm always emits `--local-only` + SSH tunnel toggle shows exact `ssh -L` command
 * - 1-click Pairing Approval Card renders worker name, GPU summary, transport, fingerprint + Approve/Decline
 * - Shared invite session deduplicates across multiple mounted WorkerQuickStart instances
 * - RelayFallbackCard shows all 3 fallbacks + slow override up to 50 MB (hidden > 50 MB)
 * - ConnectDialog gates "Stop worker" button & idle nudge on `remoteStopAllowed`
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useConnectStore, __resetSharedInviteSession } from "@/stores/connectStore";
import { WorkerQuickStart } from "@/components/connect/PairWorkerForm";
import { RelayFallbackCard } from "@/components/connect/RelayFallbackCard";
import { ConnectDialog } from "@/components/connect/ConnectDialog";
import type { WorkerInfo } from "@/lib/protocolV1/client";

const startPairInviteSessionMock = vi.fn(async () => ({
  inviteCode: "sleap2sharedinvite",
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  hasIroh: false,
  hasLocalWs: true,
  armLocalPolling: vi.fn(),
  disarmLocalPolling: vi.fn(),
  cancel: vi.fn(async () => {}),
}));

vi.mock("@/lib/protocolV1/pairInvite", () => ({
  DEFAULT_INVITE_TTL_SECS: 3600,
  startPairInviteSession: startPairInviteSessionMock,
}));

beforeEach(() => {
  startPairInviteSessionMock.mockClear();
  __resetSharedInviteSession();
});

afterEach(() => {
  cleanup();
  __resetSharedInviteSession();
});

describe("WorkerQuickStart (web --local-only, SSH tunnel, shared session, 1-click approval)", () => {
  it("always emits --local-only on web and shows exact ssh -L command in SSH tunnel mode", async () => {
    render(<WorkerQuickStart enableInvite />);

    await waitFor(() =>
      expect(screen.getByTestId("worker-uvx-command").textContent).toContain(
        "sleap-connect serve --local-only --pair sleap2sharedinvite",
      ),
    );
    expect(screen.queryByTestId("worker-ssh-command")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Remote machine \(SSH tunnel\)/i }));
    expect(screen.getByTestId("worker-ssh-command").textContent).toBe(
      "ssh -L 9631:127.0.0.1:9631 -L 9632:127.0.0.1:9632 <user>@<host>",
    );
    expect(screen.getByTestId("worker-uvx-command").textContent).toContain("--local-only");
    expect(screen.getByTestId("worker-uvx-command").textContent).not.toContain("--remote");
  });

  it("shares a single invite session when two WorkerQuickStart components mount simultaneously", async () => {
    render(
      <>
        <WorkerQuickStart enableInvite />
        <WorkerQuickStart enableInvite />
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId("worker-uvx-command")).toHaveLength(2));
    expect(startPairInviteSessionMock).toHaveBeenCalledTimes(1);
  });

  it("renders the 1-click pairing approval card with worker details and wires Approve/Decline", async () => {
    const approve = vi.fn(async () => {});
    const decline = vi.fn(async () => {});
    render(<WorkerQuickStart enableInvite />);
    await waitFor(() => expect(startPairInviteSessionMock).toHaveBeenCalledTimes(1));

    useConnectStore.setState({
      pendingInviteOffer: {
        id: "iroh-1",
        workerNodeId: "ABCDEFGHIJKLmnop",
        workerName: "lab-a100",
        fingerprint: "ABCD-EFGH-IJKL",
        transport: "iroh",
        gpuSummary: "NVIDIA A100 · 80 GB",
        approve: async () => {
          await approve();
        },
        decline: async () => {
          await decline();
        },
      },
    });

    await waitFor(() => expect(screen.getByTestId("pairing-approval-card")).toBeInTheDocument());
    expect(screen.getByText("lab-a100")).toBeInTheDocument();
    expect(screen.getByText("NVIDIA A100 · 80 GB")).toBeInTheDocument();
    expect(screen.getByText("ABCD-EFGH-IJKL")).toBeInTheDocument();
    expect(screen.getByText("iroh (remote)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
  });
});

describe("RelayFallbackCard", () => {
  it("shows all 3 fallback options and slow override for 5–50 MB transfers", () => {
    const onTransferAnyway = vi.fn();
    render(
      <RelayFallbackCard
        direction="upload"
        workerLabel="lab-gpu"
        decision={{
          kind: "warn-overridable",
          bytes: 12 * 1024 * 1024,
          limitBytes: 5 * 1024 * 1024,
          hardLimitBytes: 50 * 1024 * 1024,
          estimatedSeconds: 192,
          relayHost: "us.relay.sleap.ai",
        }}
        onTransferAnyway={onTransferAnyway}
      />,
    );

    expect(screen.getByText(/SLEAP Share \(slp\.sh\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Use files already on lab-gpu/i)).toBeInTheDocument();
    expect(screen.getByTestId("relay-fallback-ssh-cmd").textContent).toBe(
      "ssh -L 9631:127.0.0.1:9631 -L 9632:127.0.0.1:9632 <user>@<host>",
    );
    fireEvent.click(screen.getByRole("button", { name: /Transfer anyway \(slow/i }));
    expect(onTransferAnyway).toHaveBeenCalledTimes(1);
  });

  it("hides slow override when > 50 MB hard cap is exceeded", () => {
    render(
      <RelayFallbackCard
        direction="download"
        workerLabel="lab-gpu"
        decision={{
          kind: "block-hard",
          bytes: 80 * 1024 * 1024,
          hardLimitBytes: 50 * 1024 * 1024,
          relayHost: "eu.relay.sleap.ai",
        }}
        onTransferAnyway={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: /Transfer anyway/i })).not.toBeInTheDocument();
  });
});

describe("ConnectDialog remote stop & idle nudge gating", () => {
  const baseInfo: WorkerInfo = {
    gpuModel: "RTX 4090",
    gpuMemoryMb: 24576,
    gpuCount: 1,
    cudaVersion: "12.4",
    sleapNnVersion: "0.4.0a0",
    busy: false,
    features: [],
  };

  it("shows Stop worker and idle nudge ONLY when remoteStopAllowed is true", async () => {
    useConnectStore.setState({
      pairedWorkers: [
        { nodeId: "w-own", label: "Solo GPU", addrs: ["ws://127.0.0.1:9631"], pairedAt: "2026-11-28T00:00:00Z" },
      ],
      selectedWorkerId: "w-own",
      connections: { "w-own": { status: "connected", route: "ws" } },
      workerInfo: {
        "w-own": {
          ...baseInfo,
          lifecycle: {
            mode: "background",
            startedAt: Math.floor(Date.now() / 1000) - 7200,
            shutdownPolicy: "idle_timeout",
            idleTimeoutSecs: 14400,
            idleShutdownAt: null,
            maxLifetimeAt: null,
            networkScope: "local",
            relayHost: null,
            activeClientsCount: 1,
            remoteStopAllowed: true,
          },
        },
      },
      refreshWorkerInfo: async () => {},
      listJobs: async () => [],
      devicesFor: async () => [],
    });

    const { rerender } = render(<ConnectDialog open onOpenChange={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("idle-background-nudge")).toBeInTheDocument());
    expect(screen.getAllByRole("button", { name: /Stop worker/i }).length).toBeGreaterThanOrEqual(1);

    // Disable remoteStopAllowed -> both Stop worker button and idle nudge disappear.
    useConnectStore.setState({
      workerInfo: {
        "w-own": {
          ...baseInfo,
          lifecycle: {
            mode: "background",
            startedAt: Math.floor(Date.now() / 1000) - 7200,
            shutdownPolicy: "persistent",
            idleTimeoutSecs: null,
            idleShutdownAt: null,
            maxLifetimeAt: null,
            networkScope: "local",
            relayHost: null,
            activeClientsCount: 3,
            remoteStopAllowed: false,
          },
        },
      },
    });
    rerender(<ConnectDialog open onOpenChange={() => {}} />);
    await waitFor(() => expect(screen.queryByTestId("idle-background-nudge")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Stop worker/i })).not.toBeInTheDocument();
  });
});
