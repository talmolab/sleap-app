/**
 * Typed client for the sleap-connect protocol v1
 * (docs/plans/2026-09-26-sleap-connect-protocol-v1-spec.md).
 *
 * Owns one WebSocket connection to a worker: exchanges `hello`, pairs or
 * re-authenticates (§3), correlates `req`/`res` frames by a per-connection
 * monotonic ID, and fans out `event` frames (§5) to per-job subscribers.
 * Mirrors the worker's own implementation
 * (`sleap_rtc/protocol_v1/{envelope,server,job_methods,auth}.py` in
 * `talmolab/sleap-connect`) closely enough that reading one explains the
 * other.
 *
 * This replaces `sleapConnect.ts`'s `::`-delimited strings and
 * `transport.ts`'s `RelayTransport` re-parser for talking to a protocol v1
 * worker — it is not a `Transport` implementation, it dials the worker
 * directly and exposes a typed method surface instead of raw string
 * send/onMessage.
 */

import {
  buildHello,
  buildReq,
  parseEnvelope,
  PROTO_MAX,
  PROTO_MIN,
  type AgentInfo,
  type Envelope,
  type EventFrame,
  type HelloFrame,
  type ResFrame,
} from "./envelope";
import {
  BLOB_HASH_MISMATCH,
  BLOB_INCOMPLETE,
  BLOB_UNKNOWN,
  CLIENT_CLOSED,
  CLIENT_PROTO_MISMATCH,
  CLIENT_TIMEOUT,
  CLIENT_WORKER_UNVERIFIED,
  FS_FORBIDDEN,
  FS_IO_ERROR,
  FS_NOT_FOUND,
  INTERNAL,
  WorkerProtocolError,
} from "./errors";
import {
  isValidNonce,
  SIGN_DOMAIN_CLIENT_AUTH,
  SIGN_DOMAIN_PAIR_CLAIM,
  type ClientIdentity,
} from "./identity";
import type { IrohPathUpdate } from "./tauriIrohSocket";
import {
  describeWorkerClose,
  readPeerClose,
  socketErrorText,
  workerTooNewMessage,
  workerTooOldMessage,
} from "./closeReason";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WORKER_HELLO_DOMAIN_PREFIX = "sleap-connect:v2:worker-hello:";
const PAIR_CHECK_DOMAIN_PREFIX = "sleap-connect:v2:pair-check:";

/** `hello.features` entry: the worker answers `pair.check` (sleap-connect `pair_check`). */
export const FEATURE_PAIR_CHECK = "pair_check";

/**
 * The `pair.check` digest: lowercase-hex SHA-256 of
 * `"sleap-connect:v2:pair-check:" + workerNonce + ":" + secret`
 * (sleap-connect `pair_check_digest`).
 */
export async function pairCheckDigest(workerNonce: string, secret: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${PAIR_CHECK_DOMAIN_PREFIX}${workerNonce}:${secret}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/**
 * The subset of the `WebSocket` interface this client needs. Lets tests
 * inject an in-memory fake instead of opening a real socket; defaults to
 * the global `WebSocket` in the app.
 */
export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  /** Optional live QUIC path change callback (set by `tauriIrohSocket.ts`). */
  onpathchange?: ((info: IrohPathUpdate) => void) | null;
  /** Most recent QUIC path snapshot (desktop iroh only). */
  readonly lastPathInfo?: IrohPathUpdate | null;
  /** The desktop iroh socket's Rust-side connection id (`tauriIrohSocket.ts`), once open; absent on a real `WebSocket`. */
  readonly irohConnectionId?: number | null;
}

const WS_OPEN = 1;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;

export type ConnectionState = "connecting" | "unauthenticated" | "authenticated" | "closed";

/** Worker lifecycle & network-exposure metadata (`worker.info.lifecycle`, protocol v2). */
export interface WorkerLifecycleInfo {
  mode: "foreground" | "background" | "ephemeral" | "managed";
  startedAt: number | null;
  shutdownPolicy: "manual" | "until_jobs_done" | "idle_timeout" | "persistent";
  idleTimeoutSecs: number | null;
  idleShutdownAt: number | null;
  maxLifetimeAt: number | null;
  networkScope: "local" | "lan" | "remote";
  relayHost: string | null;
  activeClientsCount: number;
  remoteStopAllowed: boolean;
}

/** A worker's snapshot of its own hardware/software (`worker.info`). */
export interface WorkerInfo {
  gpuModel: string;
  gpuMemoryMb: number;
  gpuCount: number;
  cudaVersion: string;
  /** The first GPU's CUDA compute capability, e.g. "8.6" (sleap-connect >= feat/connect-nn04-g); absent when unknown. */
  gpuComputeCapability?: string;
  /** Whether sleap-nn's environment on the worker has a Hugging Face token (gated models); absent when unknown. */
  hfLoggedIn?: boolean;
  sleapNnVersion: string;
  sleapIoVersion?: string;
  sleapNnExtras?: {
    backbones?: boolean;
    export?: boolean;
    tensorrt?: boolean;
  };
  workerName?: string;
  ephemeral?: boolean;
  busy: boolean;
  /** What the worker supports beyond the base protocol (e.g. "output_dir", "track_options_v2"); [] on older workers. */
  features: string[];
  /** Additive v2 lifecycle & exposure snapshot (absent on older workers). */
  lifecycle?: WorkerLifecycleInfo;
}

export interface JobProject {
  name: string;
  id: string;
}

