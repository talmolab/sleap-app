/**
 * Add Worker layout: location / OS / run tabs, the "Start Worker" and
 * "Worker already running?" sections, and a status line that only says it is
 * listening once a command or code has been copied.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { __resetSharedInviteSession } from "@/stores/connectStore";
import { PairWorkerForm } from "@/components/connect/PairWorkerForm";

const armLocalPolling = vi.fn();
const startPairInviteSessionMock = vi.fn(async () => ({
  inviteCode: "sleap2layoutinvite",
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  hasIroh: false,
  hasLocalWs: true,
  armLocalPolling,
  disarmLocalPolling: vi.fn(),
  cancel: vi.fn(async () => {}),
}));

vi.mock("@/lib/protocolV1/pairInvite", () => ({
  DEFAULT_INVITE_TTL_SECS: 3600,
  startPairInviteSession: startPairInviteSessionMock,
}));

beforeEach(() => {
  startPairInviteSessionMock.mockClear();
  armLocalPolling.mockClear();
  __resetSharedInviteSession();
});

afterEach(() => {
  cleanup();
  __resetSharedInviteSession();
});

describe("Add Worker layout", () => {
  it("opens on Start Worker, with the paste box tucked under 'Worker already running?'", async () => {
    render(<PairWorkerForm showCancel={false} />);
    expect(screen.getByRole("button", { name: /Start Worker/ })).toHaveAttribute("aria-expanded", "true");
    const running = screen.getByRole("button", { name: /Worker already running\?/ });
    expect(running).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("Worker's pairing code")).not.toBeInTheDocument();

    fireEvent.click(running);
    const box = screen.getByLabelText("Worker's pairing code");
    const atPrompt = await screen.findByTestId("sleap-code-at-prompt");
    // The paste box comes first; SLEAP's own code is below it.
    expect(box.compareDocumentPosition(atPrompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("switches the uv install command with the OS tabs", () => {
    render(<PairWorkerForm showCancel={false} />);
    expect(screen.getByTestId("worker-uv-install-command").textContent).toContain("install.sh | sh");
    fireEvent.click(screen.getByRole("tab", { name: "Windows" }));
    expect(screen.getByTestId("worker-uv-install-command").textContent).toContain("install.ps1 | iex");
    expect(screen.getByRole("tab", { name: "Windows" })).toHaveAttribute("aria-selected", "true");
  });

  it("offers a background command that installs sleap-connect, then starts it with --background", async () => {
    render(<PairWorkerForm showCancel={false} />);
    await waitFor(() => expect(screen.getByTestId("worker-uvx-command").textContent).toContain("sleap2layoutinvite"));
    fireEvent.click(screen.getByRole("tab", { name: /Keep running in the background/ }));
    const lines = (screen.getByTestId("worker-background-command").textContent ?? "").split("\n");
    expect(lines[0]).toMatch(/^uv tool install .*"sleap-connect\[nn\]>=0\.1\.0a3"$/);
    expect(lines[1]).toBe("sleap-connect serve --local-only --background --pair sleap2layoutinvite");
  });

  it("says how long the code works until something is copied, then that it is listening", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => {} },
    });
    render(<PairWorkerForm showCancel={false} />);
    await waitFor(() =>
      expect(screen.getByTestId("invite-status")).toHaveTextContent(/Your code works for \d+ more min/),
    );
    expect(screen.getByTestId("invite-status")).not.toHaveTextContent(/Listening/);

    fireEvent.click(screen.getByRole("button", { name: "Copy worker command" }));
    await waitFor(() => expect(armLocalPolling).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("invite-status")).toHaveTextContent(/Listening/));
  });
});
