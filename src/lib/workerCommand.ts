/**
 * Pure builders for cross-platform `uvx` commands that launch a `sleap-connect`
 * worker (identical on bash, zsh, PowerShell 5.1/7, SLURM, and Run:ai),
 * SSH tunnel commands, and package specifiers for `uv tool install`.
 */
import type { SleapNnChannel } from "@/lib/sleapNnVersion";

export type WorkerChannel = SleapNnChannel;
export type WorkerExposureMode = "local" | "remote";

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
 * user's data folder.
 *
 * - `mode: "local"` (default, ALWAYS used on web `app.sleap.ai`): emits explicit
 *   `--local-only` (loopback `127.0.0.1` only, iroh off).
 * - `mode: "remote"` (desktop only): emits explicit `--remote` (E2EE iroh
 *   direct + `relay.sleap.ai`).
 * - When `pairInvite` (`sleap2...`) is provided, embeds `--pair <invite>`.
 */
export function buildWorkerUvxCommand(opts: {
  channel: WorkerChannel;
  mode?: WorkerExposureMode;
  pairInvite?: string | null;
}): string {
  const pkg =
    opts.channel === "prerelease"
      ? SLEAP_CONNECT_PRERELEASE_SPEC
      : SLEAP_CONNECT_STABLE_SPEC;
  const modeFlag = opts.mode === "remote" ? " --remote" : " --local-only";
  const pairFlag = opts.pairInvite ? ` --pair ${opts.pairInvite}` : "";
  return `uvx --python 3.11 --from "${pkg}" --torch-backend auto sleap-connect serve${modeFlag}${pairFlag}`;
}

/**
 * Standard SSH port-forwarding command for connecting to a `--local-only`
 * remote worker from web (`app.sleap.ai`) or desktop without using a relay.
 */
export function buildSshTunnelCommand(opts?: {
  wsPort?: number;
  blobPort?: number;
  target?: string;
}): string {
  const wsPort = opts?.wsPort ?? 9631;
  const blobPort = opts?.blobPort ?? 9632;
  const target = opts?.target ?? "<user>@<host>";
  return `ssh -L ${wsPort}:127.0.0.1:${wsPort} -L ${blobPort}:127.0.0.1:${blobPort} ${target}`;
}
