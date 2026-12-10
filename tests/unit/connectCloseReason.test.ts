/**
 * Why a worker connection closed: the close code/reason a sleap-connect
 * worker sends (`sleap_connect/protocol_v1/server.py`, release/0.1 and the
 * protocol-1 v0.0.8 on PyPI) must reach the user as an actionable message —
 * most importantly on a protocol-version mismatch, which the worker reports
 * by closing before it ever sends `hello`.
 */
import { describe, it, expect } from "../bun-test";
import "fake-indexeddb/auto";
import {
  describeWorkerClose,
  GENERIC_CLOSE_MESSAGE,
  MAX_CLOSE_REASON_CHARS,
  readPeerClose,
  sanitizeCloseReason,
  type CloseContext,
} from "@/lib/protocolV1/closeReason";
import { WorkerClient, type CloseInfo } from "@/lib/protocolV1/client";
import {
  AUTH_UNTRUSTED,
  CLIENT_CLOSED,
  CLIENT_PROTO_MISMATCH,
  WorkerProtocolError,
} from "@/lib/protocolV1/errors";
import {
  _resetClientIdentityCache,
  clearClientIdentity,
  getClientIdentity,
} from "@/lib/protocolV1/identity";
import {
  createTauriIrohSocket,
  encodeIrohDialUrl,
  type TauriIpc,
} from "@/lib/protocolV1/tauriIrohSocket";
import { buildWorkerUvxCommand, SLEAP_CONNECT_PRERELEASE_SPEC } from "@/lib/workerCommand";
import { FakeWorkerSocket } from "./protocolV1FakeWorkerSocket";

const LOCAL: CloseContext = { protoMin: 2, protoMax: 2, mode: "local" };

/** What the v0.0.8 worker (protocol 1) sends this app. */
const OLD_WORKER_REASON = "proto.mismatch";
/** What a release/0.1 worker sends a client whose range it doesn't cover (here: a future worker requiring v3). */
const NEWER_WORKER_REASON =
  "proto.mismatch: worker requires protocol v3 (client supports v2..v2); please upgrade sleap-app and sleap-connect";

async function rejection(promise: Promise<unknown>): Promise<WorkerProtocolError> {
  try {
    await promise;
  } catch (err) {
    return err as WorkerProtocolError;
  }
  throw new Error("expected promise to reject");
}

async function freshIdentity() {
  _resetClientIdentityCache();
  await clearClientIdentity();
  return getClientIdentity();
}

describe("sanitizeCloseReason", () => {
  it("removes control and bidi characters and collapses whitespace", () => {
    expect(sanitizeCloseReason("bad\u0000 frame\r\n\tnow ‮gnp.exe‬ ok")).toBe(
      "bad frame now gnp.exe ok",
    );
  });

  it("caps long reasons with an ellipsis", () => {
    const out = sanitizeCloseReason("x".repeat(1000));
    expect(Array.from(out).length).toBe(MAX_CLOSE_REASON_CHARS);
    expect(out.endsWith("…")).toBe(true);
  });

  it("returns empty text for anything that isn't a string", () => {
    expect(sanitizeCloseReason(undefined)).toBe("");
    expect(sanitizeCloseReason(42)).toBe("");
  });
});

describe("readPeerClose", () => {
  it("reads a CloseEvent-like object", () => {
    expect(readPeerClose({ code: 1002, reason: "proto.mismatch" })).toEqual({
      code: 1002,
      reason: "proto.mismatch",
    });
  });

  it("tolerates the iroh socket's nulls, Errors, strings and undefined", () => {
    expect(readPeerClose({ kind: "closed", code: null, reason: null })).toEqual({ code: null, reason: "" });
    expect(readPeerClose(new Error("dial failed"))).toEqual({ code: null, reason: "" });
    expect(readPeerClose("dial failed")).toEqual({ code: null, reason: "" });
    expect(readPeerClose(undefined)).toEqual({ code: null, reason: "" });
  });
});

