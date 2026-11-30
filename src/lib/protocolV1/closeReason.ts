/**
 * Turns the reason a worker gave for closing a connection into a message a
 * user can act on.
 *
 * A worker that refuses a connection usually says why in the close frame
 * itself (WebSocket close code + reason, or the QUIC `APPLICATION_CLOSE` code
 * + reason on iroh) rather than in a protocol message — most importantly on a
 * protocol-version mismatch, where it closes before ever sending `hello`, so
 * `WorkerClient._handleHello`'s own mismatch check never runs. The codes and
 * reasons below are the ones `sleap_connect/protocol_v1/server.py` sends
 * (release/0.1 and the protocol-1 `v0.0.8` worker on PyPI).
 *
 * The reason string comes from the remote end, so it is sanitised and
 * length-capped before it is ever shown.
 */

import { buildWorkerUvxCommand, type WorkerExposureMode } from "@/lib/workerCommand";
import {
  AUTH_UNTRUSTED,
  CLIENT_CLOSED,
  CLIENT_PROTO_MISMATCH,
  PROTO_MISMATCH,
  WorkerProtocolError,
} from "./errors";

/** Longest remote-supplied reason text shown to the user. */
export const MAX_CLOSE_REASON_CHARS = 200;

/** The generic message for a close the worker gave no reason for. */
export const GENERIC_CLOSE_MESSAGE = "Connection closed";

/** A close as the transport reported it: either part may be missing. */
export interface PeerCloseInfo {
  code: number | null;
  reason: string;
}

// Worker close codes (sleap_connect/protocol_v1/server.py).
const WS_GOING_AWAY = 1001;
const WS_PROTOCOL_ERROR = 1002;
const WS_NO_STATUS = 1005;
const WS_ABNORMAL = 1006;
const WS_NORMAL = 1000;
const WS_TOO_BIG = 1009;
const WORKER_UNTRUSTED = 4001;
const WORKER_HANDSHAKE_TIMEOUT = 4002;
const WORKER_TOO_MANY_CONNECTIONS = 4008;

// C0/C1 controls and bidi overrides/isolates: none belong in a one-line
// status message, and the bidi ones can make text read differently than it is.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

/**
 * Makes remote-supplied text safe to show: control and bidi characters become
 * spaces, whitespace collapses, and anything past `maxChars` is cut with "…".
 */
