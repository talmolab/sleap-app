/**
 * App-generated reverse-bootstrap pairing sessions (SLEAP-made `sleap-` codes, protocol v2).
 *
 * - **Desktop (Tauri):** binds an ephemeral iroh listener (`iroh_pair_invite_start`
 *   on `sleap-connect/pair-invite-v1`), and polls `ws://127.0.0.1:9631` ONLY when
 *   explicitly armed in local/SSH mode.
 * - **Browser (Web):** generates a local-WS-only `sleap-...` code and polls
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
import { AUTH_PAIRING_EXPIRED, WorkerProtocolError } from "./errors";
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
/**
 * Local ports polled besides the default (`wsPort`): a second worker on this
 * computer can't take 9631, and `serve` then asks for `--port` (its blob port
 * is the next one up), so look a few ports past it.
 */
export const LOCAL_POLL_EXTRA_PORTS = 9;
/** Poll the extra ports on every Nth tick (the default port every tick). */
const LOCAL_POLL_EXTRA_EVERY = 3;
const LOCAL_PROBE_TIMEOUT_MS = 1500;

/**
 * How long an approved iroh offer may wait for the worker's `invite.ok` before
 * the session gives up on it and becomes claimable again.
 *
 * The Rust listener (`src-tauri/src/iroh_client.rs`) waits `INVITE_ACK_TIMEOUT`
 * (10 s) after writing `invite.accept` and then emits `ack` or `closed` for the
 * offer — but when the write itself fails it emits an `error` event that
 * carries no `offer_id`, and nothing else. Errors from the listener's other
 * connections (up to 4 run at once) look the same, so an `error` cannot be
 * pinned on the approval in flight; this deadline is what ends that case. It
 * is the Rust ack wait plus 5 s for the reply IPC and the write.
 */
export const INVITE_ACK_WAIT_MS = 15_000;

/** Shown whenever an approval does not complete because the worker went away. */
const RERUN_HINT = "Run the command on the worker again — this pairing code still works.";

const INVITE_OFFER_DOMAIN_PREFIX = "sleap-connect:v2:invite-offer:";

/** A local worker was approved but doesn't hold SLEAP's code (it was never given it). */
export const MSG_WORKER_LACKS_CODE =
  "That worker doesn't have SLEAP's code, so it can't pair this way. Copy the code again and paste it at the worker's prompt; SLEAP will then ask you to approve it.";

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
  /** One-line `sleap-...` code (SLEAP-made) to pass to `sleap-connect serve --pair`. */
  inviteCode: string;
  /**
   * The same invite without the localhost port, for "Remote machine" mode,
   * where SLEAP never polls `127.0.0.1`. A `--local-only` worker then says it
   * can't use the code instead of waiting for a poll that never comes. `null`
   * without an iroh listener (the code would carry no route at all).
   */
  remoteInviteCode: string | null;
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
  /**
   * Whether SLEAP is already paired with this worker node. Local polling
   * never offers such a worker for approval: it can't hold this invite, so
   * approving could only fail, and every poll would ask again.
   */
  isKnownWorker?: (nodeId: string) => boolean;
  /** Lifetime in seconds (default: 3600 = 60 min). */
  ttlSecs?: number;
  /** Localhost WS port to embed/poll (default: 9631). */
  wsPort?: number;
  /** Every localhost WS port to poll (default: `wsPort` and the {@link LOCAL_POLL_EXTRA_PORTS} after it). */
  localPorts?: number[];
  /** Device name reported to the worker in `agent.device_name`. */
  getDeviceName?: () => Promise<string>;
  /** Test injection hooks. */
  irohAvailable?: boolean;
  getIpc?: () => Promise<InviteIpc>;
  createSocket?: (url: string) => WebSocketLike;
  pollIntervalMs?: number;
  /** Overrides {@link INVITE_ACK_WAIT_MS}. */
  ackWaitMs?: number;
  /** Clock in ms (default `Date.now`), for the invite's expiry checks. */
  now?: () => number;
}

/** An approved iroh offer whose `invite.accept` went out and awaits the worker's ack. */
interface AwaitingAck {
  worker: PairInviteAcceptedWorker;
  /** Approval card id shown for this offer, if any (null when auto-accepted). */
  pendingId: string | null;
  timer: ReturnType<typeof setTimeout>;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : String(err);
}

/**
 * Start a new invite session (SLEAP-made code). Generates the invite code immediately;
 * on Desktop binds an ephemeral iroh listener first so the code carries
 * `app_iroh_id` + `relay_url`.
 */
