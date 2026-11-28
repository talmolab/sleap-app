/**
 * How the app will reach a worker from a pasted pairing code — the one
 * decision behind the pairing form, so the form never asks the user to pick
 * a transport (they don't know what iroh or a WebSocket is, and shouldn't
 * have to).
 *
 * - Desktop app + the code has a relay → iroh: direct when it can be,
 *   through the relay when it can't. This covers nearly everyone.
 * - Else a network address in the code (or typed under "Advanced") → a
 *   plain WebSocket, which needs the worker reachable on the network/VPN.
 * - Else nothing can work as-is: say why and open the address box.
 */

import type { TransportKind } from "./transport";
import type { WebSocketLike } from "./client";

/** Default local WebSocket address probed for same-machine browser pairing. */
export const DEFAULT_LOCAL_WS_PORT = 9631;
export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 1500;

/** The parts of a decoded pairing code (or legacy JSON ticket) this needs. */
export interface PairingCodeInfo {
  /** Worker's public identity (used to match a same-machine loopback probe). */
  nodeId?: string;
  /** Unix seconds, if the code carries an expiry. */
  expiresAt?: number;
  addrs: string[];
  /** Whether the code has a relay to dial over iroh. */
  hasRelay: boolean;
}

export type PairingPlan =
  | {
      kind: "ready";
      transport: TransportKind;
      /** One line for the user: how it will connect. */
      detail: string;
      /** Resolved WS address when auto-probed (e.g. `ws://127.0.0.1:9631`). */
      resolvedAddr?: string;
    }
  | {
      kind: "needs-address";
      /** Why the address box opened. */
      reason: string;
    }
  | { kind: "error"; message: string };

export const NOT_A_CODE =
  "That doesn't look like a pairing code. Copy the whole line starting with sleap1.";

/**
 * Probe `ws://127.0.0.1:<port>` to see if the worker identified by `nodeId`
 * is running locally on this computer (or forwarded over an SSH tunnel).
 * Verifies the worker's cryptographic `hello.proof` via `WorkerClient.connect()`.
 * Returns the matched `ws://127.0.0.1:<port>` URL, or `null` on timeout/mismatch/error.
 */
export async function probeLocalWorker(
  nodeId: string,
  opts: {
    port?: number;
    timeoutMs?: number;
    createSocket?: (url: string) => WebSocketLike;
  } = {},
): Promise<string | null> {
  const port = opts.port ?? DEFAULT_LOCAL_WS_PORT;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
  const url = `ws://127.0.0.1:${port}`;
  try {
    const [{ WorkerClient }, { getClientIdentity }] = await Promise.all([
      import("./client"),
      import("./identity"),
    ]);
    const identity = await getClientIdentity();
    const client = new WorkerClient({
      url,
      identity,
      agent: { name: "sleap-app", version: "0", platform: "web" },
      createSocket: opts.createSocket,
      requestTimeoutMs: timeoutMs,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.connect(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("probe timeout")), timeoutMs);
        }),
      ]);
      return client.peerNodeId === nodeId ? url : null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      client.close();
    }
  } catch {
    return null;
  }
}

export function planPairing(
  code: PairingCodeInfo,
  opts: {
    irohAvailable: boolean;
    addrOverride?: string;
    /** Localhost URL verified by `probeLocalWorker` for same-machine browser pairing. */
    localProbeUrl?: string | null;
    now?: number;
  },
): PairingPlan {
  const now = opts.now ?? Date.now() / 1000;
  if (code.expiresAt !== undefined && code.expiresAt <= now) {
    const mins = Math.max(1, Math.round((now - code.expiresAt) / 60));
    return {
      kind: "error",
      message: `This code expired ${mins} min ago. Run sleap-connect pair on the worker for a new one.`,
    };
  }
  const typed = opts.addrOverride?.trim();
  if (typed) {
    return { kind: "ready", transport: "ws", detail: `Connects to ${typed}.`, resolvedAddr: typed };
  }
  if (opts.irohAvailable && code.hasRelay) {
    return {
      kind: "ready",
      transport: "iroh",
      detail: "Connects directly when it can, through a relay when it can't.",
    };
  }
  if (code.addrs.length) {
    return {
      kind: "ready",
      transport: "ws",
      detail: `Connects over your network (${code.addrs[0]}).`,
    };
  }
  if (code.hasRelay) {
    if (opts.localProbeUrl) {
      return {
        kind: "ready",
        transport: "ws",
        detail: `Found this worker on this computer (${opts.localProbeUrl}).`,
        resolvedAddr: opts.localProbeUrl,
      };
    }
    return {
      kind: "needs-address",
      reason:
        "The web version can only connect to workers on this computer or via an SSH tunnel (ws://127.0.0.1:9631). For a remote GPU machine, use the SLEAP desktop app.",
    };
  }
  return {
    kind: "needs-address",
    reason:
      "This code doesn't say how to reach the worker. Make sure it's running (sleap-connect serve), then run sleap-connect pair again.",
  };
}

/**
 * The transport to reconnect a paired worker over: iroh whenever this app
 * can use it and the worker has iroh info, else its network address.
 */
export function preferredTransport(
  worker: { iroh?: unknown; addrs: string[] },
  irohAvailable: boolean,
): TransportKind | null {
  if (irohAvailable && worker.iroh) return "iroh";
  if (worker.addrs.length) return "ws";
  return null;
}