/**
 * Links a job to its siblings in one top-down-style submission that's split
 * into several worker jobs (sleap-connect `feat/connect-run-id`) — opaque to
 * the worker, round-tripped as-is. `index`/`count` are 0-based/total, e.g.
 * `{index: 0, count: 2}` then `{index: 1, count: 2}` for a centroid +
 * centered-instance run; the Connect window (PR4b) shows "run i/n" when
 * `count > 1`.
 */
export interface JobRun {
  id: string;
  index: number;
  count: number;
  /**
   * Absent (or omitted) = a training job. Set to `"inference"` on a job
   * chained onto this run after training — either the worker's own
   * `post_inference` chaining (sleap-connect PR5w), or `trainingStore`'s own
   * post-training flow (via `connectStore.submitJob`'s `options.run`
   * override) — both share the SAME `run.id` as the training jobs they
   * followed, so the Connect window's Jobs tab (`WorkerJobs.groupJobs`) can
   * group them under one run instead of showing them as unrelated cards.
   */
  stage?: "train" | "inference";
}

export interface JobSummary {
  jobId: string;
  state: string;
  createdAt: string;
  // Added by sleap-connect #98; omitted (not defaulted) by an older worker
  // except where noted, since there's no safe default for "unknown".
  updatedAt?: string;
  /** When the job's process started (wire: `started_at`); absent while queued, or from a worker that doesn't report it. */
  startedAt?: string;
  error?: string | null;
  queuePosition: number | null;
  kind?: "train" | "track";
  modelTypes: string[];
  labelsPath?: string;
  project?: JobProject | null;
  /** Absent on a job submitted before `run` existed, or by an older worker. */
  run?: JobRun | null;
  /** True when this train job's spec carries `post_inference` entries (sleap-connect PR5w) — the Connect window's "→ inference" tag. Absent on a track job, or a worker predating PR5w. */
  postInference?: boolean;
  /** The basename of a finished train job's model folder — a sleap-nn run name like `"260922_015758.centroid.n=1"` (wire: `model_name`). `null`/absent on an unfinished job, a track job, or a worker predating this field. */
  modelName?: string | null;
}

export interface JobStatus {
  jobId: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  result: Record<string, unknown> | null;
  error: string | null;
  queuePosition: number | null;
  kind?: "train" | "track";
  modelTypes: string[];
  labelsPath?: string;
  project?: JobProject | null;
  spec?: Record<string, unknown>;
}

export interface Mount {
  path: string;
  label?: string;
}

export interface FsEntry {
  name: string;
  type: "file" | "directory";
  size?: number;
  /** Last-modified time, Unix seconds (the worker's `st_mtime`). */
  modified?: number;
}

export interface FsListResult {
  entries: FsEntry[];
  totalCount: number;
  hasMore: boolean;
}

export interface FsStatResult {
  path: string;
  type: "file" | "directory";
  size: number;
  modified: number;
  /**
   * False for a path outside the worker's shared folders: the worker only
   * confirms it exists (no size/mtime). Jobs can still read media there.
   */
  shared: boolean;
}

/** One video frame from `media.frame`, decoded and re-encoded as a JPEG by the worker. */
export interface MediaFrameResult {
  /** The JPEG's bytes, already base64-decoded. */
  content: Uint8Array;
  mime: string;
  /** The frame's original size, before the worker scaled it down to fit `maxSide`. */
  width: number;
  height: number;
  /** The JPEG's own size. */
  scaledWidth: number;
  scaledHeight: number;
}

export interface FsReadResult {
  path: string;
  /** Raw bytes, already base64-decoded. */
  content: Uint8Array;
  offset: number;
  size: number;
  totalSize: number;
  /** True if this read reached the end of the file. */
  eof: boolean;
}

/**
 * Maps the worker's `file_manager.py` `error_code` strings to this client's `fs.*` codes.
 * `PATH_NOT_ALLOWED` is the protocol-v2 worker's (sleap-connect #126) code for a path
 * outside its shared folders — the same meaning as the older `ACCESS_DENIED`.
 */
function _fsErrorCode(workerCode: unknown): string {
  switch (workerCode) {
    case "PATH_NOT_FOUND":
      return FS_NOT_FOUND;
    case "ACCESS_DENIED":
    case "PATH_NOT_ALLOWED":
      return FS_FORBIDDEN;
    default:
      return FS_IO_ERROR;
  }
}

/**
 * `fs.stat`/`fs.read` report failure as an `{error, error_code}` pair
 * embedded in an otherwise-normal `res` (not an envelope-level `res.error`)
 * — see `file_manager.py`'s `stat_path`/`read_file`. Left unchecked, every
 * caller silently gets a bogus zero-valued "success" instead of a thrown
 * error.
 */
function _throwIfFsError(result: Record<string, unknown>, context: string): void {
  if (typeof result.error === "string") {
    throw new WorkerProtocolError(_fsErrorCode(result.error_code), `${context}: ${result.error}`);
  }
}

/**
 * Maps one raw `jobs.list` entry or `jobs.status` result to the fields they
 * share (sleap-connect #98). Shared by `jobsList`/`jobsStatus` so the two
 * methods can't drift. An older worker that predates #98 simply omits these
 * keys: `queuePosition`/`modelTypes` get a safe empty default since callers
 * already branch on them (`null`/`[]`), everything else is left `undefined`
 * rather than guessing a value that isn't knowable.
 */
/**
 * The worker stores job timestamps as Unix seconds (a SQLite REAL); the app
 * works in ISO strings. A string passes through unchanged.
 */
