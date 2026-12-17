/**
 * Desktop Add Worker: the "Remote machine" tab hands out SLEAP's code
 * without the localhost port (SLEAP doesn't poll 127.0.0.1 in that mode), so
 * a `--local-only` worker says it can't use it instead of waiting forever.
 * "SSH tunnel (localhost)" keeps the full code. Split out because the
 * `@/platform/index` mock must be registered before `PairWorkerForm` loads.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

afterEach(cleanup);

vi.mock("@/platform/index", () => ({ isTauri: true }));

async function renderForm() {
  const { useConnectStore } = await import("@/stores/connectStore");
  useConnectStore.setState({
    acquireInviteSession: () => () => {},
    armInviteLocalPolling: () => {},
    disarmInviteLocalPolling: () => {},
    pinInviteSession: () => {},
    addWorkerLocation: "remote",
    inviteExpired: false,
    inviteSession: {
      inviteCode: "sleap-fullcode",
      remoteInviteCode: "sleap-remotecode",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      hasIroh: true,
      hasLocalWs: true,
      localPollingArmed: false,
      pinned: false,
    },
  });
  const { PairWorkerForm } = await import("@/components/connect/PairWorkerForm");
  render(<PairWorkerForm showCancel={false} />);
}

async function copyCodeOnly(): Promise<string> {
  let copied: string | null = null;
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (t: string) => void (copied = t) },
  });
  try {
    fireEvent.click(await screen.findByRole("button", { name: /Worker already running\?/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(copied).not.toBeNull());
    return copied!;
  } finally {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  }
}

describe("PairWorkerForm SLEAP code per mode (desktop)", () => {
  it("Remote machine mode copies and runs the code without the localhost port", async () => {
    await renderForm();
    expect(await copyCodeOnly()).toBe("sleap-remotecode");
    expect(screen.getByTestId("worker-uvx-command").textContent).toContain("--pair sleap-remotecode");
  });

  it("SSH tunnel mode keeps the full code", async () => {
    await renderForm();
    fireEvent.click(screen.getByRole("tab", { name: "SSH tunnel (localhost)" }));
    expect(await copyCodeOnly()).toBe("sleap-fullcode");
    expect(screen.getByTestId("worker-uvx-command").textContent).toContain("--pair sleap-fullcode");
  });
});