export async function startPairInviteSession(
  opts: StartPairInviteOptions,
): Promise<PairInviteSession> {
  const ttlSecs = opts.ttlSecs ?? DEFAULT_INVITE_TTL_SECS;
  const wsPort = opts.wsPort ?? DEFAULT_LOCAL_WS_PORT;
  const localPorts = opts.localPorts ?? [
    wsPort,
    ...Array.from({ length: LOCAL_POLL_EXTRA_PORTS }, (_, i) => wsPort + 1 + i).filter((p) => p <= 65535),
  ];
  let pollTick = 0;
  const secret = randomSecretB64Url();
  const now = opts.now ?? Date.now;
  const expiresAt = Math.floor(now() / 1000) + ttlSecs;
  const isExpired = () => now() / 1000 > expiresAt;
  const useIroh = opts.irohAvailable ?? irohTransportAvailable();
  const ackWaitMs = opts.ackWaitMs ?? INVITE_ACK_WAIT_MS;

  let cancelled = false;
  /**
   * True while one pairing attempt (an iroh `invite.accept` awaiting its ack,
   * or a local `pair.claim`) is in flight. The invite is single-use, so no
   * second attempt may start meanwhile; a failed attempt clears it again.
   */
  let claimed = false;
  /** Resolves when the in-flight attempt ends, whether it paired or failed. */
  let claimSettled: Promise<void> | null = null;
  let settleClaim: (() => void) | null = null;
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
  // Local workers whose claim said they don't hold this invite: approving
  // them again could only fail, and each poll would ask again (a card loop).
  // Cleared by `armLocalPolling()`, which a copy of SLEAP's code calls, so a
  // worker that has since been given the code is asked once more.
  const noInviteLocalNodeIds = new Set<string>();

  // Pending iroh offers waiting for user approval (offer_id -> pendingOfferId string).
  const pendingApprovalIds = new Map<number, string>();
  // Accepted iroh offers waiting for the worker's final `invite.ok` ack. An
  // offer leaves this map the moment the session gives up on it, so a late
  // `invite.ok` for it is ignored rather than pairing a worker the UI dropped.
  const awaitingAck = new Map<number, AwaitingAck>();
  // Offers the Rust listener has already closed (worker hung up, or its reply
  // wait ran out) — never surfaced after the fact, e.g. once held back.
  const closedOffers = new Set<number>();
  // Verified offers waiting in `waitUntilClaimable` for another claim to settle.
  const heldOffers = new Set<number>();

  const beginClaim = () => {
    claimed = true;
    claimSettled = new Promise<void>((resolve) => {
      settleClaim = resolve;
    });
  };

  const wakeClaimWaiters = () => {
    const resolve = settleClaim;
    settleClaim = null;
    claimSettled = null;
    resolve?.();
  };

  /**
   * Wait out any pairing attempt in flight. Returns true when the invite is
   * claimable at that moment; it does not claim it (see `acquireClaim`).
   */
  const waitUntilClaimable = async (): Promise<boolean> => {
    while (!cancelled && claimed && claimSettled) await claimSettled;
    return !cancelled && !claimed && !isExpired();
  };

  /**
   * Wait out any pairing attempt in flight, then claim the invite. The check
   * and `beginClaim()` run with no `await` between them, so of several
   * callers woken together exactly one wins and the rest wait again.
   */
  const acquireClaim = async (): Promise<boolean> => {
    while (!cancelled && claimed && claimSettled) await claimSettled;
    if (cancelled || claimed || isExpired()) return false;
    beginClaim();
    return true;
  };

  /**
   * End a pairing attempt that did not pair: the invite becomes claimable
   * again (or expires, if its TTL ran out meanwhile) and anything held back
   * by `waitUntilClaimable` gets its turn.
   */
  const releaseClaim = (message: string | null) => {
    if (!claimed) return;
    claimed = false;
    wakeClaimWaiters();
    if (cancelled) return;
    if (isExpired()) {
      // The expiry timer skipped while this attempt was in flight. The UI's
      // "expired" state replaces the message, which would say to re-run a
      // code that no longer works.
      void cancel();
      opts.onExpired?.();
      return;
    }
    if (message) opts.onError?.(message);
  };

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

  /**
   * Tear the session down. Offers still on screen or held back behind a claim
   * are told why first, so their workers print a reason instead of a dropped
   * connection.
   */
  const cancel = async (rejectReason = "invite is no longer active") => {
    if (cancelled) return;
    cancelled = true;
    const unanswered = [...new Set([...heldOffers, ...pendingApprovalIds.keys()])];
    stopTimers();
    activeProbeClient?.close();
    activeProbeClient = null;
    pendingLocalApproval = false;
    pendingApprovalIds.clear();
    heldOffers.clear();
    for (const pending of awaitingAck.values()) clearTimeout(pending.timer);
    awaitingAck.clear();
    wakeClaimWaiters();
    if (sessionId !== null && ipc) {
      const sid = sessionId;
      const sessionIpc = ipc;
      sessionId = null;
      const rejectJson = JSON.stringify({ v: 2, type: "invite.reject", reason: rejectReason });
      await Promise.all(
        unanswered.map((offerId) =>
          sessionIpc
            .invoke(sleapCmd("iroh_pair_invite_reply"), { sessionId: sid, offerId, replyJson: rejectJson })
            // The worker may already be gone; the listener closes below anyway.
            .catch(() => undefined),
        ),
      );
      try {
        await sessionIpc.invoke(sleapCmd("iroh_pair_invite_cancel"), { sessionId: sid });
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  /**
   * Give up on an approved iroh offer that will not be acknowledged: drop it
   * from `awaitingAck` (so a late `invite.ok` cannot pair it), clear its card,
   * and make the invite claimable again. No-op once the offer has resolved.
   */
  const failAccept = (offerId: number, message: string) => {
    const pending = awaitingAck.get(offerId);
    if (!pending) return;
    awaitingAck.delete(offerId);
    clearTimeout(pending.timer);
    if (pending.pendingId && !cancelled) opts.onOfferClosed?.(pending.pendingId);
    releaseClaim(message);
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
    /** Send a reply frame for this offer; throws when it cannot be delivered. */
    const sendReply = async (body: Record<string, unknown>) => {
      if (!ipc || sessionId === null) throw new Error("Pairing listener is no longer running");
      await ipc.invoke(sleapCmd("iroh_pair_invite_reply"), {
        sessionId,
        offerId,
        replyJson: JSON.stringify(body),
      });
    };
    const reply = async (body: Record<string, unknown>) => {
      try {
        await sendReply(body);
      } catch {
        // Only used for rejections: if the worker is already gone (or Rust
        // already timed this offer out), there is no one left to tell.
      }
    };
    const rejectUnclaimable = () =>
      reply({
        v: 2,
        type: "invite.reject",
        reason: cancelled || isExpired()
          ? "invite is no longer active"
          : "invite already claimed",
      });

    // A claim in flight is not checked here: the offer is verified and then
    // held until that claim settles (see `waitUntilClaimable` below).
    if (cancelled || isExpired()) {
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

    // If another worker's approval is awaiting its ack, hold this offer (Rust
    // keeps it open for INVITE_REPLY_TIMEOUT) instead of rejecting it: when
    // that approval fails — typically because the worker gave up and the
    // user is re-running the command — this is the offer they want to see.
    heldOffers.add(offerId);
    const claimable = await waitUntilClaimable();
    heldOffers.delete(offerId);
    if (!claimable) {
      await rejectUnclaimable();
      return;
    }
    if (closedOffers.has(offerId)) return;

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
      // Single use: wait for any other approval in flight. If it pairs, the
      // session is cancelled and this offer is rejected; if it fails, this
      // one goes ahead.
      if (!(await acquireClaim())) {
        pendingApprovalIds.delete(offerId);
        await rejectUnclaimable();
        return;
      }
      const pendingId = pendingApprovalIds.get(offerId) ?? null;
      pendingApprovalIds.delete(offerId);

      let acceptBody: Record<string, unknown>;
      try {
        const { getClientIdentity } = await import("./identity");
        const identity = await getClientIdentity();
        const acceptPayload = canonicalInviteAcceptPayload({
          secret,
          workerNonce,
          workerNodeId,
          clientNodeId: identity.nodeId,
        });
        const clientSig = await identity.signDomain(SIGN_DOMAIN_INVITE_ACCEPT, acceptPayload);
        acceptBody = {
          v: 2,
          type: "invite.accept",
          client_node_id: identity.nodeId,
          client_sig: clientSig,
          agent: await buildAgent(),
        };
      } catch (err) {
        if (pendingId && !cancelled) opts.onOfferClosed?.(pendingId);
        releaseClaim(`Could not sign the pairing approval: ${errorText(err)}`);
        return;
      }
      if (cancelled) return;

      // Registered before the reply goes out: the ack can reach the channel
      // before the reply's invoke() resolves.
      awaitingAck.set(offerId, {
        worker: workerPayload,
        pendingId,
        timer: setTimeout(
          () => failAccept(offerId, `The worker did not confirm pairing. ${RERUN_HINT}`),
          ackWaitMs,
        ),
      });

      try {
        await sendReply(acceptBody);
      } catch (err) {
        failAccept(
          offerId,
          `The worker stopped waiting before your approval reached it (${errorText(err)}). ${RERUN_HINT}`,
        );
      }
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
          const pending = awaitingAck.get(event.offer_id);
          // Not awaited (any more): the session already gave up on this offer
          // and told the user, so a late `invite.ok` must not pair it.
          if (!pending) return;
          let ack: { type?: string; reason?: string };
          try {
            ack = JSON.parse(event.payload) as { type?: string; reason?: string };
          } catch {
            failAccept(event.offer_id, `The worker sent an unreadable pairing confirmation. ${RERUN_HINT}`);
            return;
          }
          if (ack.type === "invite.ok") {
            awaitingAck.delete(event.offer_id);
            clearTimeout(pending.timer);
            void cancel("invite already claimed");
            opts.onPaired(pending.worker);
          } else {
            failAccept(
              event.offer_id,
              `The worker refused pairing: ${ack.reason ?? "no reason given"}.`,
            );
          }
        } else if (event.kind === "closed") {
          closedOffers.add(event.offer_id);
          const pendingId = pendingApprovalIds.get(event.offer_id);
          if (pendingId) {
            // The worker hung up (or Rust's INVITE_REPLY_TIMEOUT ran out)
            // while its approval card was still showing.
            pendingApprovalIds.delete(event.offer_id);
            opts.onOfferClosed?.(pendingId);
            if (!cancelled) opts.onError?.(`The worker stopped waiting for approval. ${RERUN_HINT}`);
          }
          failAccept(
            event.offer_id,
            `The worker disconnected before confirming pairing. ${RERUN_HINT}`,
          );
        } else if (event.kind === "error") {
          // Carries no offer_id, and may come from any of the listener's
          // concurrent connections, so it is never taken as the fate of the
          // approval in flight; that one ends via ack, closed, or the ack
          // deadline (INVITE_ACK_WAIT_MS).
          if (!cancelled) opts.onError?.(event.message);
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
  const remoteInviteCode = appIrohId
    ? await encodePairInvite({
        secret,
        expires_at: expiresAt,
        app_iroh_id: appIrohId,
        relay_url: relayUrl,
      })
    : null;

  const pollLocalOnce = async () => {
    if (cancelled || claimed || pollInFlight || pendingLocalApproval) return;
    if (isExpired()) {
      await cancel();
      opts.onExpired?.();
      return;
    }
    pollInFlight = true;
    try {
      // The default port every tick; the others (a worker started with
      // --port) every few, one after another (a closed port answers at once).
      const ports = pollTick++ % LOCAL_POLL_EXTRA_EVERY === 0 ? localPorts : [wsPort];
      for (const port of ports) {
        if (cancelled || claimed || pendingLocalApproval) break;
        await probeLocalPort(port);
      }
    } finally {
      pollInFlight = false;
    }
  };

  const probeLocalPort = async (port: number) => {
    const url = `ws://127.0.0.1:${port}`;
    try {
      const [{ WorkerClient, FEATURE_PAIR_CHECK }, { getClientIdentity }] = await Promise.all([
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
        if (!nodeId || declinedLocalNodeIds.has(nodeId) || noInviteLocalNodeIds.has(nodeId)) return;
        if (opts.isKnownWorker?.(nodeId)) return;
        // A worker that can say whether it holds SLEAP's code is offered only
        // once it does: until the code is pasted at its prompt, approving could
        // only fail. Older workers can't say, so they're offered as before.
        if (client.peerFeatures.includes(FEATURE_PAIR_CHECK)) {
          if (!(await client.pairCheck(secret))) return;
          if (cancelled || claimed) return;
        }

        const completeLocalClaim = async () => {
          try {
            // Single use across transports: wait out an iroh approval in
            // flight rather than claiming alongside it.
            // Claim BEFORE pair.claim: the worker consumes the secret as soon
            // as pair.claim succeeds, so nothing else may claim meanwhile.
            if (!(await acquireClaim())) return;
            try {
              await client.pairClaim(secret);
            } catch (err) {
              releaseClaim(null); // reported by the outer catch
              if (err instanceof WorkerProtocolError && err.code === AUTH_PAIRING_EXPIRED) {
                noInviteLocalNodeIds.add(nodeId);
                throw new Error(MSG_WORKER_LACKS_CODE);
              }
              throw err;
            }
            if (cancelled) return;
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
            await cancel("invite already claimed");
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
    }
  };

  const armLocalPolling = () => {
    noInviteLocalNodeIds.clear();
    // Not gated on `claimed`: an in-flight claim may yet fail, and each poll
    // tick already skips while one is pending.
    if (cancelled || pollTimer !== null) return;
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
    remoteInviteCode,
    expiresAt,
    hasIroh: appIrohId !== null,
    hasLocalWs: true,
    armLocalPolling,
    disarmLocalPolling,
    cancel: () => cancel(),
  };
}