function _isoTimestamp(v: unknown): string | undefined {
  if (typeof v === "number") return new Date(v * 1000).toISOString();
  return typeof v === "string" ? v : undefined;
}

function _mapJobSummary(j: Record<string, unknown>): JobSummary {
  return {
    jobId: j.job_id as string,
    state: j.state as string,
    createdAt: _isoTimestamp(j.created_at) ?? "",
    updatedAt: _isoTimestamp(j.updated_at),
    startedAt: _isoTimestamp(j.started_at),
    error: j.error as string | null | undefined,
    queuePosition: (j.queue_position as number | null | undefined) ?? null,
    kind: j.kind as "train" | "track" | undefined,
    modelTypes: (j.model_types as string[] | undefined) ?? [],
    labelsPath: j.labels_path as string | undefined,
    project: j.project as JobProject | null | undefined,
    run: j.run as JobRun | null | undefined,
    postInference: j.post_inference as boolean | undefined,
    modelName: j.model_name as string | null | undefined,
  };
}

export interface WorkerEvent {
  topic: string;
  seq: number;
  jobId?: string;
  data: Record<string, unknown>;
}

/**
 * Reported to `onClose` listeners once per close: `intentional: true` for a
 * caller-initiated `close()`, `false` for anything else (a dropped socket, a
 * failed handshake, a protocol error) — `error` carries the cause in that
 * case.
 */
export interface CloseInfo {
  intentional: boolean;
  error?: WorkerProtocolError;
}

/** A device paired with a worker, from `clients.list`. */
export interface PairedDevice {
  nodeId: string;
  /** The name it reports; null if it paired before devices were named. */
  name: string | null;
  /** "tauri" (desktop app) or "web" (browser), if reported. */
  platform: string | null;
  appVersion: string | null;
  pairedAt: string | null;
  /** When it last connected or disconnected. */
  lastSeenAt: string | null;
  /** This device's own entry. */
  you: boolean;
}

export interface WorkerClientOptions {
  url: string;
  identity: ClientIdentity;
  agent?: AgentInfo;
  protoMin?: number;
  protoMax?: number;
  requestTimeoutMs?: number;
  /** Overridable for tests; defaults to `(url) => new WebSocket(url)`. */
  createSocket?: (url: string) => WebSocketLike;
  /** Overridable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

interface PendingRequest {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

export class WorkerClient {
  private readonly _url: string;
  private readonly _identity: ClientIdentity;
  private readonly _agent: AgentInfo;
  private readonly _protoMin: number;
  private readonly _protoMax: number;
  private readonly _requestTimeoutMs: number;
  private readonly _createSocket: (url: string) => WebSocketLike;
  private readonly _fetch: typeof fetch;

  private _socket: WebSocketLike | null = null;
  private _state: ConnectionState = "closed";
  private _nextRequestId = 1;
  private readonly _pending = new Map<number, PendingRequest>();
  private readonly _jobListeners = new Map<string, Set<(event: WorkerEvent) => void>>();
  private readonly _closeListeners = new Set<(info: CloseInfo) => void>();
  private readonly _pathListeners = new Set<(info: IrohPathUpdate) => void>();
  private _pathInfo: IrohPathUpdate | null = null;
  private _closeNotified = false;

  private _peerNodeId: string | null = null;
  // The nonce the WORKER sent us in its hello — what auth.prove / pair.claim sign.
  private _peerNonce: string | null = null;
  // The nonce WE sent in our own hello — symmetric auth verifies hello.proof against it.
  private _ownNonce: string | null = null;
  // The worker's validated blob-serving HTTP port (1..65535), if announced.
  private _peerBlobPort: number | null = null;
  // What the worker announced in `hello.features` (empty for older workers).
  private _peerFeatures: readonly string[] = [];

  private _connectWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;

  constructor(options: WorkerClientOptions) {
    this._url = options.url;
    this._identity = options.identity;
    this._agent = options.agent ?? { name: "sleap-app", version: "0.0.0", platform: "unknown" };
    this._protoMin = options.protoMin ?? PROTO_MIN;
    this._protoMax = options.protoMax ?? PROTO_MAX;
    this._requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this._createSocket =
      options.createSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this._fetch = options.fetchImpl ?? fetch;
  }

  get state(): ConnectionState {
    return this._state;
  }

  get authenticated(): boolean {
    return this._state === "authenticated";
  }

  /** The Rust-side id of this client's iroh connection (desktop only), for `tauriIrohBlob.ts`; `null` over a WebSocket or before it opens. */
  get irohConnectionId(): number | null {
    return this._socket?.irohConnectionId ?? null;
  }

  /** Most recent live QUIC path classification for iroh connections; `null` for WS. */
  get pathInfo(): IrohPathUpdate | null {
    return this._pathInfo ?? this._socket?.lastPathInfo ?? null;
  }

  /** Subscribe to live QUIC path transitions (direct/relayed + RTT). */
  onPathChange(cb: (info: IrohPathUpdate) => void): () => void {
    this._pathListeners.add(cb);
    const current = this.pathInfo;
    if (current) {
      try {
        cb(current);
      } catch {
        // ignore listener errors
      }
    }
    return () => this._pathListeners.delete(cb);
  }

  /** The worker's node_id, known once the `hello` handshake completes. */
  get peerNodeId(): string | null {
    return this._peerNodeId;
  }

  /** The worker's blob-serving HTTP port, if it announced one (spec §6.3). */
  get peerBlobPort(): number | null {
    return this._peerBlobPort;
  }

