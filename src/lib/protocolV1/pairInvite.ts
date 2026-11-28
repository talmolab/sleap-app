/**
 * App-generated reverse-bootstrap pairing sessions (`sleap2` invite codes).
 *
 * - **Desktop (Tauri):** binds an ephemeral iroh listener (`iroh_pair_invite_start`
 *   on `sleap-connect/pair-invite-v1`) AND optionally polls `ws://127.0.0.1:9631`
 *   so both remote GPU workers (via iroh) and same-machine/SSH-tunneled workers
 *   auto-pair with zero copy-back.
 * - **Browser (Web):** generates a local-WS-only `sleap2...` invite and polls
 *   `ws://127.0.0.1:9631` once armed (when the setup card is open/copied, never
 *   on initial page load).
 *
 * Single-use, 60-minute TTL by default, cancelled immediately on claim or when
 * the setup card closes.
 */
import { sleapCmd } from "@/lib/sleapPlugin";
import { APP_VERSION } from "@/lib/version";
import { isTauri } from "@/platform/index";
import type { AgentInfo } from "./envelope";
import type { WebSocketLike, WorkerInfo } from "./client";
import { encodePairInvite } from "./pairCode";
import { DEFAULT_LOCAL_WS_PORT } from "./pairingPlan";
import {
  irohTransportAvailable,
  parseTicketIroh,
  type IrohEndpointInfo,
  type TransportKind,
} from "./transport";

/** Default invite lifetime: 60 minutes (covers cold PyTorch installs and SLURM queue waits). */
export const DEFAULT_INVITE_TTL_SECS = 3600;
const LOCAL_POLL_INTERVAL_MS = 2000;
const LOCAL_PROBE_TIMEOUT_MS = 1500;

export interface PairInviteAcceptedWorker {
  nodeId: string;
  label: string;
  addrs: string[];
  iroh?: IrohEndpointInfo;
  transport: TransportKind;
  ephemeral?: boolean;
  workerInfo?: WorkerInfo;
}

export interface PairInviteSession {
  /** One-line `sleap2...` invite code to pass to `sleap-connect serve --pair`. */
  inviteCode: string;
  /** Unix timestamp (seconds) when this invite expires. */
  expiresAt: number;
  hasIroh: boolean;
  hasLocalWs: boolean;
  /** Start background `ws://127.0.0.1:<port>` polling (idempotent). */
  armLocalPolling: () => void;
  /** Tear down the listener and any background polling timer. */
  cancel: () => Promise<void>;
}

interface IrohPairInviteStartResult {
  sessionId: number;
  appIrohId: string;
  relayUrl?: string | null;
  directAddrs?: string[];
}

type IrohPairInviteEvent =
  | { kind: "offer"; offer_id: number; payload: string }
  | { kind: "ack"; offer_id: number; payload: string }
  | { kind: "closed"; offer_id: number }
  | { kind: "error"; message: string };

interface OfferPayload {
  v?: number;
  type?: string;
  secret?: string;
  worker_node_id?: string;
  worker_nonce?: string;
  worker_sig?: string;
  worker_name?: string;
  ephemeral?: boolean;
  iroh?: unknown;
  addrs?: unknown;
}

interface InviteIpc {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  createChannel: <T>() => { onmessage: ((payload: T) => void) | null };
}

async function defaultInviteIpc(): Promise<InviteIpc> {
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  return {
    invoke,
    createChannel: <T>() => new Channel<T>(),
  };
}

