/**
 * Local ("SSH tunnel (localhost)") pairing finds a worker that isn't on the
 * default port: a second worker on this computer can't take 9631, so `serve`
 * asks for `--port`, and SLEAP polls a few ports past 9631.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import "fake-indexeddb/auto";
import {
  LOCAL_POLL_EXTRA_PORTS,
  startPairInviteSession,
  type PairInviteAcceptedWorker,
} from "@/lib/protocolV1/pairInvite";
import { _resetClientIdentityCache, clearClientIdentity } from "@/lib/protocolV1/identity";
import { FakeWorkerSocket } from "./protocolV1FakeWorkerSocket";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await sleep(5);
  if (!predicate()) throw new Error("waitFor: condition not met in time");
}

/** A localhost where only `workerPort` has a worker; other ports refuse. */
function localhost(workerPort: number | null) {
  const probed: string[] = [];
  const createSocket = (url: string) => {
    probed.push(url);
    const socket = new FakeWorkerSocket({
      handleRequest: async (method) => {
        if (method === "pair.claim") return { result: {} };
        if (method === "worker.info") return { result: { worker_name: "second-gpu" } };
        return { error: { code: "proto.unknown_method", msg: method } };
      },
    });
    queueMicrotask(() =>
      url === `ws://127.0.0.1:${workerPort}` ? socket.simulateOpen() : socket.closeFromWorker(1006, ""),
    );
    return socket;
  };
  return { probed, createSocket };
}

describe("pairInvite: local polling past the default port", () => {
  beforeEach(async () => {
    _resetClientIdentityCache();
    await clearClientIdentity();
  });

  it("pairs with a worker started with --port 9633", async () => {
    const { probed, createSocket } = localhost(9633);
    const paired: PairInviteAcceptedWorker[] = [];
    const session = await startPairInviteSession({
      irohAvailable: false,
      pollIntervalMs: 20,
      onPaired: (w) => paired.push(w),
      createSocket,
    });
    session.armLocalPolling();
    await waitFor(() => paired.length === 1);
    await session.cancel();
    expect(paired[0]!.addrs).toEqual(["ws://127.0.0.1:9633"]);
    expect(paired[0]!.label).toBe("second-gpu");
    // The default port is tried first.
    expect(probed[0]).toBe("ws://127.0.0.1:9631");
  });

  it("tries the default port every tick and the others less often", async () => {
    const { probed, createSocket } = localhost(null);
    const session = await startPairInviteSession({
      irohAvailable: false,
      pollIntervalMs: 15,
      onPaired: () => {},
      createSocket,
    });
    session.armLocalPolling();
    await waitFor(() => probed.filter((u) => u.endsWith(":9631")).length >= 7);
    session.disarmLocalPolling();
    await session.cancel();
    const count = (port: number) => probed.filter((u) => u.endsWith(`:${port}`)).length;
    const lastExtra = 9631 + LOCAL_POLL_EXTRA_PORTS;
    expect(count(lastExtra)).toBeGreaterThan(0);
    expect(count(lastExtra + 1)).toBe(0);
    expect(count(9631)).toBeGreaterThanOrEqual(2 * count(lastExtra));
  });

  it("can be limited to given ports", async () => {
    const { probed, createSocket } = localhost(null);
    const session = await startPairInviteSession({
      irohAvailable: false,
      pollIntervalMs: 15,
      localPorts: [9631],
      onPaired: () => {},
      createSocket,
    });
    session.armLocalPolling();
    await waitFor(() => probed.length >= 3);
    await session.cancel();
    expect(new Set(probed)).toEqual(new Set(["ws://127.0.0.1:9631"]));
  });
});