export function sanitizeCloseReason(raw: unknown, maxChars = MAX_CLOSE_REASON_CHARS): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(UNSAFE_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

/**
 * Reads `code`/`reason` off whatever a socket's `onclose` was called with: a
 * browser `CloseEvent`, the iroh socket's `{code, reason}`, or something with
 * neither (an `Error`, a string, `{}`).
 */
export function readPeerClose(ev: unknown): PeerCloseInfo {
  if (!ev || typeof ev !== "object") return { code: null, reason: "" };
  const e = ev as { code?: unknown; reason?: unknown };
  const code =
    typeof e.code === "number" && Number.isInteger(e.code) && e.code >= 0 ? e.code : null;
  const reason = typeof e.reason === "string" ? e.reason : "";
  return { code, reason };
}

/** Text of whatever a socket's `onerror` was called with, if it carries any (a browser `Event` doesn't). */
export function socketErrorText(ev: unknown): string {
  if (typeof ev === "string") return ev;
  if (ev instanceof Error) return ev.message;
  return "";
}

/**
 * The command that starts a current worker, as the Connect panel shows it
 * (Pre-release channel — the only one that speaks this app's protocol).
 */
export function currentWorkerCommand(mode: WorkerExposureMode): string {
  return buildWorkerUvxCommand({ channel: "prerelease", mode });
}

/** The worker speaks an older protocol than this app: say so, and how to start a current one. */
export function workerTooOldMessage(opts: {
  workerProto: number | null;
  appProto: number;
  mode: WorkerExposureMode;
}): string {
  const which =
    opts.workerProto === null
      ? "an older sleap-connect (0.0.x)"
      : `an older sleap-connect (protocol v${opts.workerProto})`;
  return (
    `This worker runs ${which} that this version of SLEAP can't connect to (it needs protocol v${opts.appProto}). ` +
    "Stop the worker, then start it again with the Pre-release (0.4) command from the Connect panel: " +
    currentWorkerCommand(opts.mode)
  );
}

/** The worker speaks a newer protocol than this app: the app is what needs updating. */
export function workerTooNewMessage(opts: { workerProto: number | null; appProto: number }): string {
  const which =
    opts.workerProto === null
      ? "a newer sleap-connect"
      : `a newer sleap-connect (protocol v${opts.workerProto})`;
  return (
    `This worker runs ${which} than this version of SLEAP supports (protocol v${opts.appProto}). ` +
    "Update SLEAP to connect to it."
  );
}

// release/0.1: "proto.mismatch: worker requires protocol v2 (client supports v1..v1); ..."
const WORKER_REQUIRES_RE = /worker requires protocol v(\d+)/i;

export interface CloseContext {
  /** The protocol range this app offered in its hello. */
  protoMin: number;
  protoMax: number;
  /** How this connection reached the worker, so an upgrade command matches it. */
  mode: WorkerExposureMode;
  /** Text from the socket's last `onerror`, used when the close itself says nothing. */
  lastError?: string;
}

/**
 * The error a `WorkerClient` should fail with when its socket closes without
 * the client asking it to. Known worker refusals get their own wording (and
 * code, where one exists); any other reason is shown verbatim after the
 * generic message rather than dropped.
 */
export function describeWorkerClose(close: PeerCloseInfo, ctx: CloseContext): WorkerProtocolError {
  const reason = sanitizeCloseReason(close.reason);
  const code = close.code;
  const data = { closeCode: code, closeReason: reason };

  if (reason.toLowerCase().startsWith(PROTO_MISMATCH)) {
    const m = WORKER_REQUIRES_RE.exec(reason);
    const workerProto = m ? Number(m[1]) : null;
    // A bare "proto.mismatch" is what the protocol-1 0.0.x workers send; every
    // worker that names its version uses the longer form.
    let message: string;
    if (workerProto !== null && workerProto > ctx.protoMax) {
      message = workerTooNewMessage({ workerProto, appProto: ctx.protoMax });
    } else if (workerProto === null || workerProto < ctx.protoMin) {
      message = workerTooOldMessage({ workerProto, appProto: ctx.protoMin, mode: ctx.mode });
    } else {
      message =
        "This worker and this version of SLEAP don't speak a common protocol version. " +
        "Update both SLEAP and sleap-connect on the worker.";
    }
    return new WorkerProtocolError(CLIENT_PROTO_MISMATCH, `${message} (worker said: ${reason})`, data);
  }

  if (code === WORKER_UNTRUSTED || reason === AUTH_UNTRUSTED) {
    return new WorkerProtocolError(
      AUTH_UNTRUSTED,
      "This worker no longer trusts this device (it was unpaired on the worker). " +
        "Pair again with a new code from 'sleap-connect pair'.",
      data,
    );
  }

  if (code === WORKER_HANDSHAKE_TIMEOUT) {
    return new WorkerProtocolError(
      CLIENT_CLOSED,
      "The worker closed the connection because the handshake took too long. " +
        "Check the network between this computer and the worker, then try again." +
        (reason ? ` (worker said: ${reason})` : ""),
      data,
    );
  }

  if (code === WORKER_TOO_MANY_CONNECTIONS) {
    return new WorkerProtocolError(
      CLIENT_CLOSED,
      "The worker has too many open connections. Close other SLEAP windows or devices " +
        "connected to it, then try again." +
        (reason ? ` (worker said: ${reason})` : ""),
      data,
    );
  }

  if (code === WS_TOO_BIG) {
    return new WorkerProtocolError(
      CLIENT_CLOSED,
      `The worker refused a message that was too large${reason ? `: ${reason}` : "."}`,
      data,
    );
  }

  if (code === WS_PROTOCOL_ERROR && reason) {
    return new WorkerProtocolError(
      CLIENT_CLOSED,
      `The worker rejected this app's handshake: ${reason}. ` +
        "If this persists, make sure the worker and SLEAP are both up to date.",
      data,
    );
  }

  if (code === WS_GOING_AWAY && !reason) {
    return new WorkerProtocolError(CLIENT_CLOSED, "The worker shut down or restarted.", data);
  }

  if (reason) {
    const codeNote = code !== null ? ` (code ${code})` : "";
    return new WorkerProtocolError(
      CLIENT_CLOSED,
      `${GENERIC_CLOSE_MESSAGE} by the worker: ${reason}${codeNote}`,
      data,
    );
  }

  const lastError = sanitizeCloseReason(ctx.lastError);
  if (lastError) {
    return new WorkerProtocolError(CLIENT_CLOSED, `${GENERIC_CLOSE_MESSAGE}: ${lastError}`, data);
  }

  const silentCodes = [WS_NORMAL, WS_NO_STATUS, WS_ABNORMAL];
  if (code !== null && code !== 0 && !silentCodes.includes(code)) {
    return new WorkerProtocolError(CLIENT_CLOSED, `${GENERIC_CLOSE_MESSAGE} (code ${code})`, data);
  }
  return new WorkerProtocolError(CLIENT_CLOSED, GENERIC_CLOSE_MESSAGE, data);
}