  /** What the worker announced in `hello.features` — usable before pairing. Empty for older workers. */
  get peerFeatures(): readonly string[] {
    return this._peerFeatures;
  }

  /**
   * Open the connection and complete the `hello` handshake (spec §3.3
   * steps 1-2). Resolves once both sides have exchanged `hello` — the
   * connection is then "unauthenticated": only `pairClaim`/`authProve`
   * should be called until one of them succeeds.
   */
  connect(): Promise<void> {
    if (this._state !== "closed") {
      throw new WorkerProtocolError(CLIENT_CLOSED, "connect() called on an already-open client");
    }
    this._state = "connecting";

    return new Promise((resolve, reject) => {
      this._connectWaiter = { resolve, reject };
      const socket = this._createSocket(this._url);
      this._socket = socket;

      socket.onopen = () => {
        this._ownNonce = randomNonce();
        const hello = buildHello({
          nodeId: this._identity.nodeId,
          nonce: this._ownNonce,
          agent: this._agent,
          protoMin: this._protoMin,
          protoMax: this._protoMax,
        });
        socket.send(JSON.stringify(hello));
      };

      socket.onmessage = (ev) => this._handleMessage(ev.data);

      socket.onpathchange = (info) => {
        this._pathInfo = info;
        for (const cb of [...this._pathListeners]) {
          try {
            cb(info);
          } catch (e) {
            console.warn("[protocolV2] onPathChange listener threw", e);
          }
        }
      };

      // A browser WebSocket's error event carries no text, but the iroh
      // socket's does (a failed dial, an oversized frame) — kept so a close
      // that gives no reason of its own can still say what went wrong.
      let lastSocketError = "";
      socket.onerror = (ev) => {
        lastSocketError = socketErrorText(ev) || lastSocketError;
        console.warn("[protocolV2] WebSocket error", lastSocketError);
      };

      socket.onclose = (ev) => {
        if (this._state !== "closed") {
          // The worker says why it refused us in the close frame itself —
          // notably a protocol mismatch, which it reports before (instead of)
          // sending hello — so the code/reason must survive to the UI.
          this._failNonIntentional(
            describeWorkerClose(readPeerClose(ev), {
              protoMin: this._protoMin,
              protoMax: this._protoMax,
              mode: this._exposureMode(),
              lastError: lastSocketError,
            }),
          );
        }
      };
    });
  }

  /** Close the connection. Any in-flight requests reject with `client.closed`. */
  close(): void {
    if (this._state === "closed") return;
    this._fail(new WorkerProtocolError(CLIENT_CLOSED, "Client closed"));
    this._jobListeners.clear();
    this._notifyClose({ intentional: true });
  }

  /**
   * Subscribe to this client closing, exactly once — a dropped socket, a
   * failed handshake/protocol error, or a caller-initiated `close()` (see
   * `CloseInfo`). Returns an unsubscribe function.
   */
  onClose(cb: (info: CloseInfo) => void): () => void {
    this._closeListeners.add(cb);
    return () => this._closeListeners.delete(cb);
  }

  private _notifyClose(info: CloseInfo): void {
    if (this._closeNotified) return;
    this._closeNotified = true;
    for (const cb of [...this._closeListeners]) {
      try {
        cb(info);
      } catch (e) {
        console.warn("[protocolV1] onClose listener threw", e);
      }
    }
  }

  /**
   * `_fail` plus an `onClose` notification for a condition this client
   * detected itself (dropped socket, protocol mismatch, failed peer
   * verification) rather than a caller-initiated `close()` — including one
   * raised while still inside `connect()` (a failed dial), so a caller
   * managing reconnection (e.g. `ManagedConnection`) can learn about that
   * failure the same way it learns about a later drop.
   */
  private _failNonIntentional(err: Error): void {
    this._fail(err);
    this._notifyClose({
      intentional: false,
      error: err instanceof WorkerProtocolError ? err : undefined,
    });
  }

  /** First-contact trust via a pairing ticket's one-time secret + protocol v2 PoP signature. */
  async pairClaim(secret: string): Promise<void> {
    if (!isValidNonce(this._peerNonce)) {
      throw new WorkerProtocolError(
        INTERNAL,
        "pairClaim() called before a valid hello handshake completed",
      );
    }
    const sig = await this._identity.signDomain(
      SIGN_DOMAIN_PAIR_CLAIM,
      `${this._peerNonce}:${secret}`,
    );
    await this._request("pair.claim", { secret, node_id: this._identity.nodeId, sig });
    this._state = "authenticated";
  }

  /**
   * `pair.check` — whether the worker holds `secret` as a pending pairing
   * secret, without sending it or using it up. Sends only
   * SHA-256(`"sleap-connect:v2:pair-check:" + workerNonce + ":" + secret`),
   * bound to this connection. Only for workers announcing
   * {@link FEATURE_PAIR_CHECK} in `hello.features`.
   */
  async pairCheck(secret: string): Promise<boolean> {
    if (!isValidNonce(this._peerNonce)) {
      throw new WorkerProtocolError(
        INTERNAL,
        "pairCheck() called before a valid hello handshake completed",
      );
    }
    const secretHash = await pairCheckDigest(this._peerNonce, secret);
    const result = await this._request("pair.check", { secret_hash: secretHash });
    return result.pending === true;
  }

