/**
 * Pure builder for the cross-platform `uvx` command that launches a
 * `sleap-connect` worker (identical on bash, zsh, PowerShell 5.1/7, SLURM,
 * and Run:ai) and package specifiers for `uv tool install`.
 */
import type { SleapNnChannel } from "@/lib/sleapNnVersion";

export type WorkerChannel = SleapNnChannel;

/** Pre-release `sleap-connect[nn]` spec (bundles sleap-nn 0.4.0a0 + backbones + sleap-io 0.10.0a0). */
export const SLEAP_CONNECT_PRERELEASE_SPEC = "sleap-connect[nn]>=0.1.0a0";

/** Stable `sleap-connect[nn]` spec (sleap-nn 0.3.x). */
export const SLEAP_CONNECT_STABLE_SPEC = "sleap-connect[nn]";

/** Bare `sleap-connect` spec (no `[nn]` extra, for desktop `uv tool install`). */
export function sleapConnectToolSpec(channel: SleapNnChannel): string {
  return channel === "prerelease" ? "sleap-connect>=0.1.0a0" : "sleap-connect";
}

/**
 * Single cross-platform `uvx` one-liner to start (or reuse) a worker in the
 * user's data folder. When `pairInvite` (`sleap2...`) is provided, embeds
 * `--pair <invite>` so the worker pairs automatically with zero copy-back.
 */
export function buildWorkerUvxCommand(opts: {
  channel: WorkerChannel;
  pairInvite?: string | null;
}): string {
  const pkg =
    opts.channel === "prerelease"
      ? SLEAP_CONNECT_PRERELEASE_SPEC
      : SLEAP_CONNECT_STABLE_SPEC;
  const pairFlag = opts.pairInvite ? ` --pair ${opts.pairInvite}` : "";
  return `uvx --python 3.11 --from "${pkg}" --torch-backend auto sleap-connect serve${pairFlag}`;
}
