/**
 * App-generated reverse-bootstrap pairing sessions (`sleap2` invite codes, protocol v2).
 *
 * - **Desktop (Tauri):** binds an ephemeral iroh listener (`iroh_pair_invite_start`
 *   on `sleap-connect/pair-invite-v1`), and polls `ws://127.0.0.1:9631` ONLY when
 *   explicitly armed in local/SSH mode.
 * - **Browser (Web):** generates a local-WS-only `sleap2...` invite and polls
 *   `ws://127.0.0.1:9631` once armed.
 *
 * Protocol v2 hardening:
 * - Requires `offer.v === 2` (rejects v1 with an upgrade prompt).
 * - Asserts `remote_node_id === offer.worker_node_id` (authenticated QUIC peer).
 * - Verifies Ed25519 `worker_sig` over the canonical domain-separated offer array:
 *   `"sleap-connect:v2:invite-offer:" + JSON.stringify([secret, appIrohId,
 *    workerNodeId, workerNonce, workerName, Boolean(ephemeral), irohNodeId,
 *    irohRelayUrl, [...irohDirectAddrs].sort(), [...addrs].sort()])`.
 * - Signs `invite.accept` (`v: 2`) over `"sleap-connect:v2:invite-accept:" +
 *   JSON.stringify([secret, workerNonce, workerNodeId, clientNodeId])`.
 * - Supports explicit 1-click user approval (`onOffer`) before sending `invite.accept`
 *   or claiming a local WS pairing secret.
 */
import { sleapCmd } from "@/lib/sleapPlugin";
import { APP_VERSION } from "@/lib/version";
import { isTauri } from "@/platform/index";
import type { AgentInfo } from "./envelope";
import type { WebSocketLike, WorkerInfo } from "./client";
import {
  formatKeyFingerprint,
  isValidNonce,
  SIGN_DOMAIN_INVITE_ACCEPT,
} from "./identity";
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

const INVITE_OFFER_DOMAIN_PREFIX = "sleap-connect:v2:invite-offer:";

export interface PairInviteAcceptedWorker {
  nodeId: string;
  label: string;
  addrs: string[];
  iroh?: IrohEndpointInfo;
  transport: TransportKind;
  ephemeral?: boolean;
  workerInfo?: WorkerInfo;
}

/**
 * Verified incoming pairing offer waiting for explicit 1-click user approval
 * before the app sends `invite.accept` (iroh) or `pair.claim` (local WS).
 */
export interface PairInvitePendingOffer {
  /** Unique identifier for this pending offer within the session. */
  id: string;
  workerNodeId: string;
  workerName: string;
  /** Short human-readable fingerprint derived from `workerNodeId`. */
  fingerprint: string;
  transport: TransportKind;
  ephemeral?: boolean;
  /** Concise GPU/hardware line parsed from `offer.worker_info`, when provided. */
  gpuSummary: string | null;
  /** Approve and complete pairing with this worker. */
  approve: () => Promise<void>;
  /** Decline this worker and keep listening for others. */
  decline: () => Promise<void>;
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
  /** Stop background `ws://127.0.0.1:<port>` polling without cancelling the iroh listener. */
  disarmLocalPolling: () => void;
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
  | { kind: "offer"; offer_id: number; remote_node_id: string; payload: string }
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
  worker_name?: string | null;
  ephemeral?: boolean;
  iroh?: unknown;
  addrs?: unknown;
  worker_info?: unknown;
}

