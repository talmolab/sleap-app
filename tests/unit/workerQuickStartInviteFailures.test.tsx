/**
 * WorkerQuickStart (desktop) when invite pairing goes wrong:
 * - the iroh invite listener failed to start, so the `--remote --pair` code
 *   carries no `app_iroh_id` and can never pair back;
 * - an approved worker never confirmed pairing, so the approval card must go
 *   away while the form keeps showing the command and listening.
 *
 * `@/platform/index` is mocked before the component is imported (bun's
 * `mock.module` is not hoisted), as in pairWorkerFormIroh.test.tsx.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import type {
  PairInvitePendingOffer,
  StartPairInviteOptions,
} from "@/lib/protocolV1/pairInvite";

vi.mock("@/platform/index", () => ({ isTauri: true }));

let lastOpts: StartPairInviteOptions | null = null;
let hasIroh = true;
const startPairInviteSessionMock = vi.fn(async (opts: StartPairInviteOptions) => {
  lastOpts = opts;
  if (!hasIroh) opts.onError?.("Failed to bind iroh invite endpoint: address in use");
  return {
    inviteCode: "sleap2testinvite",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    hasIroh,
    hasLocalWs: true,
    armLocalPolling: vi.fn(),
    disarmLocalPolling: vi.fn(),
    cancel: vi.fn(async () => {}),
  };
});

vi.mock("@/lib/protocolV1/pairInvite", () => ({
  DEFAULT_INVITE_TTL_SECS: 3600,
  startPairInviteSession: startPairInviteSessionMock,
}));

async function renderQuickStart() {
  const { WorkerQuickStart } = await import("@/components/connect/PairWorkerForm");
  render(<WorkerQuickStart enableInvite />);
}

beforeEach(async () => {
  const { __resetSharedInviteSession } = await import("@/stores/connectStore");
  startPairInviteSessionMock.mockClear();
  lastOpts = null;
  hasIroh = true;
  __resetSharedInviteSession();
});

afterEach(async () => {
  cleanup();
  const { __resetSharedInviteSession } = await import("@/stores/connectStore");
  __resetSharedInviteSession();
});

describe("WorkerQuickStart invite failures (desktop)", () => {
  it("does not offer a --remote command that cannot pair when the iroh listener failed to start", async () => {
    hasIroh = false;
    await renderQuickStart();

    const alert = await screen.findByTestId("remote-pairing-unavailable");
    expect(alert).toHaveTextContent(/address in use/);
    expect(alert).toHaveTextContent(/This computer \/ SSH tunnel/);
    expect(screen.queryByTestId("worker-uvx-command")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Copy worker command/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Copy the command or code to start listening/)).not.toBeInTheDocument();

    // Retrying starts a fresh session.
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    await waitFor(() => expect(startPairInviteSessionMock).toHaveBeenCalledTimes(2));

    // Local / SSH mode doesn't need the listener, so its command is still usable.
    fireEvent.click(screen.getByRole("tab", { name: /This computer \/ SSH tunnel/i }));
    await waitFor(() => expect(screen.getByTestId("worker-uvx-command")).toBeInTheDocument());
    expect(screen.queryByTestId("remote-pairing-unavailable")).not.toBeInTheDocument();
  });

  it("shows the remote command normally when the listener started", async () => {
    await renderQuickStart();
    await waitFor(() =>
      expect(screen.getByTestId("worker-uvx-command").textContent).toContain("--pair sleap2testinvite"),
    );
    expect(screen.queryByTestId("remote-pairing-unavailable")).not.toBeInTheDocument();
  });

  it("clears the approval card and keeps listening when the approved worker never confirms", async () => {
    await renderQuickStart();
    await waitFor(() => expect(lastOpts?.onOffer).toBeDefined());
    await waitFor(() => expect(screen.getByTestId("worker-uvx-command")).toBeInTheDocument());

    let approveCalls = 0;
    const approve = async () => {
      approveCalls++;
    };
    const offer: PairInvitePendingOffer = {
      id: "iroh-1",
      workerNodeId: "w".repeat(43),
      workerName: "lab-gpu",
      fingerprint: "ab:cd",
      transport: "iroh",
      gpuSummary: null,
      approve,
      decline: async () => {},
    };
    act(() => lastOpts!.onOffer!(offer));
    fireEvent.click(await screen.findByRole("button", { name: /^Approve$/ }));
    await waitFor(() => expect(approveCalls).toBe(1));

    // What the session reports when the ack never arrives.
    act(() => {
      lastOpts!.onOfferClosed!("iroh-1");
      lastOpts!.onError!(
        "The worker did not confirm pairing. Run the command on the worker again — this pairing code still works.",
      );
    });

    await waitFor(() => expect(screen.queryByTestId("pairing-approval-card")).not.toBeInTheDocument());
    expect(screen.getByRole("alert")).toHaveTextContent(/Run the command on the worker again/);
    expect(screen.getByTestId("worker-uvx-command").textContent).toContain("--pair sleap2testinvite");
    expect(screen.getByTestId("invite-status")).toHaveTextContent(/Your code works for \d+ more min/);

    // A fresh offer replaces the error with a new card.
    act(() => lastOpts!.onOffer!({ ...offer, id: "iroh-2", workerName: "lab-gpu-again" }));
    await screen.findByText("lab-gpu-again");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
