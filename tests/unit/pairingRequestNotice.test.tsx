/**
 * Pairing requests reach the user anywhere: once a command or code is copied,
 * SLEAP keeps listening for its code after Add Worker closes, and a worker's
 * request then shows as an app-wide notice (Approve / Decline). Nothing pairs
 * without Approve; declining there, or never copying, ends the listening.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import type {
  PairInvitePendingOffer,
  StartPairInviteOptions,
} from "@/lib/protocolV1/pairInvite";

vi.mock("@/platform/index", () => ({ isTauri: true }));

let lastOpts: StartPairInviteOptions | null = null;
const cancel = vi.fn(async () => {});
const startPairInviteSessionMock = vi.fn(async (opts: StartPairInviteOptions) => {
  lastOpts = opts;
  return {
    inviteCode: "sleap2keepalive",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    hasIroh: true,
    hasLocalWs: true,
    armLocalPolling: vi.fn(),
    disarmLocalPolling: vi.fn(),
    cancel,
  };
});

vi.mock("@/lib/protocolV1/pairInvite", () => ({
  DEFAULT_INVITE_TTL_SECS: 3600,
  startPairInviteSession: startPairInviteSessionMock,
}));

function offer(approve = async () => {}, decline = async () => {}): PairInvitePendingOffer {
  return {
    id: "iroh-1",
    workerNodeId: "w".repeat(43),
    workerName: "lab-gpu",
    fingerprint: "ab:cd:ef",
    transport: "iroh",
    gpuSummary: null,
    approve,
    decline,
  };
}

async function renderApp(withAddWorker: boolean) {
  const { WorkerQuickStart } = await import("@/components/connect/PairWorkerForm");
  const { PairingRequestNotice } = await import("@/components/connect/PairingRequestNotice");
  return render(
    <>
      {withAddWorker && <WorkerQuickStart enableInvite />}
      <PairingRequestNotice />
    </>,
  );
}

async function copyCommand() {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => {} },
  });
  await waitFor(() => expect(screen.getByTestId("worker-uvx-command").textContent).toContain("sleap2keepalive"));
  fireEvent.click(screen.getByRole("button", { name: "Copy worker command" }));
}

beforeEach(async () => {
  const { __resetSharedInviteSession } = await import("@/stores/connectStore");
  startPairInviteSessionMock.mockClear();
  cancel.mockClear();
  lastOpts = null;
  __resetSharedInviteSession();
});

afterEach(async () => {
  cleanup();
  const { __resetSharedInviteSession } = await import("@/stores/connectStore");
  __resetSharedInviteSession();
});

describe("app-wide pairing requests", () => {
  it("ends the session when Add Worker closes and nothing was copied", async () => {
    const { rerender } = await renderApp(true);
    await waitFor(() => expect(lastOpts).not.toBeNull());
    await waitFor(() => expect(screen.getByTestId("worker-uvx-command")).toBeInTheDocument());
    const { PairingRequestNotice } = await import("@/components/connect/PairingRequestNotice");
    rerender(<PairingRequestNotice />);
    await waitFor(() => expect(cancel).toHaveBeenCalled());
  });

  it("keeps listening after a copy, and shows a worker's request app-wide once Add Worker is closed", async () => {
    const { rerender } = await renderApp(true);
    await copyCommand();
    const { PairingRequestNotice } = await import("@/components/connect/PairingRequestNotice");
    rerender(<PairingRequestNotice />); // Add Worker closed.
    expect(cancel).not.toHaveBeenCalled();
    expect(screen.queryByTestId("pairing-request-notice")).not.toBeInTheDocument();

    let approved = 0;
    act(() => lastOpts!.onOffer!(offer(async () => void approved++)));
    const notice = await screen.findByTestId("pairing-request-notice");
    expect(notice).toHaveTextContent("lab-gpu");
    expect(notice).toHaveTextContent("ab:cd:ef");
    fireEvent.click(screen.getByRole("button", { name: /^Approve$/ }));
    await waitFor(() => expect(approved).toBe(1));
  });

  it("stops listening when the request is declined from the notice", async () => {
    const { rerender } = await renderApp(true);
    await copyCommand();
    const { PairingRequestNotice } = await import("@/components/connect/PairingRequestNotice");
    rerender(<PairingRequestNotice />);
    let declined = 0;
    act(() => lastOpts!.onOffer!(offer(undefined, async () => void declined++)));
    fireEvent.click(await screen.findByRole("button", { name: /^Decline$/ }));
    await waitFor(() => expect(declined).toBe(1));
    await waitFor(() => expect(cancel).toHaveBeenCalled());
    expect(screen.queryByTestId("pairing-request-notice")).not.toBeInTheDocument();
  });

  it("shows the request inside Add Worker, not as a notice, while Add Worker is open", async () => {
    await renderApp(true);
    await waitFor(() => expect(lastOpts).not.toBeNull());
    act(() => lastOpts!.onOffer!(offer()));
    await screen.findByTestId("pairing-approval-card");
    expect(screen.queryByTestId("pairing-request-notice")).not.toBeInTheDocument();
  });

  it("reopening Add Worker after a copy keeps the same code and says it is listening", async () => {
    const first = await renderApp(true);
    await copyCommand();
    first.unmount();
    expect(cancel).not.toHaveBeenCalled();

    await renderApp(true);
    await waitFor(() => expect(screen.getByTestId("invite-status")).toHaveTextContent(/Listening/));
    expect(screen.getByTestId("worker-uvx-command").textContent).toContain("sleap2keepalive");
    expect(startPairInviteSessionMock).toHaveBeenCalledTimes(1);
  });

  it("ends a kept-alive session when its code expires with Add Worker closed", async () => {
    const { rerender } = await renderApp(true);
    await copyCommand();
    const { PairingRequestNotice } = await import("@/components/connect/PairingRequestNotice");
    rerender(<PairingRequestNotice />);
    act(() => lastOpts!.onExpired!());
    await waitFor(() => expect(cancel).toHaveBeenCalled());
    const { useConnectStore } = await import("@/stores/connectStore");
    expect(useConnectStore.getState().inviteSession).toBeNull();
  });
});
