/**
 * Accounts the training and inference tools sign in to on this computer, as
 * Preferences ▸ Accounts shows them. SLEAP keeps no copy of these keys: the
 * desktop app reads and writes each tool's own credential store (see
 * src-tauri/src/credentials.rs), so a sign-in here works for sleap-nn and
 * the tools' own command-line `login`, and theirs shows up here.
 *
 * Remote jobs (SLEAP Connect workers) sign in on the worker; handing
 * credentials to a worker isn't handled yet.
 */

import type { CredentialService } from "@/platform/backend";

export interface CredentialServiceInfo {
  id: CredentialService;
  name: string;
  /** What SLEAP uses it for. */
  usedFor: string;
  /** What the service calls the secret. */
  keyName: string;
  /** Where to get one. */
  keyUrl: string;
  /** Environment variables that take precedence over the stored key. */
  envVars: string[];
  /** The equivalent command-line sign-in. */
  cliLogin: string;
}

export const CREDENTIAL_SERVICES: Record<CredentialService, CredentialServiceInfo> = {
  wandb: {
    id: "wandb",
    name: "Weights & Biases",
    usedFor: "Logs training runs to wandb.ai when a training config turns W&B on.",
    keyName: "API key",
    keyUrl: "https://wandb.ai/authorize",
    envVars: ["WANDB_API_KEY"],
    cliLogin: "wandb login",
  },
  huggingface: {
    id: "huggingface",
    name: "Hugging Face",
    usedFor: "Downloads pretrained backbones and models that need an account.",
    keyName: "access token",
    keyUrl: "https://huggingface.co/settings/tokens",
    envVars: ["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"],
    cliLogin: "huggingface-cli login",
  },
};

/** "Signed in as talmo", "Signed in", or "Not signed in". */
export function describeSignIn(signedIn: boolean, username: string | null): string {
  if (!signedIn) return "Not signed in";
  return username ? `Signed in as ${username}` : "Signed in";
}
