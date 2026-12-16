/**
 * A minimal, scriptable fake of a protocol v2 worker's WebSocket endpoint —
 * NOT a mock of `WorkerClient` itself. Implements real protocol v2 wire
 * behavior (`sleap_connect/protocol_v1/server.py`), including domain-separated
 * Ed25519 signature checks for `hello.proof`, `auth.prove`, `pair.claim`, and
 * `blobs.token` — no crypto is faked away.
 *
 * Test-only helper — intentionally not a `*.test.ts` file so bun's test
 * runner doesn't pick it up as a suite.
 */
import type { WebSocketLike } from "@/lib/protocolV1/client";

let _defaultWorkerKeyPairPromise: Promise<{ privateKey: CryptoKey; nodeId: string }> | null = null;
function getDefaultWorkerKeyPair(): Promise<{ privateKey: CryptoKey; nodeId: string }> {
  if (!_defaultWorkerKeyPairPromise) {
    _defaultWorkerKeyPairPromise = (async () => {
      const pair = (await crypto.subtle.generateKey("Ed25519", true, [
        "sign",
        "verify",
      ])) as CryptoKeyPair;
      const nodeId = bytesToB64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
      return { privateKey: pair.privateKey, nodeId };
    })();
  }
  return _defaultWorkerKeyPairPromise;
}

function bytesToB64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface FakeResponse {
  result?: Record<string, unknown>;
  error?: { code: string; msg: string; data?: unknown };
}

export type FakeRequestHandler = (
  method: string,
  params: Record<string, unknown>,
  socket: FakeWorkerSocket,
) => FakeResponse | Promise<FakeResponse>;

export interface FakeWorkerOptions {
  workerNodeId?: string;
  workerNonce?: string;
  protoMin?: number;
  protoMax?: number;
  /** Announced as `hello.blob_port`; omit to leave it unset. */
  blobPort?: number;
  /** Announced as `hello.features`; omit to leave it unset (an older worker). */
  features?: string[];
  handleRequest?: FakeRequestHandler;
  /**
   * Overrides `hello.proof` (symmetric auth). Default: real Ed25519 signature
   * over `"sleap-connect:v2:worker-hello:" + client_nonce`. `null`: omit proof.
   * A string: send that literal value instead.
   */
  proofOverride?: string | null;
  /**
   * Refuse the client's hello the way a worker does on a protocol mismatch:
   * close with this code/reason and never send a hello back
   * (`server.py` `_do_hello`).
   */
  refuseHelloWith?: { code: number; reason: string };
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

export class FakeWorkerSocket implements WebSocketLike {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  readyState: number = CONNECTING;
  /** Every frame the client sent, in order — for assertions. */
  readonly sent: Array<Record<string, unknown>> = [];
  /** Captured from the client's `hello.node_id` once it arrives. */
  clientNodeId: string | null = null;

  workerNodeId: string;
  readonly workerNonce: string;
  readonly protoMin: number;
  readonly protoMax: number;
  readonly blobPort: number | undefined;
  readonly features: string[] | undefined;
  private readonly _usingDefaultKeyPair: boolean;
  private readonly _proofOverride: string | null | undefined;
  private readonly _handleRequest: FakeRequestHandler;
  private readonly _refuseHelloWith: { code: number; reason: string } | undefined;

  constructor(opts: FakeWorkerOptions = {}) {
    this._usingDefaultKeyPair = opts.workerNodeId === undefined;
    this.workerNodeId = opts.workerNodeId ?? "";
    this._proofOverride = opts.proofOverride;
    this.workerNonce = opts.workerNonce ?? "worker-nonce";
    this.protoMin = opts.protoMin ?? 2;
    this.protoMax = opts.protoMax ?? 2;
    this.blobPort = opts.blobPort;
    this.features = opts.features;
    this._handleRequest = opts.handleRequest ?? defaultHandleRequest;
    this._refuseHelloWith = opts.refuseHelloWith;
  }

  simulateOpen(): void {
    this.readyState = OPEN;
    this.onopen?.(undefined);
  }

  send(data: string): void {
    const frame = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(frame);
    void this._respond(frame);
  }

  close(): void {
    this.readyState = CLOSED;
    this.onclose?.(undefined);
  }