  /** Re-prove identity on an already-paired connection (protocol v2 domain-separated signature). */
  async authProve(): Promise<void> {
    if (!isValidNonce(this._peerNonce)) {
      throw new WorkerProtocolError(
        INTERNAL,
        "authProve() called before a valid hello handshake completed",
      );
    }
    const sig = await this._identity.signDomain(SIGN_DOMAIN_CLIENT_AUTH, this._peerNonce);
    await this._request("auth.prove", { sig });
    this._state = "authenticated";
  }

  async jobsSubmit(spec: Record<string, unknown>, clientJobId?: string): Promise<{ jobId: string }> {
    const params: Record<string, unknown> = { spec };
    if (clientJobId !== undefined) params.client_job_id = clientJobId;
    const result = await this._request("jobs.submit", params);
    return { jobId: result.job_id as string };
  }

  async jobsCancel(jobId: string, mode: "cancel" | "stop" = "cancel"): Promise<void> {
    await this._request("jobs.cancel", { job_id: jobId, mode });
  }

  /**
   * Removes `jobIds`' records from the worker (`jobs`/`job_events` rows
   * only — nothing under `job-runs/<id>` or the job's log file is touched,
   * so a trained model, logs, and predictions all stay on disk). All-or-
   * nothing: an unknown id throws `job.not_found`; any id the worker is
   * currently running (or about to) throws `job.active` and nothing is
   * deleted.
   */
  async jobsDelete(jobIds: string[]): Promise<{ deleted: string[] }> {
    const result = await this._request("jobs.delete", { job_ids: jobIds });
    return { deleted: (result.deleted as string[]) ?? [] };
  }

  async jobsStatus(jobId: string): Promise<JobStatus> {
    const result = await this._request("jobs.status", { job_id: jobId });
    return {
      ..._mapJobSummary(result),
      updatedAt: _isoTimestamp(result.updated_at) ?? "",
      result: (result.result as Record<string, unknown>) ?? null,
      error: (result.error as string) ?? null,
      spec: result.spec as Record<string, unknown> | undefined,
    };
  }

  async jobsList(): Promise<JobSummary[]> {
    const result = await this._request("jobs.list", {});
    const jobs = (result.jobs as Array<Record<string, unknown>>) ?? [];
    return jobs.map((j) => _mapJobSummary(j));
  }

  /**
   * `clients.list` — every device paired with this worker (who can use it),
   * with `you` on this device's own entry.
   */
  async clientsList(): Promise<PairedDevice[]> {
    const result = await this._request("clients.list", {});
    const clients = (result.clients as Array<Record<string, unknown>>) ?? [];
    return clients.map((c) => ({
      nodeId: c.node_id as string,
      name: (c.name as string | null) ?? null,
      platform: (c.platform as string | null) ?? null,
      appVersion: (c.app_version as string | null) ?? null,
      pairedAt: _isoTimestamp(c.paired_at) ?? null,
      lastSeenAt: _isoTimestamp(c.last_seen_at) ?? null,
      you: !!c.you,
    }));
  }

  /**
   * `clients.leave` — unpairs this device from the worker (the app's
   * Forget). The worker closes this connection right after replying.
   */
  async clientsLeave(): Promise<{ removed: boolean }> {
    const result = await this._request("clients.leave", {});
    return { removed: !!result.removed };
  }

  /** `clients.rename` — sets this device's own name on the worker now (it's also sent with every hello). */
  async clientsRename(name: string): Promise<void> {
    await this._request("clients.rename", { name });
  }

  /** A snapshot of the worker's own hardware/software (spec/sleap-connect #98). */
  async workerInfo(): Promise<WorkerInfo> {
    const result = await this._request("worker.info", {});
    const rawExtras = result.sleap_nn_extras;
    const sleapNnExtras =
      rawExtras && typeof rawExtras === "object"
        ? {
            backbones:
              typeof (rawExtras as Record<string, unknown>).backbones === "boolean"
                ? ((rawExtras as Record<string, unknown>).backbones as boolean)
                : undefined,
            export:
              typeof (rawExtras as Record<string, unknown>).export === "boolean"
                ? ((rawExtras as Record<string, unknown>).export as boolean)
                : undefined,
            tensorrt:
              typeof (rawExtras as Record<string, unknown>).tensorrt === "boolean"
                ? ((rawExtras as Record<string, unknown>).tensorrt as boolean)
                : undefined,
          }
        : undefined;
    const lifecycle = parseWorkerLifecycle(result.lifecycle);
    return {
      gpuModel: (result.gpu_model as string) ?? "unknown",
      gpuMemoryMb: (result.gpu_memory_mb as number) ?? 0,
      gpuCount: (result.gpu_count as number) ?? 0,
      cudaVersion: (result.cuda_version as string) ?? "unknown",
      ...(typeof result.gpu_compute_capability === "string" && /^\d+\.\d+$/.test(result.gpu_compute_capability)
        ? { gpuComputeCapability: result.gpu_compute_capability }
        : {}),
      ...(typeof result.hf_logged_in === "boolean" ? { hfLoggedIn: result.hf_logged_in } : {}),
      sleapNnVersion: (result.sleap_nn_version as string) ?? "unknown",
      sleapIoVersion:
        typeof result.sleap_io_version === "string" ? result.sleap_io_version : undefined,
      sleapNnExtras,
      workerName: typeof result.worker_name === "string" ? result.worker_name : undefined,
      ephemeral: typeof result.ephemeral === "boolean" ? result.ephemeral : undefined,
      busy: !!result.busy,
      features: Array.isArray(result.features) ? (result.features as string[]) : [],
      ...(lifecycle ? { lifecycle } : {}),
    };
  }

