/**
 * Preferences ▸ Accounts on desktop: each account shows whether this
 * computer is signed in and where that comes from (the tool's own credential
 * store, or an environment variable), signs in with a key the service
 * accepts, refuses one it doesn't, and can't sign out of an environment
 * variable. The desktop commands are mocked; credentials.rs has its own tests.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "../bun-test";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import type { CredentialService, CredentialStatus } from "@/platform/backend";

vi.mock("@/lib/platform", () => ({ isTauri: true, isMac: false, modKey: "Ctrl", altKey: "Alt" }));

const stored: Record<CredentialService, { key: string | null; env: string | null; user: string | null }> = {
  wandb: { key: null, env: null, user: null },
  huggingface: { key: null, env: null, user: null },
};
const signInCalls: string[] = [];

const status = (service: CredentialService): CredentialStatus => {
  const s = stored[service];
  const signedIn = Boolean(s.env || s.key);
  return {
    service,
    signedIn,
    source: s.env ? "env" : s.key ? "file" : null,
    location: s.env ? "WANDB_API_KEY" : s.key ? "/home/me/.netrc" : null,
    storePath: "/home/me/.netrc",
    username: signedIn ? s.user : null,
  };
};

vi.mock("@/platform/backend", () => ({
  credentialStatus: async (service: CredentialService) => ({ ...status(service), username: null }),
  credentialVerify: async (service: CredentialService) => status(service),
  credentialSignIn: async (service: CredentialService, key: string) => {
    signInCalls.push(key);
    if (key !== "good-key") throw new Error("Weights & Biases didn't accept this API key.");
    stored[service] = { key, env: null, user: "talmo" };
    return status(service);
  },
  credentialSignOut: async (service: CredentialService) => {
    if (stored[service].env) throw new Error("This sign-in comes from the WANDB_API_KEY environment variable.");
    stored[service] = { key: null, env: null, user: null };
    return status(service);
  },
}));

beforeEach(async () => {
  stored.wandb = { key: null, env: null, user: null };
  stored.huggingface = { key: null, env: null, user: null };
  signInCalls.length = 0;
  const { useCredentialsStore } = await import("@/stores/credentialsStore");
  const empty = { status: null, busy: false, error: null, verified: false };
  useCredentialsStore.setState({ accounts: { wandb: empty, huggingface: empty } });
});
afterEach(() => cleanup());

async function renderRow(service: CredentialService = "wandb") {
  const { AccountRow } = await import("@/components/preferences/AccountRow");
  render(<AccountRow service={service} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Check again" })).not.toBeDisabled());
}

describe("Preferences ▸ Accounts", () => {
  it("shows a computer that isn't signed in, and signs in with a key the service accepts", async () => {
    await renderRow();
    expect(screen.getByText("Not signed in")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sign in…" }));
    fireEvent.change(screen.getByLabelText("Weights & Biases API key"), { target: { value: "good-key" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    });
    await waitFor(() => expect(screen.getByText(/Signed in as talmo/)).toBeTruthy());
    expect(signInCalls).toEqual(["good-key"]);
    expect(screen.getByText("Saved in /home/me/.netrc")).toBeTruthy();
    // The key field is gone once signed in.
    expect(screen.queryByLabelText("Weights & Biases API key")).toBeNull();
  });

  it("keeps a refused key out and says why", async () => {
    await renderRow();
    fireEvent.click(screen.getByRole("button", { name: "Sign in…" }));
    fireEvent.change(screen.getByLabelText("Weights & Biases API key"), { target: { value: "bad-key" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    });
    expect(screen.getByRole("alert").textContent).toMatch(/Not signed in\..*didn't accept/);
    expect(stored.wandb.key).toBeNull();
  });

  it("names the environment variable a sign-in comes from, and offers no sign-out for it", async () => {
    stored.wandb = { key: null, env: "k", user: "lab" };
    await renderRow();
    await waitFor(() => expect(screen.getByText(/Signed in as lab/)).toBeTruthy());
    expect(screen.getByText("From the WANDB_API_KEY environment variable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("signs out after asking", async () => {
    stored.wandb = { key: "good-key", env: null, user: "talmo" };
    await renderRow();
    const { useConfirmStore } = await import("@/stores/confirmStore");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(useConfirmStore.getState().request?.title).toBe("Sign out of Weights & Biases"));
    await act(async () => {
      useConfirmStore.getState().respond(true);
    });
    await waitFor(() => expect(screen.getByText("Not signed in")).toBeTruthy());
    expect(stored.wandb.key).toBeNull();
  });

});