function randomSecretB64Url(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function verifyEd25519(nodeId: string, message: string, sigB64: string): Promise<boolean> {
  try {
    const publicKey = await crypto.subtle.importKey(
      "raw",
      base64UrlToBytes(nodeId) as BufferSource,
      "Ed25519",
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "Ed25519",
      publicKey,
      base64UrlToBytes(sigB64) as BufferSource,
      new TextEncoder().encode(message),
    );
  } catch {
    return false;
  }
}

export interface StartPairInviteOptions {
  /** Called once a worker completes pairing (auto-accepted). */
  onPaired: (worker: PairInviteAcceptedWorker) => void;
  /** Optional callback when the invite reaches its TTL. */
  onExpired?: () => void;
  /** Optional non-fatal status/error callback. */
  onError?: (message: string) => void;
  /** Lifetime in seconds (default: 3600 = 60 min). */
  ttlSecs?: number;
  /** Localhost WS port to embed/poll (default: 9631). */
  wsPort?: number;
  /** Device name reported to the worker in `agent.device_name`. */
  getDeviceName?: () => Promise<string>;
  /** Test injection hooks. */
  irohAvailable?: boolean;
  getIpc?: () => Promise<InviteIpc>;
  createSocket?: (url: string) => WebSocketLike;
  pollIntervalMs?: number;
}

/**
 * Start a new `sleap2` invite session. Generates the invite code immediately;
 * on Desktop binds an ephemeral iroh listener first so the code carries
 * `app_iroh_id` + `relay_url`.
 */
export async function startPairInviteSession(
  opts: StartPairInviteOptions,
): Promise<PairInviteSession> {
  const ttlSecs = opts.ttlSecs ?? DEFAULT_INVITE_TTL_SECS;
  const wsPort = opts.wsPort ?? DEFAULT_LOCAL_WS_PORT;
  const secret = randomSecretB64Url();
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSecs;
  const useIroh = opts.irohAvailable ?? irohTransportAvailable();

  let cancelled = false;
  let claimed = false;
  let sessionId: number | null = null;
  let ipc: InviteIpc | null = null;
  let appIrohId: string | null = null;
  let relayUrl: string | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let pollInFlight = false;
  let activeProbeClient: { close(): void } | null = null;

  // Pending iroh offers waiting for the worker's final `invite.ok` ack.
  const awaitingAck = new Map<number, PairInviteAcceptedWorker>();

  const stopTimers = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  };

  const cancel = async () => {
    if (cancelled) return;
    cancelled = true;
    stopTimers();
    activeProbeClient?.close();
    activeProbeClient = null;
    awaitingAck.clear();
    if (sessionId !== null && ipc) {
      const sid = sessionId;
      sessionId = null;
      try {
        await ipc.invoke(sleapCmd("iroh_pair_invite_cancel"), { sessionId: sid });
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  const buildAgent = async (): Promise<AgentInfo> => {
    const deviceName = opts.getDeviceName ? await opts.getDeviceName() : undefined;
    return {
      name: "sleap-app",
      version: APP_VERSION,
      platform: isTauri ? "tauri" : "web",
      ...(deviceName ? { device_name: deviceName } : {}),
    };
  };

  const handleIrohOffer = async (offerId: number, payload: string) => {
    if (!ipc || sessionId === null || !appIrohId) return;
    const reply = async (body: Record<string, unknown>) => {
      if (!ipc || sessionId === null) return;
      try {
        await ipc.invoke(sleapCmd("iroh_pair_invite_reply"), {
          sessionId,
          offerId,
          replyJson: JSON.stringify(body),
        });
      } catch {
        // Connection may already have closed.
      }
    };

    if (cancelled || claimed || Date.now() / 1000 > expiresAt) {
      await reply({ v: 1, type: "invite.reject", reason: "invite is no longer active" });
      return;
    }

    let offer: OfferPayload;
    try {
      offer = JSON.parse(payload) as OfferPayload;
    } catch {
      await reply({ v: 1, type: "invite.reject", reason: "malformed offer" });
      return;
    }

    if (
      offer.type !== "invite.offer" ||
      typeof offer.secret !== "string" ||
      offer.secret !== secret ||
      typeof offer.worker_node_id !== "string" ||
      typeof offer.worker_nonce !== "string" ||
      typeof offer.worker_sig !== "string"
    ) {
      await reply({ v: 1, type: "invite.reject", reason: "invalid invite secret or offer" });
      return;
    }

    const sigOk = await verifyEd25519(
      offer.worker_node_id,
      `${secret}:${appIrohId}`,
      offer.worker_sig,
    );
    if (!sigOk) {
      await reply({ v: 1, type: "invite.reject", reason: "invalid worker signature" });
      return;
    }

    // Re-check after async verification to prevent races.
    if (cancelled || claimed) {
      await reply({ v: 1, type: "invite.reject", reason: "invite already claimed" });
      return;
    }
    claimed = true;
    stopTimers();

    const { getClientIdentity } = await import("./identity");
    const identity = await getClientIdentity();
    const clientSig = await identity.sign(`${offer.worker_nonce}:${secret}`);
    const agent = await buildAgent();

    const irohInfo = parseTicketIroh(offer.iroh) ?? { nodeId: offer.worker_node_id };
    const addrs = Array.isArray(offer.addrs)
      ? offer.addrs.filter((a): a is string => typeof a === "string" && a.length > 0)
      : [];
    const label =
      typeof offer.worker_name === "string" && offer.worker_name.trim()
        ? offer.worker_name.trim()
        : `Worker ${offer.worker_node_id.slice(0, 8)}`;

    awaitingAck.set(offerId, {
      nodeId: offer.worker_node_id,
      label,
      addrs,
      iroh: irohInfo,
      transport: "iroh",
      ephemeral: offer.ephemeral === true ? true : undefined,
    });

    await reply({
      v: 1,
      type: "invite.accept",
      client_node_id: identity.nodeId,
      client_sig: clientSig,
      agent,
    });
  };

  if (useIroh) {
    try {
      ipc = await (opts.getIpc ?? defaultInviteIpc)();
      const channel = ipc.createChannel<IrohPairInviteEvent>();
      channel.onmessage = (event) => {
        if (event.kind === "offer") {
          void handleIrohOffer(event.offer_id, event.payload);
        } else if (event.kind === "ack") {
          const worker = awaitingAck.get(event.offer_id);
          awaitingAck.delete(event.offer_id);
          if (!worker) return;
          try {
            const ack = JSON.parse(event.payload) as { type?: string; reason?: string };
            if (ack.type === "invite.ok") {
              void cancel();
              opts.onPaired(worker);
            } else {
              claimed = false;
              opts.onError?.(ack.reason ?? "Worker rejected pairing");
            }
          } catch {
            claimed = false;
          }
        } else if (event.kind === "closed") {
          if (awaitingAck.delete(event.offer_id)) {
            claimed = false;
          }
        } else if (event.kind === "error") {
          opts.onError?.(event.message);
        }
      };

      const started = (await ipc.invoke(sleapCmd("iroh_pair_invite_start"), {
        onEvent: channel,
      })) as IrohPairInviteStartResult;
      sessionId = started.sessionId;
      appIrohId = started.appIrohId;
      relayUrl = started.relayUrl ?? null;
    } catch (err) {
      // Fall back to local-WS-only invite if iroh listener bind fails.
      opts.onError?.(
        err instanceof Error ? err.message : "Could not start desktop iroh pairing listener",
      );
    }
  }

  const inviteCode = await encodePairInvite({
    secret,
    expires_at: expiresAt,
    app_iroh_id: appIrohId,
    relay_url: relayUrl,
    ws_port: wsPort,
  });

  const pollLocalOnce = async () => {
    if (cancelled || claimed || pollInFlight) return;
    if (Date.now() / 1000 > expiresAt) {
      await cancel();
      opts.onExpired?.();
      return;
    }
    pollInFlight = true;
    const url = `ws://127.0.0.1:${wsPort}`;
    try {
      const [{ WorkerClient }, { getClientIdentity }] = await Promise.all([
        import("./client"),
        import("./identity"),
      ]);
      if (cancelled || claimed) return;
      const identity = await getClientIdentity();
      if (cancelled || claimed) return;
      const agent = await buildAgent();
      if (cancelled || claimed) return;
      const client = new WorkerClient({
        url,
        identity,
        agent,
        createSocket: opts.createSocket,
        requestTimeoutMs: LOCAL_PROBE_TIMEOUT_MS,
      });
      activeProbeClient = client;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          client.connect(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("timeout")), LOCAL_PROBE_TIMEOUT_MS);
          }),
        ]);
        if (cancelled || claimed) return;
        await client.pairClaim(secret);
        if (cancelled || claimed) return;
        claimed = true;
        const nodeId = client.peerNodeId!;
        let info: WorkerInfo | undefined;
        try {
          info = await client.workerInfo();
        } catch {
          // Optional metadata — connectToWorker will fetch it later.
        }
        const label = info?.workerName?.trim() || `Worker ${nodeId.slice(0, 8)}`;
        const worker: PairInviteAcceptedWorker = {
          nodeId,
          label,
          addrs: [url],
          transport: "ws",
          ephemeral: info?.ephemeral ? true : undefined,
          workerInfo: info,
        };
        await cancel();
        opts.onPaired(worker);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (activeProbeClient === client) activeProbeClient = null;
        client.close();
      }
    } catch {
      // No matching local worker yet — stay quiet and retry on next poll tick.
    } finally {
      pollInFlight = false;
    }
  };

  const armLocalPolling = () => {
    if (cancelled || claimed || pollTimer !== null) return;
    void pollLocalOnce();
    pollTimer = setInterval(() => {
      void pollLocalOnce();
    }, opts.pollIntervalMs ?? LOCAL_POLL_INTERVAL_MS);
  };

  expiryTimer = setTimeout(() => {
    if (!cancelled && !claimed) {
      void cancel();
      opts.onExpired?.();
    }
  }, ttlSecs * 1000);

  return {
    inviteCode,
    expiresAt,
    hasIroh: appIrohId !== null,
    hasLocalWs: true,
    armLocalPolling,
    cancel,
  };
}