  /** Request a remote worker shutdown (only allowed when `worker.info.lifecycle.remoteStopAllowed` is true). */
  async workerShutdown(
    cancelJobs = false,
  ): Promise<{ stopping: boolean; survivingJobs: number }> {
    const result = await this._request("worker.shutdown", { cancel_jobs: cancelJobs });
    return {
      stopping: result.stopping === true,
      survivingJobs: typeof result.surviving_jobs === "number" ? result.surviving_jobs : 0,
    };
  }

  /** Mint a short-lived HMAC Bearer capability token for fetching `sha256` from the loopback blob HTTP server. */
  async blobsToken(sha256: string): Promise<{ token: string; expiresAt: number }> {
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new WorkerProtocolError(BLOB_UNKNOWN, `Invalid blob sha256 digest: ${sha256}`);
    }
    const result = await this._request("blobs.token", { sha256 });
    const token = typeof result.token === "string" ? result.token : "";
    if (!token) {
      throw new WorkerProtocolError(BLOB_UNKNOWN, "Worker returned an empty blob access token");
    }
    const expiresAt = typeof result.expires_at === "number" ? result.expires_at : 0;
    return { token, expiresAt };
  }

  /**
   * Subscribe to a job's events, replaying everything since `sinceSeq`
   * (0 = full history) before switching to live events (spec §5.2). The
   * local listener is registered *before* the `jobs.subscribe` request is
   * sent, so a backlog event the worker pushes while handling that request
   * can never arrive before anything is listening for it.
   *
   * Returns an unsubscribe function.
   */
  async jobsSubscribe(
    jobId: string,
    sinceSeq: number,
    onEvent: (event: WorkerEvent) => void,
  ): Promise<() => void> {
    let listeners = this._jobListeners.get(jobId);
    if (!listeners) {
      listeners = new Set();
      this._jobListeners.set(jobId, listeners);
    }
    listeners.add(onEvent);

    try {
      await this._request("jobs.subscribe", { job_id: jobId, since_seq: sinceSeq });
    } catch (err) {
      listeners.delete(onEvent);
      throw err;
    }

    return () => {
      listeners.delete(onEvent);
    };
  }

  /**
   * `fs.mounts` plus the folder `sleap-rtc serve` started in (when it's
   * shared; null otherwise or on older workers).
   */
  async fsMountsAndServeFolder(): Promise<{ mounts: Mount[]; serveFolder: string | null }> {
    const result = await this._request("fs.mounts", {});
    const mounts = (result.mounts as Array<Record<string, unknown>>) ?? [];
    return {
      mounts: mounts.map((m) => ({ path: m.path as string, label: m.label as string | undefined })),
      serveFolder: typeof result.serve_folder === "string" ? result.serve_folder : null,
    };
  }

  async fsMounts(): Promise<Mount[]> {
    const result = await this._request("fs.mounts", {});
    const mounts = (result.mounts as Array<Record<string, unknown>>) ?? [];
    return mounts.map((m) => ({
      path: m.path as string,
      label: m.label as string | undefined,
    }));
  }

  /**
   * One page of a directory listing within the worker's configured mounts.
   *
   * @throws {WorkerProtocolError} with an `fs.*` code if the worker reports
   * failure (missing folder, outside the mounts, permission denied) — an
   * embedded `{error, error_code}` pair, same as `fsStat`; without this check
   * a missing folder would read as an empty one.
   */
  async fsList(path: string, offset = 0): Promise<FsListResult> {
    const result = await this._request("fs.list", { path, offset });
    _throwIfFsError(result, `fs.list('${path}')`);
    return {
      entries: (result.entries as FsEntry[]) ?? [],
      totalCount: (result.total_count as number) ?? 0,
      hasMore: !!result.has_more,
    };
  }

  /**
   * Metadata for one path within the worker's configured mounts.
   *
   * @throws {WorkerProtocolError} with an `fs.*` code if the worker's
   * `fs.stat` handler reports failure (path missing, outside configured
   * mounts, etc.) — these arrive as an `{error, error_code}` pair embedded
   * in an otherwise-successful `res`, not as an envelope-level `res.error`
   * (see `file_manager.py`'s `stat_path`/`read_file` docstrings), so they
   * must be checked explicitly rather than assumed absent.
   */
  async fsStat(path: string): Promise<FsStatResult> {
    const result = await this._request("fs.stat", { path });
    _throwIfFsError(result, `fs.stat('${path}')`);
    return {
      path: result.path as string,
      type: result.type as "file" | "directory",
      size: (result.size as number) ?? 0,
      modified: (result.modified as number) ?? 0,
      shared: result.shared !== false,
    };
  }

  /**
   * A small direct byte-range read within the worker's configured mounts —
   * for inspecting a config/log/text file, NOT bulk transfer (see
   * `fetchBlob`/the blob API for that). The worker caps `length` server-side
   * (4 MiB per call as of `file_manager.py`'s `MAX_READ_BYTES`); page through
   * a larger file with repeated, offset-advancing calls.
   */
  async fsRead(path: string, offset = 0, length?: number): Promise<FsReadResult> {
    const params: Record<string, unknown> = { path, offset };
    if (length !== undefined) params.length = length;
    const result = await this._request("fs.read", params);
    _throwIfFsError(result, `fs.read('${path}')`);
    return {
      path: result.path as string,
      content: base64ToBytes((result.content_base64 as string) ?? ""),
      offset: (result.offset as number) ?? offset,
      size: (result.size as number) ?? 0,
      totalSize: (result.total_size as number) ?? 0,
      eof: !!result.eof,
    };
  }

  /**
   * One frame of a worker-side video (or a single image), decoded by the
   * worker and re-encoded as a JPEG with its longest side capped at
   * `maxSide` — for previews of videos the app can't decode itself
   * (sleap-connect `media.frame`; check for the `media_frame` feature).
   */
  async mediaFrame(path: string, frameIdx: number, maxSide?: number): Promise<MediaFrameResult> {
    const params: Record<string, unknown> = { path, frame_idx: frameIdx };
    if (maxSide !== undefined) params.max_side = maxSide;
    const result = await this._request("media.frame", params);
    return {
      content: base64ToBytes((result.content_base64 as string) ?? ""),
      mime: (result.mime as string) ?? "image/jpeg",
      width: (result.width as number) ?? 0,
      height: (result.height as number) ?? 0,
      scaledWidth: (result.scaled_width as number) ?? 0,
      scaledHeight: (result.scaled_height as number) ?? 0,
    };
  }

  /**
   * Fetch a result blob's bytes from the worker's blob HTTP endpoint (spec
   * §6.3), on the same host this client dialed for the WS connection.
   * Verifies both size and content hash before returning — this is bulk
   * data crossing a network boundary, worth checking rather than trusting
   * blindly. Only meaningful once `hello` has completed and the worker
   * announced a `blob_port` (a worker not running the blob HTTP server has
   * nothing to serve).
   */
  async fetchBlob(sha256: string, expectedSize?: number): Promise<Uint8Array> {
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new WorkerProtocolError(BLOB_UNKNOWN, `Invalid blob sha256 digest: ${sha256}`);
    }
    if (this._peerBlobPort === null) {
      throw new WorkerProtocolError(
        BLOB_UNKNOWN,
        "Worker did not announce a blob port — it isn't running the blob HTTP server",
      );
    }
    const { token } = await this.blobsToken(sha256);
    const url = `${this._blobHttpOrigin()}/blobs/${sha256}`;

    let response: Response;
    try {
      response = await this._fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (err) {
      throw new WorkerProtocolError(
        BLOB_UNKNOWN,
        `Failed to reach the blob server at ${url}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!response.ok) {
      throw new WorkerProtocolError(
        BLOB_UNKNOWN,
        `Blob ${sha256} not found (HTTP ${response.status})`,
      );
    }

    const buffer = new Uint8Array(await response.arrayBuffer());
    if (expectedSize !== undefined && buffer.byteLength !== expectedSize) {
      throw new WorkerProtocolError(
        BLOB_INCOMPLETE,
        `Blob ${sha256}: expected ${expectedSize} bytes, got ${buffer.byteLength}`,
      );
    }

    const actualHash = await sha256Hex(buffer);
    if (actualHash !== sha256) {
      throw new WorkerProtocolError(
        BLOB_HASH_MISMATCH,
        `Blob content does not match its hash (expected ${sha256}, got ${actualHash})`,
      );
    }

    return buffer;
  }

  /** How this client reaches its worker — a loopback/tunnelled WebSocket, or iroh — so an upgrade hint's command matches it. */
  private _exposureMode(): "local" | "remote" {
    return /^wss?:/i.test(this._url) ? "local" : "remote";
  }

  private _blobHttpOrigin(): string {
    // "ws://host:port" -> "http://host:<blob_port>"; "wss://" -> "https://"
    // (the regex only replaces the leading "ws", so wss's trailing "s"
    // combines with "http" to form "https" on its own).
    const dialUrl = new URL(this._url.replace(/^ws/, "http"));
    return `${dialUrl.protocol}//${dialUrl.hostname}:${this._peerBlobPort}`;
  }

  // ── internals ──────────────────────────────────────────────────────

  private _request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this._socket || this._socket.readyState !== WS_OPEN) {
      return Promise.reject(new WorkerProtocolError(CLIENT_CLOSED, "Not connected"));
    }
    const socket = this._socket;
    const id = this._nextRequestId++;
    const frame = buildReq(id, method, params);

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this._pending.delete(id);
        reject(new WorkerProtocolError(CLIENT_TIMEOUT, `Request '${method}' timed out`));
      }, this._requestTimeoutMs);

      this._pending.set(id, { resolve, reject, timeout });
      socket.send(JSON.stringify(frame));
    });
  }

  private _handleMessage(raw: string): void {
    let envelope: Envelope;
    try {
      envelope = parseEnvelope(raw);
    } catch (err) {
      console.warn("[protocolV1] Dropping unparseable frame:", err);
      return;
    }

    switch (envelope.type) {
      case "hello":
        this._handleHello(envelope);
        break;
      case "res":
        this._handleRes(envelope);
        break;
      case "event":
        this._handleEvent(envelope);
        break;
      case "req":
        // The worker never issues its own outgoing requests — symmetric
        // auth (worker proves identity to client) is implemented via
        // hello.proof instead (see _verifyWorkerProof), not a
        // worker-initiated req/res round-trip.
        console.warn("[protocolV1] Unexpected 'req' frame from worker, ignoring");
        break;
    }
  }

  private _handleHello(hello: HelloFrame): void {
    if (this._state !== "connecting") {
      console.warn("[protocolV2] Unexpected 'hello' frame after handshake, ignoring");
      return;
    }
    if (hello.proto.max < this._protoMin || hello.proto.min > this._protoMax) {
      const upgradeHint =
        hello.proto.max < this._protoMin
          ? workerTooOldMessage({
              workerProto: hello.proto.max,
              appProto: this._protoMin,
              mode: this._exposureMode(),
            })
          : workerTooNewMessage({ workerProto: hello.proto.min, appProto: this._protoMax });
      this._failNonIntentional(
        new WorkerProtocolError(
          CLIENT_PROTO_MISMATCH,
          `${upgradeHint} (worker [${hello.proto.min},${hello.proto.max}] vs app [${this._protoMin},${this._protoMax}])`,
        ),
      );
      return;
    }

    if (!isValidNonce(hello.nonce)) {
      this._failNonIntentional(
        new WorkerProtocolError(
          CLIENT_WORKER_UNVERIFIED,
          "Worker sent an invalid hello.nonce (must be non-empty ASCII <= 128 chars)",
        ),
      );
      return;
    }

    // Symmetric auth: verify the worker's v2 domain-separated proof BEFORE trusting anything.
    void this._verifyWorkerProof(hello).then(
      (verified) => {
        if (this._state !== "connecting") return;
        if (!verified) {
          this._failNonIntentional(
            new WorkerProtocolError(
              CLIENT_WORKER_UNVERIFIED,
              "Worker's hello.proof did not verify against the public key it claimed as its node_id",
            ),
          );
          return;
        }
        this._peerNodeId = hello.node_id;
        this._peerNonce = hello.nonce;
        const p = hello.blob_port;
        this._peerBlobPort =
          typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535 ? p : null;
        this._peerFeatures = hello.features ?? [];
        this._state = "unauthenticated";
        this._connectWaiter?.resolve();
        this._connectWaiter = null;
      },
      (err) => this._failNonIntentional(err instanceof Error ? err : new Error(String(err))),
    );
  }

  /**
   * Checks `hello.proof` — the worker's Ed25519 signature over
   * `"sleap-connect:v2:worker-hello:" + ownNonce` — against `hello.node_id`.
   */
  private async _verifyWorkerProof(hello: HelloFrame): Promise<boolean> {
    if (!hello.proof || !isValidNonce(this._ownNonce)) return false;
    try {
      const publicKey = await crypto.subtle.importKey(
        "raw",
        base64UrlToBytes(hello.node_id) as BufferSource,
        "Ed25519",
        false,
        ["verify"],
      );
      return await crypto.subtle.verify(
        "Ed25519",
        publicKey,
        base64UrlToBytes(hello.proof) as BufferSource,
        new TextEncoder().encode(`${WORKER_HELLO_DOMAIN_PREFIX}${this._ownNonce}`),
      );
    } catch {
      return false;
    }
  }

  private _handleRes(res: ResFrame): void {
    const pending = this._pending.get(res.id);
    if (!pending) return;
    this._pending.delete(res.id);
    clearTimeout(pending.timeout);
    if (res.error) {
      pending.reject(new WorkerProtocolError(res.error.code, res.error.msg, res.error.data));
    } else {
      pending.resolve(res.result ?? {});
    }
  }

  private _handleEvent(event: EventFrame): void {
    if (!event.job_id) return; // connection-level events: none defined yet
    const listeners = this._jobListeners.get(event.job_id);
    if (!listeners || listeners.size === 0) return;
    const workerEvent: WorkerEvent = {
      topic: event.topic,
      seq: event.seq,
      jobId: event.job_id,
      data: event.data,
    };
    for (const listener of listeners) listener(workerEvent);
  }

  private _fail(err: Error): void {
    this._state = "closed";
    this._socket?.close();
    this._socket = null;
    this._connectWaiter?.reject(err);
    this._connectWaiter = null;
    for (const [, pending] of this._pending) {
      clearTimeout(pending.timeout);
      pending.reject(err);
    }
    this._pending.clear();
  }
}