describe("describeWorkerClose", () => {
  it("old worker (bare proto.mismatch, v0.0.8): worker is too old, with the Pre-release command", () => {
    const err = describeWorkerClose({ code: 1002, reason: OLD_WORKER_REASON }, LOCAL);
    expect(err.code).toBe(CLIENT_PROTO_MISMATCH);
    expect(err.message).toContain("older sleap-connect (0.0.x)");
    expect(err.message).toContain(buildWorkerUvxCommand({ channel: "prerelease", mode: "local" }));
    expect(err.message).toContain(SLEAP_CONNECT_PRERELEASE_SPEC);
    expect(err.message).toContain("worker said: proto.mismatch");
  });

  it("over iroh, the upgrade command keeps --remote", () => {
    const err = describeWorkerClose(
      { code: 1002, reason: OLD_WORKER_REASON },
      { ...LOCAL, mode: "remote" },
    );
    expect(err.message).toContain(buildWorkerUvxCommand({ channel: "prerelease", mode: "remote" }));
    expect(err.message).not.toContain("--local-only");
  });

  it("descriptive reason naming a newer protocol: update the app", () => {
    const err = describeWorkerClose({ code: 1002, reason: NEWER_WORKER_REASON }, LOCAL);
    expect(err.code).toBe(CLIENT_PROTO_MISMATCH);
    expect(err.message).toContain("newer sleap-connect (protocol v3)");
    expect(err.message).toContain("Update SLEAP");
    expect(err.message).not.toContain("uvx");
  });

  it("descriptive reason naming an older protocol: update the worker", () => {
    const err = describeWorkerClose(
      {
        code: 1002,
        reason:
          "proto.mismatch: worker requires protocol v1 (client supports v2..v2); please upgrade sleap-app and sleap-connect",
      },
      LOCAL,
    );
    expect(err.message).toContain("older sleap-connect (protocol v1)");
    expect(err.message).toContain(SLEAP_CONNECT_PRERELEASE_SPEC);
  });

  it("4001 auth.untrusted: the device was unpaired (keeps the code isUnpairedError matches)", () => {
    const err = describeWorkerClose({ code: 4001, reason: "auth.untrusted" }, LOCAL);
    expect(err.code).toBe(AUTH_UNTRUSTED);
    expect(err.message).toContain("Pair again");
  });

  it("4002 / 4008 / 1009 / 1001 get their own wording", () => {
    expect(describeWorkerClose({ code: 4002, reason: "hello timeout" }, LOCAL).message).toContain(
      "handshake took too long",
    );
    expect(
      describeWorkerClose({ code: 4008, reason: "too_many_connections" }, LOCAL).message,
    ).toContain("too many open connections");
    expect(
      describeWorkerClose({ code: 1009, reason: "hello frame exceeds 64 KiB limit" }, LOCAL).message,
    ).toBe("The worker refused a message that was too large: hello frame exceeds 64 KiB limit");
    expect(describeWorkerClose({ code: 1001, reason: "" }, LOCAL).message).toBe(
      "The worker shut down or restarted.",
    );
  });

  it("other 1002 handshake refusals show the worker's reason", () => {
    const err = describeWorkerClose({ code: 1002, reason: "invalid hello nonce" }, LOCAL);
    expect(err.code).toBe(CLIENT_CLOSED);
    expect(err.message).toContain("rejected this app's handshake: invalid hello nonce");
  });

  it("an unknown reason is shown verbatim (sanitised) next to the generic message", () => {
    const err = describeWorkerClose({ code: 4999, reason: "maintenance\nwindow" }, LOCAL);
    expect(err.code).toBe(CLIENT_CLOSED);
    expect(err.message).toBe(`${GENERIC_CLOSE_MESSAGE} by the worker: maintenance window (code 4999)`);
    expect(err.data).toEqual({ closeCode: 4999, closeReason: "maintenance window" });
  });

  it("no reason: the generic message, or the socket's last error when it had one", () => {
    expect(describeWorkerClose({ code: 1006, reason: "" }, LOCAL).message).toBe(GENERIC_CLOSE_MESSAGE);
    expect(describeWorkerClose({ code: null, reason: "" }, LOCAL).message).toBe(GENERIC_CLOSE_MESSAGE);
    expect(describeWorkerClose({ code: 1011, reason: "" }, LOCAL).message).toBe(
      `${GENERIC_CLOSE_MESSAGE} (code 1011)`,
    );
    expect(
      describeWorkerClose(
        { code: null, reason: "" },
        { ...LOCAL, lastError: "iroh connect failed: no route" },
      ).message,
    ).toBe(`${GENERIC_CLOSE_MESSAGE}: iroh connect failed: no route`);
  });
});

