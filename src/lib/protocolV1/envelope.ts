/**
 * Wire envelope for the sleap-connect protocol v2.
 *
 * Mirrors `sleap_connect/protocol_v1/envelope.py`: every message on the wire is
 * one JSON object shaped `{ v, type: "hello" | "req" | "res" | "event", ... }`.
 * Protocol v2 is a clean breaking bump (`PROTO_MIN = PROTO_MAX = 2`), dropping
 * legacy v1 auth completely.
 */

export const PROTO_MIN = 2;
export const PROTO_MAX = 2;
export const PROTOCOL_VERSION = PROTO_MAX;

export interface AgentInfo {
  name: string;
  version: string;
  platform: string;
  /** This device's name, shown in the worker's paired-devices list (`clients.list`). */
  device_name?: string;
}

export interface HelloFrame {
  v: number;
  type: "hello";
  proto: { min: number; max: number };
  agent: AgentInfo;
  node_id: string;
  nonce: string;
  /**
   * The worker's blob-serving HTTP port (loopback `127.0.0.1`), authenticated
   * via `blobs.token` Bearer capability tokens in protocol v2.
   */
  blob_port?: number;
  /**
   * Symmetric auth: worker Ed25519 signature over
   * `"sleap-connect:v2:worker-hello:" + client_nonce`.
   */
  proof?: string;
  /**
   * What the worker supports before pairing (e.g. `"pair_check"`). Absent on
   * older workers; unusable values are dropped, not refused.
   */
  features?: string[];
}

export interface ReqFrame {
  v: number;
  type: "req";
  id: number;
  method: string;
  params: Record<string, unknown>;
}

export interface ResError {
  code: string;
  msg: string;
  data?: unknown;
}

export interface ResFrame {
  v: number;
  type: "res";
  id: number;
  result?: Record<string, unknown>;
  error?: ResError;
}

export interface EventFrame {
  v: number;
  type: "event";
  topic: string;
  seq: number;
  data: Record<string, unknown>;
  job_id?: string;
}

export type Envelope = HelloFrame | ReqFrame | ResFrame | EventFrame;

/** Raised when a raw wire message doesn't parse as a valid envelope frame. */
export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeError";
  }
}

export function buildHello(params: {
  nodeId: string;
  nonce: string;
  agent: AgentInfo;
  protoMin?: number;
  protoMax?: number;
}): HelloFrame {
  return {
    v: PROTOCOL_VERSION,
    type: "hello",
    proto: {
      min: params.protoMin ?? PROTO_MIN,
      max: params.protoMax ?? PROTO_MAX,
    },
    agent: params.agent,
    node_id: params.nodeId,
    nonce: params.nonce,
  };
}

export function buildReq(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): ReqFrame {
  return { v: PROTOCOL_VERSION, type: "req", id, method, params };
}

/**
 * Parse a raw wire message into the appropriate frame type.
 *
 * Throws `EnvelopeError` if `raw` isn't valid JSON, has an unrecognized or
 * missing `type`, or has missing/wrong-typed required fields.
 */
export function parseEnvelope(raw: string): Envelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new EnvelopeError(`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new EnvelopeError("Envelope frame must be a JSON object");
  }

  const frame = parsed as Record<string, unknown>;
  const v = typeof frame.v === "number" ? frame.v : PROTOCOL_VERSION;

  switch (frame.type) {
    case "hello": {
      requireFields(frame, ["proto", "agent", "node_id", "nonce"]);
      const proto = frame.proto as Record<string, unknown> | null;
      if (
        !proto ||
        typeof proto !== "object" ||
        typeof proto.min !== "number" ||
        typeof proto.max !== "number" ||
        !Number.isInteger(proto.min) ||
        !Number.isInteger(proto.max)
      ) {
        throw new EnvelopeError("Invalid 'proto' object in hello frame");
      }
      if (typeof frame.node_id !== "string" || typeof frame.nonce !== "string") {
        throw new EnvelopeError("Invalid 'node_id' or 'nonce' in hello frame");
      }
      if (!frame.agent || typeof frame.agent !== "object" || Array.isArray(frame.agent)) {
        throw new EnvelopeError("Invalid 'agent' object in hello frame");
      }
      return {
        v,
        type: "hello",
        proto: { min: proto.min, max: proto.max },
        agent: frame.agent as AgentInfo,
        node_id: frame.node_id,
        nonce: frame.nonce,
        blob_port: typeof frame.blob_port === "number" ? frame.blob_port : undefined,
        proof: typeof frame.proof === "string" ? frame.proof : undefined,
        features: Array.isArray(frame.features)
          ? (frame.features as unknown[]).filter((f): f is string => typeof f === "string")
          : undefined,
      };
    }

    case "req":
      requireFields(frame, ["id", "method"]);
      if (typeof frame.id !== "number" || typeof frame.method !== "string") {
        throw new EnvelopeError("Invalid 'id' or 'method' in req frame");
      }
      return {
        v,
        type: "req",
        id: frame.id,
        method: frame.method,
        params:
          frame.params && typeof frame.params === "object" && !Array.isArray(frame.params)
            ? (frame.params as Record<string, unknown>)
            : {},
      };

    case "res":
      requireFields(frame, ["id"]);
      if (typeof frame.id !== "number") {
        throw new EnvelopeError("Invalid 'id' in res frame");
      }
      return {
        v,
        type: "res",
        id: frame.id,
        result: frame.result as Record<string, unknown> | undefined,
        error: frame.error as ResError | undefined,
      };

    case "event":
      requireFields(frame, ["topic", "seq"]);
      if (typeof frame.topic !== "string" || typeof frame.seq !== "number") {
        throw new EnvelopeError("Invalid 'topic' or 'seq' in event frame");
      }
      return {
        v,
        type: "event",
        topic: frame.topic,
        seq: frame.seq,
        data:
          frame.data && typeof frame.data === "object" && !Array.isArray(frame.data)
            ? (frame.data as Record<string, unknown>)
            : {},
        job_id: typeof frame.job_id === "string" ? frame.job_id : undefined,
      };

    default:
      throw new EnvelopeError(`Unknown or missing envelope type: ${JSON.stringify(frame.type)}`);
  }
}

function requireFields(frame: Record<string, unknown>, fields: string[]): void {
  for (const field of fields) {
    if (frame[field] === undefined) {
      throw new EnvelopeError(
        `Missing required field '${field}' for type ${JSON.stringify(frame.type)}`,
      );
    }
  }
}
