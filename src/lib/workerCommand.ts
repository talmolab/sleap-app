/**
 * Pure builders for cross-platform `uvx` commands that launch a `sleap-connect`
 * worker (identical on bash, zsh, PowerShell 5.1/7, SLURM, and Run:ai),
 * SSH tunnel commands, and package specifiers for `uv tool install`.
 */
import { commitInstallSpec } from "@/lib/devBranch";
import type { SleapNnChannel } from "@/lib/sleapNnVersion";

export type WorkerChannel = SleapNnChannel;
export type WorkerExposureMode = "local" | "remote";

/**
 * Pre-release `sleap-connect[nn]` spec required by SLEAP 0.2 (protocol v2:
 * `--remote`, `--pair sleap-...`, `--managed`). Its `[nn]` extra bundles
 * `sleap-nn[torch,backbones]>=0.4.0a0,<0.5.0` and `sleap-io>=0.10.0a0,<0.11.0`.
 *
 * Unpinned `sleap-connect` / `sleap-connect[nn]` resolves to `0.0.8` (protocol v1)
 * on PyPI and always fails with protocol-v2 flags, so every worker command and
 * tool install on `0.2` must pin `>=0.1.0a3`.
 */
export const SLEAP_CONNECT_PRERELEASE_SPEC = "sleap-connect[nn]>=0.1.0a3";

/** Bare `sleap-connect` spec (no `[nn]` extra, for desktop `uv tool install`). */
export const SLEAP_CONNECT_TOOL_SPEC = "sleap-connect>=0.1.0a3";

/**
 * Release channel for the `sleap-connect` uv tool on this computer. There is no
 * `stable`: the newest full release on PyPI (`0.0.8`) is protocol v1, which
 * this version of SLEAP can't talk to.
 */
export type SleapConnectChannel = "latest" | "dev";

/** The first `sleap-connect` this version of SLEAP pairs with (protocol v2 and the one `sleap-` code). */
export const MIN_SLEAP_CONNECT_VERSION = "0.1.0a3";

/**
 * The `sleap-connect` requirement for `uv tool install` on this computer:
 * `>=0.1.0a3` from PyPI whatever the local `sleap-nn` channel, because protocol
 * v2 (`--remote`, `--pair sleap-...`, `--managed`) needs it, or the source at
 * `commit` on the Dev channel. `withNn` adds the `[nn]` extra.
 */
export function sleapConnectToolSpec({
  commit = null,
  withNn = false,
}: { commit?: string | null; withNn?: boolean } = {}): string {
  if (commit) return commitInstallSpec("sleap-connect", withNn ? ["nn"] : [], commit);
  return withNn ? SLEAP_CONNECT_PRERELEASE_SPEC : SLEAP_CONNECT_TOOL_SPEC;
}

/**
 * Single cross-platform `uvx` one-liner to start (or reuse) a worker in the
 * user's data folder.
 *
 * - `mode: "local"` (default, ALWAYS used on web `app.sleap.ai`): emits explicit
 *   `--local-only` (loopback `127.0.0.1` only, iroh off).
 * - `mode: "remote"` (desktop only): emits explicit `--remote` (E2EE iroh
 *   direct + `us.relay.sleap.ai` / `eu.relay.sleap.ai`).
 * - When `pairInvite` (SLEAP's `sleap-...` code) is provided, embeds `--pair <invite>`.
 * - Always pins `SLEAP_CONNECT_PRERELEASE_SPEC` (`>=0.1.0a3`) so `uvx` never
 *   falls back to protocol-v1 `sleap-connect 0.0.8`.
 */
export function buildWorkerUvxCommand(opts: {
  channel?: WorkerChannel;
  mode?: WorkerExposureMode;
  pairInvite?: string | null;
} = {}): string {
  const pkg = SLEAP_CONNECT_PRERELEASE_SPEC;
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

export type WorkerOs = "unix" | "windows";

/** uv's official installer one-liner for the worker's OS. */
export function buildUvInstallCommand(os: WorkerOs): string {
  return os === "windows"
    ? 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"'
    : "curl -LsSf https://astral.sh/uv/install.sh | sh";
}

/**
 * Install `sleap-connect` as a uv tool, then start it in the background, so it
 * keeps running after the terminal or SSH session closes. Two lines.
 */
export function buildWorkerBackgroundCommands(opts: {
  mode?: WorkerExposureMode;
  pairInvite?: string | null;
} = {}): string {
  const modeFlag = opts.mode === "remote" ? " --remote" : " --local-only";
  const pairFlag = opts.pairInvite ? ` --pair ${opts.pairInvite}` : "";
  return (
    `uv tool install --python 3.11 --torch-backend auto "${SLEAP_CONNECT_PRERELEASE_SPEC}"\n` +
    `sleap-connect serve${modeFlag} --background${pairFlag}`
  );
}