export interface InviteIpc {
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

/**
 * Canonical protocol v2 `invite.offer` message (must match Python `pair_invite.py`
 * and Wave 1 wire contract byte-for-byte).
 */
export function canonicalInviteOfferMessage(params: {
  secret: string;
  appIrohId: string;
  workerNodeId: string;
  workerNonce: string;
  workerName: string | null;
  ephemeral: boolean;
  irohNodeId: string | null;
  irohRelayUrl: string | null;
  irohDirectAddrs: string[];
  addrs: string[];
}): string {
  return (
    INVITE_OFFER_DOMAIN_PREFIX +
    JSON.stringify([
      params.secret,
      params.appIrohId,
      params.workerNodeId,
      params.workerNonce,
      params.workerName,
      Boolean(params.ephemeral),
      params.irohNodeId,
      params.irohRelayUrl,
      [...params.irohDirectAddrs].sort(),
      [...params.addrs].sort(),
    ])
  );
}

/**
 * Canonical protocol v2 `invite.accept` payload signed under
 * `sleap-connect:v2:invite-accept`.
 */
export function canonicalInviteAcceptPayload(params: {
  secret: string;
  workerNonce: string;
  workerNodeId: string;
  clientNodeId: string;
}): string {
  return JSON.stringify([
    params.secret,
    params.workerNonce,
    params.workerNodeId,
    params.clientNodeId,
  ]);
}

function summarizeOfferWorkerInfo(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const gpuModel = typeof r.gpu_model === "string" && r.gpu_model.trim() ? r.gpu_model.trim() : null;
  const gpuCount = typeof r.gpu_count === "number" && r.gpu_count > 0 ? r.gpu_count : null;
  const gpuMemMb = typeof r.gpu_memory_mb === "number" && r.gpu_memory_mb > 0 ? r.gpu_memory_mb : null;
  const sleapNn =
    typeof r.sleap_nn_version === "string" && r.sleap_nn_version.trim()
      ? r.sleap_nn_version.trim()
      : null;

  const parts: string[] = [];
  if (gpuModel) {
    let gpu = gpuModel;
    if (gpuMemMb) {
      const gb = gpuMemMb / 1024;
      const gbText = Number.isInteger(gb) ? gb.toFixed(0) : gb.toFixed(1);
      gpu += ` · ${gbText} GB`;
    }
    if (gpuCount && gpuCount > 1) gpu += ` ×${gpuCount}`;
    parts.push(gpu);
  }
  if (sleapNn) parts.push(`sleap-nn ${sleapNn}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export interface StartPairInviteOptions {
  /** Called once a worker completes pairing (after approval, if `onOffer` is set). */
  onPaired: (worker: PairInviteAcceptedWorker) => void;
  /**
   * Called when a verified worker offers to pair. When supplied, the session
   * waits for the caller to invoke `offer.approve()` or `offer.decline()`
   * instead of auto-accepting silently.
   */
  onOffer?: (offer: PairInvitePendingOffer) => void;
  /** Called when a previously surfaced pending offer disconnects/times out. */
  onOfferClosed?: (offerId: string) => void;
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
  let pendingLocalApproval = false;
  const declinedLocalNodeIds = new Set<string>();

  // Pending iroh offers waiting for user approval (offer_id -> pendingOfferId string).
  const pendingApprovalIds = new Map<number, string>();
  // Accepted iroh offers waiting for the worker's final `invite.ok` ack.
  const awaitingAck = new Map<number, PairInviteAcceptedWorker>();

  const stopPollTimer = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const stopTimers = () => {
    stopPollTimer();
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
    pendingLocalApproval = false;
    pendingApprovalIds.clear();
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

  const handleIrohOffer = async (offerId: number, remoteNodeId: string, payload: string) => {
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
      await reply({ v: 2, type: "invite.reject", reason: "invite is no longer active" });
      return;
    }

    let offer: OfferPayload;
    try {
      offer = JSON.parse(payload) as OfferPayload;
    } catch {
      await reply({ v: 2, type: "invite.reject", reason: "malformed offer" });
      return;
    }

    if (offer.v !== 2) {
      const msg =
        "Worker is using an incompatible pairing protocol (expected v2). Update sleap-connect on the worker.";
      opts.onError?.(msg);
      await reply({ v: 2, type: "invite.reject", reason: msg });
      return;
    }

    if (
      offer.type !== "invite.offer" ||
      typeof offer.secret !== "string" ||
      offer.secret !== secret ||
      typeof offer.worker_node_id !== "string" ||
      !isValidNonce(offer.worker_nonce) ||
      typeof offer.worker_sig !== "string"
    ) {
      await reply({ v: 2, type: "invite.reject", reason: "invalid invite secret or offer" });
      return;
    }

    // Bind authenticated QUIC peer identity to the offer's claimed worker_node_id.
    if (typeof remoteNodeId !== "string" || remoteNodeId !== offer.worker_node_id) {
      opts.onError?.("Rejected pairing offer: QUIC peer identity did not match worker_node_id");
      await reply({ v: 2, type: "invite.reject", reason: "worker identity mismatch" });
      return;
    }

    const irohObj =
      offer.iroh && typeof offer.iroh === "object" && !Array.isArray(offer.iroh)
        ? (offer.iroh as Record<string, unknown>)
        : null;
    const irohNodeId =
      irohObj && typeof irohObj.node_id === "string" ? irohObj.node_id : null;
    const irohRelayUrl =
      irohObj && typeof irohObj.relay_url === "string" ? irohObj.relay_url : null;
    const irohDirectAddrs =
      irohObj && Array.isArray(irohObj.direct_addrs)
        ? irohObj.direct_addrs.filter((a): a is string => typeof a === "string")
        : [];
    const rawAddrs = Array.isArray(offer.addrs)
      ? offer.addrs.filter((a): a is string => typeof a === "string")
      : [];
    const workerNameForSig = typeof offer.worker_name === "string" ? offer.worker_name : null;

    const canonicalOffer = canonicalInviteOfferMessage({
      secret,
      appIrohId,
      workerNodeId: offer.worker_node_id,
      workerNonce: offer.worker_nonce,
      workerName: workerNameForSig,
      ephemeral: Boolean(offer.ephemeral),
      irohNodeId,
      irohRelayUrl,
      irohDirectAddrs,
      addrs: rawAddrs,
    });

    const sigOk = await verifyEd25519(offer.worker_node_id, canonicalOffer, offer.worker_sig);
    if (!sigOk) {
      await reply({ v: 2, type: "invite.reject", reason: "invalid worker signature" });
      return;
    }

    if (cancelled || claimed) {
      await reply({ v: 2, type: "invite.reject", reason: "invite already claimed" });
      return;
    }

    const irohInfo = parseTicketIroh(offer.iroh) ?? { nodeId: offer.worker_node_id };
    const addrs = rawAddrs.filter((a) => a.length > 0);
    const label =
      typeof offer.worker_name === "string" && offer.worker_name.trim()
        ? offer.worker_name.trim()
        : `Worker ${offer.worker_node_id.slice(0, 8)}`;
    const workerNodeId = offer.worker_node_id;
    const workerNonce = offer.worker_nonce;
    const workerPayload: PairInviteAcceptedWorker = {
      nodeId: workerNodeId,
      label,
      addrs,
      iroh: irohInfo,
      transport: "iroh",
      ephemeral: offer.ephemeral === true ? true : undefined,
    };

    const doAccept = async () => {
      if (cancelled || claimed) {
        await reply({ v: 2, type: "invite.reject", reason: "invite already claimed" });
        return;
      }
      claimed = true;
      pendingApprovalIds.delete(offerId);
      stopTimers();

      const { getClientIdentity } = await import("./identity");
      const identity = await getClientIdentity();
      const acceptPayload = canonicalInviteAcceptPayload({
        secret,
        workerNonce,
        workerNodeId,
        clientNodeId: identity.nodeId,
      });
      const clientSig = await identity.signDomain(SIGN_DOMAIN_INVITE_ACCEPT, acceptPayload);
      const agent = await buildAgent();

      awaitingAck.set(offerId, workerPayload);

      await reply({
        v: 2,
        type: "invite.accept",
        client_node_id: identity.nodeId,
        client_sig: clientSig,
        agent,
      });
    };

    const doDecline = async () => {
      pendingApprovalIds.delete(offerId);
      await reply({ v: 2, type: "invite.reject", reason: "declined by user" });
    };

    if (opts.onOffer) {
      const pendingId = `iroh-${offerId}`;
      pendingApprovalIds.set(offerId, pendingId);
      opts.onOffer({
        id: pendingId,
        workerNodeId,
        workerName: label,
        fingerprint: formatKeyFingerprint(workerNodeId),
        transport: "iroh",
        ephemeral: offer.ephemeral === true ? true : undefined,
        gpuSummary: summarizeOfferWorkerInfo(offer.worker_info),
        approve: doAccept,
        decline: doDecline,
      });
    } else {
      await doAccept();
    }
  };

  if (useIroh) {
    try {
      ipc = await (opts.getIpc ?? defaultInviteIpc)();
      const channel = ipc.createChannel<IrohPairInviteEvent>();
      channel.onmessage = (event) => {
        if (event.kind === "offer") {
          void handleIrohOffer(event.offer_id, event.remote_node_id, event.payload);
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
          const pendingId = pendingApprovalIds.get(event.offer_id);
          if (pendingId) {
            pendingApprovalIds.delete(event.offer_id);
            opts.onOfferClosed?.(pendingId);
          }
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
    if (cancelled || claimed || pollInFlight || pendingLocalApproval) return;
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
      let keepClientOpenForApproval = false;
      try {
        await Promise.race([
          client.connect(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("timeout")), LOCAL_PROBE_TIMEOUT_MS);
          }),
        ]);
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (cancelled || claimed) return;
        const nodeId = client.peerNodeId;
        if (!nodeId || declinedLocalNodeIds.has(nodeId)) return;

        const completeLocalClaim = async () => {
          try {
            if (cancelled || claimed) return;
            await client.pairClaim(secret);
            if (cancelled || claimed) return;
            claimed = true;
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
          } catch (err) {
            opts.onError?.(
              err instanceof Error ? err.message : "Failed to complete local pairing",
            );
            throw err;
          } finally {
            pendingLocalApproval = false;
            if (activeProbeClient === client) activeProbeClient = null;
            client.close();
          }
        };

        if (opts.onOffer) {
          keepClientOpenForApproval = true;
          pendingLocalApproval = true;
          const pendingId = `ws-${nodeId}`;
          client.onClose(() => {
            if (pendingLocalApproval) {
              pendingLocalApproval = false;
              if (activeProbeClient === client) activeProbeClient = null;
              opts.onOfferClosed?.(pendingId);
            }
          });
          opts.onOffer({
            id: pendingId,
            workerNodeId: nodeId,
            workerName: `Worker ${nodeId.slice(0, 8)}`,
            fingerprint: formatKeyFingerprint(nodeId),
            transport: "ws",
            gpuSummary: null,
            approve: completeLocalClaim,
            decline: async () => {
              declinedLocalNodeIds.add(nodeId);
              pendingLocalApproval = false;
              if (activeProbeClient === client) activeProbeClient = null;
              client.close();
            },
          });
        } else {
          await completeLocalClaim();
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (!keepClientOpenForApproval) {
          if (activeProbeClient === client) activeProbeClient = null;
          client.close();
        }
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

  const disarmLocalPolling = () => {
    stopPollTimer();
    if (!pendingLocalApproval) {
      activeProbeClient?.close();
      activeProbeClient = null;
    }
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
    disarmLocalPolling,
    cancel,
  };
}
