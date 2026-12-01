/**
 * Relayed bulk-transfer guard for iroh connections.
 *
 * When hole-punching cannot establish a direct P2P UDP path and traffic falls
 * back to `us.relay.sleap.ai` / `eu.relay.sleap.ai` (rate-limited at 64 KiB/s per client), control RPCs,
 * telemetry, and small files (< 5 MB) work smoothly, whereas bulk job uploads
 * or result downloads (> 5 MB) would crawl and burn shared relay bandwidth.
 *
 * Policy (Wave 1 aligned plan):
 * - Direct P2P, WebSocket/local/SSH, or transfers <= 5 MB: allow silently.
 * - While within the 4s hole-punch grace window after iroh connect: allow.
 * - Settled relayed path + 5 MB < bytes <= 50 MB: block by default with a
 *   fallback card (SLEAP Share `slp.sh`, files on worker, SSH tunnel) plus an
 *   explicit "Transfer anyway (slow)" override.
 * - Settled relayed path + bytes > 50 MB: hard-block with the fallback card
 *   (no slow override).
 */

import type { IrohConnectionPath } from "./tauriIrohSocket";
import type { TransportKind } from "./transport";

export const RELAY_BULK_SOFT_LIMIT_BYTES = 5 * 1024 * 1024;
export const RELAY_BULK_HARD_LIMIT_BYTES = 50 * 1024 * 1024;
/** Grace period after iroh connect before treating `"relayed"` as settled (allows UDP hole-punching to complete). */
export const HOLE_PUNCH_GRACE_MS = 4_000;
/** Conservative throughput estimate for relayed transfers (matches Lightsail relay 64 KiB/s cap). */
export const RELAY_ESTIMATED_BYTES_PER_SEC = 64 * 1024;

export interface ConnectionPathInfo {
  path: IrohConnectionPath;
  rttMs: number | null;
  relayUrl: string | null;
  /** Timestamp (ms) when this iroh connection opened. */
  connectedAt: number;
  /** Timestamp (ms) of the last path update. */
  updatedAt: number;
}

export type RelayTransferDecision =
  | { kind: "allow" }
  | {
      kind: "warn-overridable";
      bytes: number;
      limitBytes: number;
      hardLimitBytes: number;
      estimatedSeconds: number;
      relayHost: string | null;
    }
  | {
      kind: "block-hard";
      bytes: number;
      hardLimitBytes: number;
      relayHost: string | null;
    };

function extractHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Whether a worker connection is on a settled relayed iroh path (past hole-punch grace). */
export function isSettledRelayedConnection(
  route: TransportKind | null | undefined,
  pathInfo: ConnectionPathInfo | null | undefined,
  now: number = Date.now(),
): boolean {
  if (route !== "iroh" || !pathInfo) return false;
  if (pathInfo.path !== "relayed") return false;
  return now - pathInfo.connectedAt >= HOLE_PUNCH_GRACE_MS;
}

export function evaluateRelayTransferGuard(opts: {
  route: TransportKind | null | undefined;
  pathInfo: ConnectionPathInfo | null | undefined;
  bytes: number;
  now?: number;
}): RelayTransferDecision {
  const now = opts.now ?? Date.now();
  if (!isSettledRelayedConnection(opts.route, opts.pathInfo, now)) {
    return { kind: "allow" };
  }
  if (!Number.isFinite(opts.bytes) || opts.bytes <= RELAY_BULK_SOFT_LIMIT_BYTES) {
    return { kind: "allow" };
  }
  const relayHost = extractHost(opts.pathInfo?.relayUrl);
  if (opts.bytes > RELAY_BULK_HARD_LIMIT_BYTES) {
    return {
      kind: "block-hard",
      bytes: opts.bytes,
      hardLimitBytes: RELAY_BULK_HARD_LIMIT_BYTES,
      relayHost,
    };
  }
  return {
    kind: "warn-overridable",
    bytes: opts.bytes,
    limitBytes: RELAY_BULK_SOFT_LIMIT_BYTES,
    hardLimitBytes: RELAY_BULK_HARD_LIMIT_BYTES,
    estimatedSeconds: Math.max(1, Math.ceil(opts.bytes / RELAY_ESTIMATED_BYTES_PER_SEC)),
    relayHost,
  };
}

/** Thrown when a relayed bulk transfer is blocked without explicit user override. */
export class RelayedTransferBlockedError extends Error {
  readonly decision: Exclude<RelayTransferDecision, { kind: "allow" }>;
  constructor(decision: Exclude<RelayTransferDecision, { kind: "allow" }>) {
    const mb = (decision.bytes / (1024 * 1024)).toFixed(1);
    const msg =
      decision.kind === "block-hard"
        ? `Transfer (${mb} MB) exceeds the 50 MB limit for relayed connections. Use SLEAP Share (slp.sh), files already on the worker, or an SSH tunnel (--local-only).`
        : `Transfer (${mb} MB) is over the 5 MB default limit for relayed connections. Use SLEAP Share (slp.sh), files on the worker, an SSH tunnel, or choose "Transfer anyway (slow)".`;
    super(msg);
    this.name = "RelayedTransferBlockedError";
    this.decision = decision;
  }
}
