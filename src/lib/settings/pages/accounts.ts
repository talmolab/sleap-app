/** Accounts: sign-ins SLEAP and its training tools use (W&B, Hugging Face, SLEAP Share). */

import { createElement } from "react";
import { AccountRow } from "@/components/preferences/AccountRow";
import { SleapShareAccountCard } from "@/components/dialogs/SleapShareAccountCard";
import { CREDENTIAL_SERVICES } from "@/lib/credentials";
import type { SettingDef } from "../types";

export const ACCOUNT_SETTINGS: SettingDef[] = [
  {
    id: "accounts.wandb",
    page: "accounts",
    section: "Training tools",
    label: CREDENTIAL_SERVICES.wandb.name,
    description: CREDENTIAL_SERVICES.wandb.usedFor,
    docs: "installation#accounts",
    alsoIn: "Training ▸ Full Configuration ▸ Weights & Biases (the key for one run)",
    aliases: ["wandb", "w&b", "api key", "login", "sign in", "credentials", "netrc"],
    control: { kind: "custom", render: () => createElement(AccountRow, { service: "wandb" }) },
  },
  {
    id: "accounts.huggingface",
    page: "accounts",
    section: "Training tools",
    label: CREDENTIAL_SERVICES.huggingface.name,
    description: CREDENTIAL_SERVICES.huggingface.usedFor,
    docs: "installation#accounts",
    aliases: ["hf", "hugging face", "token", "login", "sign in", "credentials", "backbone", "models"],
    control: { kind: "custom", render: () => createElement(AccountRow, { service: "huggingface" }) },
  },
  {
    id: "accounts.sleapShare",
    page: "accounts",
    section: "SLEAP",
    label: "SLEAP Share",
    description: "Uploading projects to slp.sh and listing your uploads.",
    docs: "installation#accounts",
    alsoIn: "File ▸ Upload to SLEAP Share…, File ▸ Open from SLEAP Share / URL…",
    aliases: ["slp.sh", "github", "share", "upload", "sign in"],
    control: { kind: "custom", render: () => createElement(SleapShareAccountCard) },
  },
];