  /** The worker closing the connection, with a close code and reason like a real `CloseEvent`. */
  closeFromWorker(code: number, reason: string): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.onclose?.({ code, reason, wasClean: true });
  }

  emitEvent(topic: string, jobId: string, seq: number, data: Record<string, unknown>): void {
    this.onmessage?.({
      data: JSON.stringify({ v: 2, type: "event", topic, seq, job_id: jobId, data }),
    });
  }

  private async _respond(frame: Record<string, unknown>): Promise<void> {
    if (frame.type === "hello") {
      if (this._refuseHelloWith) {
        const { code, reason } = this._refuseHelloWith;
        queueMicrotask(() => this.closeFromWorker(code, reason));
        return;
      }
      this.clientNodeId = frame.node_id as string;
      let proof: string | null | undefined = this._proofOverride;
      if (proof === undefined && this._usingDefaultKeyPair) {
        const { privateKey, nodeId } = await getDefaultWorkerKeyPair();
        this.workerNodeId = nodeId;
        proof = await signWithWorkerKey(
          privateKey,
          `sleap-connect:v2:worker-hello:${frame.nonce as string}`,
        );
      }
      this.onmessage?.({
        data: JSON.stringify({
          v: 2,
          type: "hello",
          proto: { min: this.protoMin, max: this.protoMax },
          agent: { name: "sleap-connect-worker", version: "0.0.0", platform: "test" },
          node_id: this.workerNodeId,
          nonce: this.workerNonce,
          ...(this.blobPort !== undefined ? { blob_port: this.blobPort } : {}),
          ...(this.features !== undefined ? { features: this.features } : {}),
          ...(proof !== undefined && proof !== null ? { proof } : {}),
        }),
      });
      return;
    }

    if (frame.type === "req") {
      const outcome = await this._handleRequest(
        frame.method as string,
        (frame.params as Record<string, unknown>) ?? {},
        this,
      );
      this.onmessage?.({
        data: JSON.stringify({ v: 2, type: "res", id: frame.id, ...outcome }),
      });
    }
  }
}

async function signWithWorkerKey(privateKey: CryptoKey, message: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    "Ed25519",
    privateKey,
    new TextEncoder().encode(message),
  );
  return bytesToB64(new Uint8Array(signature));
}

async function defaultHandleRequest(
  method: string,
  params: Record<string, unknown>,
  socket: FakeWorkerSocket,
): Promise<FakeResponse> {
  if (method === "pair.claim") {
    if (!socket.clientNodeId) {
      return { error: { code: "internal", msg: "no client node_id captured" } };
    }
    const secret = params.secret as string;
    const sig = params.sig as string;
    const ok = await verifyEd25519(
      socket.clientNodeId,
      `sleap-connect:v2:pair-claim:${socket.workerNonce}:${secret}`,
      sig,
    );
    return ok ? { result: {} } : { error: { code: "auth.bad_signature", msg: "bad pair.claim PoP" } };
  }

  if (method === "auth.prove") {
    if (!socket.clientNodeId) {
      return { error: { code: "internal", msg: "no client node_id captured" } };
    }
    const ok = await verifyEd25519(
      socket.clientNodeId,
      `sleap-connect:v2:client-auth:${socket.workerNonce}`,
      params.sig as string,
    );
    return ok ? { result: {} } : { error: { code: "auth.bad_signature", msg: "bad signature" } };
  }

  if (method === "blobs.token") {
    return {
      result: {
        token: `tok-${String(params.sha256 ?? "").slice(0, 8)}.9999999999`,
        expires_at: 9999999999,
      },
    };
  }

  return { error: { code: "proto.unknown_method", msg: `no handler for ${method}` } };
}

function b64ToBytes(b64: string): Uint8Array {
  let std = b64.replace(/-/g, "+").replace(/_/g, "/");
  while (std.length % 4) std += "=";
  return Uint8Array.from(atob(std), (c) => c.charCodeAt(0));
}

async function verifyEd25519(nodeIdB64: string, message: string, sigB64: string): Promise<boolean> {
  try {
    const publicKey = await crypto.subtle.importKey(
      "raw",
      b64ToBytes(nodeIdB64) as BufferSource,
      "Ed25519",
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "Ed25519",
      publicKey,
      b64ToBytes(sigB64) as BufferSource,
      new TextEncoder().encode(message),
    );
  } catch {
    return false;
  }
}
