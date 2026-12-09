/**
 * Sign-in state of the accounts in Preferences ▸ Accounts (W&B, Hugging
 * Face), read from each tool's own credential store on this computer. Not
 * persisted: the stores are the source of truth, and they can change outside
 * SLEAP (`wandb login`, an environment variable), so this is re-read when the
 * page opens.
 */

import { create } from "zustand";
import { isTauri } from "@/lib/platform";
import {
  credentialSignIn,
  credentialSignOut,
  credentialStatus,
  credentialVerify,
  type CredentialService,
  type CredentialStatus,
} from "@/platform/backend";

export interface AccountState {
  status: CredentialStatus | null;
  /** A status read or a check with the service is in flight. */
  busy: boolean;
  /** The last read, check, sign-in or sign-out failed, and why. */
  error: string | null;
  /** The service accepted the stored credential (checked this session). */
  verified: boolean;
}

const EMPTY: AccountState = { status: null, busy: false, error: null, verified: false };

interface CredentialsState {
  accounts: Record<CredentialService, AccountState>;
  /** Read the stored credential, then ask the service whose it is (unless `quick`). */
  refresh: (service: CredentialService, opts?: { quick?: boolean }) => Promise<void>;
  /** Check `key` with the service and save it; returns the error, or null. */
  signIn: (service: CredentialService, key: string) => Promise<string | null>;
  signOut: (service: CredentialService) => Promise<string | null>;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const useCredentialsStore = create<CredentialsState>()((set, get) => {
  const patch = (service: CredentialService, p: Partial<AccountState>) =>
    set((s) => ({ accounts: { ...s.accounts, [service]: { ...s.accounts[service], ...p } } }));

  return {
    accounts: { wandb: EMPTY, huggingface: EMPTY },

    refresh: async (service, opts = {}) => {
      if (!isTauri) return;
      patch(service, { busy: true, error: null });
      try {
        const status = await credentialStatus(service);
        patch(service, { status, verified: false });
        if (status.signedIn && !opts.quick) {
          const checked = await credentialVerify(service);
          patch(service, { status: checked, verified: true });
        }
      } catch (e) {
        patch(service, { error: message(e) });
      } finally {
        patch(service, { busy: false });
      }
    },

    signIn: async (service, key) => {
      patch(service, { busy: true, error: null });
      try {
        const status = await credentialSignIn(service, key);
        patch(service, { status, verified: true, busy: false });
        return null;
      } catch (e) {
        patch(service, { busy: false });
        return message(e);
      }
    },

    signOut: async (service) => {
      patch(service, { busy: true, error: null });
      try {
        const status = await credentialSignOut(service);
        patch(service, { status, verified: false, busy: false });
        return null;
      } catch (e) {
        patch(service, { busy: false, error: message(e) });
        return message(e);
      } finally {
        if (get().accounts[service].busy) patch(service, { busy: false });
      }
    },
  };
});