describe("WorkerClient onclose", () => {
  it("1002 'proto.mismatch' with no prior hello rejects connect() with the upgrade hint", async () => {
    const identity = await freshIdentity();
    const socket = new FakeWorkerSocket({
      refuseHelloWith: { code: 1002, reason: OLD_WORKER_REASON },
    });
    const client = new WorkerClient({
      url: "ws://127.0.0.1:9631",
      identity,
      createSocket: () => socket,
    });
    const closes: CloseInfo[] = [];
    client.onClose((info) => closes.push(info));

    const connecting = client.connect();
    socket.simulateOpen();
    const err = await rejection(connecting);

    expect(err).toBeInstanceOf(WorkerProtocolError);
    expect(err.code).toBe(CLIENT_PROTO_MISMATCH);
    expect(err.message).toContain("older sleap-connect");
    expect(err.message).toContain(buildWorkerUvxCommand({ channel: "prerelease", mode: "local" }));
    expect(client.state).toBe("closed");
    expect(closes).toHaveLength(1);
    expect(closes[0]!.intentional).toBe(false);
    expect(closes[0]!.error?.code).toBe(CLIENT_PROTO_MISMATCH);
  });

  it("a descriptive mismatch reason from a newer worker says to update the app", async () => {
    const identity = await freshIdentity();
    const socket = new FakeWorkerSocket({
      refuseHelloWith: { code: 1002, reason: NEWER_WORKER_REASON },
    });
    const client = new WorkerClient({
      url: "ws://127.0.0.1:9631",
      identity,
      createSocket: () => socket,
    });

    const connecting = client.connect();
    socket.simulateOpen();
    const err = await rejection(connecting);

    expect(err.code).toBe(CLIENT_PROTO_MISMATCH);
    expect(err.message).toContain("Update SLEAP to connect to it.");
  });

  it("an unknown reason after connecting reaches onClose verbatim", async () => {
    const identity = await freshIdentity();
    const socket = new FakeWorkerSocket();
    const client = new WorkerClient({
      url: "ws://127.0.0.1:9631",
      identity,
      createSocket: () => socket,
    });
    const connecting = client.connect();
    socket.simulateOpen();
    await connecting;

    const closes: CloseInfo[] = [];
    client.onClose((info) => closes.push(info));
    socket.closeFromWorker(4321, "rebooting for updates");

    expect(closes).toHaveLength(1);
    expect(closes[0]!.intentional).toBe(false);
    expect(closes[0]!.error?.code).toBe(CLIENT_CLOSED);
    expect(closes[0]!.error?.message).toBe(
      `${GENERIC_CLOSE_MESSAGE} by the worker: rebooting for updates (code 4321)`,
    );
  });

  it("a close with no code or reason still says 'Connection closed'", async () => {
    const identity = await freshIdentity();
    const socket = new FakeWorkerSocket();
    const client = new WorkerClient({
      url: "ws://127.0.0.1:9631",
      identity,
      createSocket: () => socket,
    });
    const connecting = client.connect();
    socket.simulateOpen();
    await connecting;

    const closes: CloseInfo[] = [];
    client.onClose((info) => closes.push(info));
    socket.onclose?.(undefined);

    expect(closes[0]!.error?.message).toBe(GENERIC_CLOSE_MESSAGE);
  });
});

describe("iroh transport", () => {
  /** Fake Tauri IPC whose channel the test drives, like `tauriIrohSocket.test.ts`'s. */
  function makeFakeIpc(onInvoke?: (cmd: string) => Promise<unknown>) {
    let channelOnMessage: ((payload: unknown) => void) | null = null;
    const ipc: TauriIpc = {
      invoke: async (cmd) => {
        if (onInvoke) return onInvoke(cmd);
        return cmd.endsWith("iroh_connect") ? 1 : undefined;
      },
      createChannel: () => ({
        get onmessage() {
          return channelOnMessage;
        },
        set onmessage(cb) {
          channelOnMessage = cb;
        },
      }),
    };
    return { ipc, emit: (payload: unknown) => channelOnMessage?.(payload) };
  }

  async function flush(ticks = 20): Promise<void> {
    for (let i = 0; i < ticks; i++) await Promise.resolve();
  }

  it("the worker's QUIC close code/reason (from iroh_client.rs) reaches the user, with --remote", async () => {
    const identity = await freshIdentity();
    const { ipc, emit } = makeFakeIpc();
    const client = new WorkerClient({
      url: encodeIrohDialUrl({ nodeId: "worker-node" }),
      identity,
      createSocket: createTauriIrohSocket(async () => ipc),
    });

    const connecting = client.connect();
    await flush();
    emit({ kind: "closed", code: 1002, reason: OLD_WORKER_REASON });
    const err = await rejection(connecting);

    expect(err.code).toBe(CLIENT_PROTO_MISMATCH);
    expect(err.message).toContain(buildWorkerUvxCommand({ channel: "prerelease", mode: "remote" }));
  });

  it("a failed iroh dial shows the dial error instead of a bare 'Connection closed'", async () => {
    const identity = await freshIdentity();
    const { ipc } = makeFakeIpc(async (cmd) => {
      if (cmd.endsWith("iroh_connect")) throw "iroh connect failed: no addressing information";
      return undefined;
    });
    const client = new WorkerClient({
      url: encodeIrohDialUrl({ nodeId: "worker-node" }),
      identity,
      createSocket: createTauriIrohSocket(async () => ipc),
    });

    const err = await rejection(client.connect());
    expect(err.code).toBe(CLIENT_CLOSED);
    expect(err.message).toBe(
      `${GENERIC_CLOSE_MESSAGE}: iroh connect failed: no addressing information`,
    );
  });
});