function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Decodes URL-safe, unpadded base64 (the encoding `sleap_rtc.auth.keypair`
 *  and `identity.ts` both use for node IDs and signatures) to raw bytes. */
function base64UrlToBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function parseWorkerLifecycle(raw: unknown): WorkerLifecycleInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const mode =
    r.mode === "foreground" ||
    r.mode === "background" ||
    r.mode === "ephemeral" ||
    r.mode === "managed"
      ? r.mode
      : null;
  if (!mode) return undefined;
  const shutdownPolicy =
    r.shutdown_policy === "manual" ||
    r.shutdown_policy === "until_jobs_done" ||
    r.shutdown_policy === "idle_timeout" ||
    r.shutdown_policy === "persistent"
      ? r.shutdown_policy
      : "manual";
  const networkScope =
    r.network_scope === "local" || r.network_scope === "lan" || r.network_scope === "remote"
      ? r.network_scope
      : "local";
  const numOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    mode,
    startedAt: numOrNull(r.started_at),
    shutdownPolicy,
    idleTimeoutSecs: numOrNull(r.idle_timeout_secs),
    idleShutdownAt: numOrNull(r.idle_shutdown_at),
    maxLifetimeAt: numOrNull(r.max_lifetime_at),
    networkScope,
    relayHost: typeof r.relay_host === "string" && r.relay_host ? r.relay_host : null,
    activeClientsCount:
      typeof r.active_clients_count === "number" && Number.isFinite(r.active_clients_count)
        ? r.active_clients_count
        : 0,
    remoteStopAllowed: r.remote_stop_allowed === true,
  };
}
