/**
 * `sleap2` invite sessions must survive a pairing approval that never
 * completes.
 *
 * Before this was fixed, approving an offer set `claimed = true` and stopped
 * the session's timers; if the `invite.accept` reply then failed to reach the
 * worker (the worker had given up waiting, or the network dropped), the Rust
 * listener reported an `error` event without an `offer_id` — or nothing at
 * all — and the session answered every later offer with
 * `invite.reject: invite already claimed` until the pairing form was closed
 * and reopened.
 *
 * These tests drive `startPairInviteSession` through a fake Tauri IPC (the
 * same shape `src-tauri/src/iroh_client.rs` emits) with real Ed25519
 * signatures on the worker side.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import "fake-indexeddb/auto";
import { decodePairInvite } from "@/lib/protocolV1/pairCode";
import {
  canonicalInviteOfferMessage,
  startPairInviteSession,
  type InviteIpc,
  type PairInviteAcceptedWorker,
  type PairInvitePendingOffer,
  type StartPairInviteOptions,
} from "@/lib/protocolV1/pairInvite";
import { _resetClientIdentityCache, clearClientIdentity } from "@/lib/protocolV1/identity";
import { FakeWorkerSocket } from "./protocolV1FakeWorkerSocket";
import { AUTH_PAIRING_EXPIRED } from "@/lib/protocolV1/errors";
import { FEATURE_PAIR_CHECK, pairCheckDigest } from "@/lib/protocolV1/client";

function bytesToB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function makeKeyPair() {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const nodeId = bytesToB64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  return { pair, nodeId };
}

async function signStr(privateKey: CryptoKey, message: string): Promise<string> {
  const sig = await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(message));
  return bytesToB64Url(new Uint8Array(sig));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await sleep(5);
  if (!predicate()) throw new Error("waitFor: condition not met in time");
}

type Reply = { offerId: number; body: Record<string, unknown> };

/**
 * A fake of the Rust invite listener's IPC surface. `failReplyFor` makes
 * `iroh_pair_invite_reply` reject for that offer, the way
 * `IrohPairInvites::reply` does once the offer's oneshot is gone.
 */
async function startHarness(extra: Partial<StartPairInviteOptions> = {}) {
  const appIroh = await makeKeyPair();
  let channel: { onmessage: ((payload: unknown) => void) | null } | null = null;
  const replies: Reply[] = [];
  const failReplyFor = new Map<number, string>();

  const ipc: InviteIpc = {
    invoke: async (cmd, args) => {
      if (cmd.endsWith("iroh_pair_invite_start")) {
        return { sessionId: 1, appIrohId: appIroh.nodeId, relayUrl: null, directAddrs: [] };
      }
      if (cmd.endsWith("iroh_pair_invite_reply")) {
        const offerId = args!.offerId as number;
        const failure = failReplyFor.get(offerId);
        if (failure) throw failure;
        replies.push({ offerId, body: JSON.parse(args!.replyJson as string) });
        return undefined;
      }
      return undefined;
    },
    createChannel: <T,>() => {
      const ch = { onmessage: null as ((payload: T) => void) | null };
      channel = ch as unknown as typeof channel;
      return ch;
    },
  };

  const paired: PairInviteAcceptedWorker[] = [];
  const offers: PairInvitePendingOffer[] = [];
  const closed: string[] = [];
  const errors: string[] = [];
  let expired = 0;

  const session = await startPairInviteSession({
    irohAvailable: true,
    getIpc: async () => ipc,
    onPaired: (w) => paired.push(w),
    onOffer: (o) => offers.push(o),
    onOfferClosed: (id) => closed.push(id),
    onError: (e) => errors.push(e),
    onExpired: () => {
      expired++;
    },
    ...extra,
  });
  const decoded = await decodePairInvite(session.inviteCode);

  const emit = (ev: unknown) => channel!.onmessage!(ev);

  /** Sign and deliver a valid v2 `invite.offer` from a fresh worker key. */
  const sendOffer = async (offerId: number, workerName: string) => {
    const worker = await makeKeyPair();
    const workerNonce = `nonce-${offerId}-abcdef`;
    const msg = canonicalInviteOfferMessage({
      secret: decoded.secret,
      appIrohId: appIroh.nodeId,
      workerNodeId: worker.nodeId,
      workerNonce,
      workerName,
      ephemeral: false,
      irohNodeId: worker.nodeId,
      irohRelayUrl: null,
      irohDirectAddrs: [],
      addrs: [],
    });
    emit({
      kind: "offer",
      offer_id: offerId,
      remote_node_id: worker.nodeId,
      payload: JSON.stringify({
        v: 2,
        type: "invite.offer",
        secret: decoded.secret,
        worker_node_id: worker.nodeId,
        worker_nonce: workerNonce,
        worker_sig: await signStr(worker.pair.privateKey, msg),
        worker_name: workerName,
        ephemeral: false,
        iroh: { node_id: worker.nodeId, relay_url: null, direct_addrs: [] },
        addrs: [],
      }),
    });
    return worker.nodeId;
  };

  const ackOk = (offerId: number) =>
    emit({ kind: "ack", offer_id: offerId, payload: JSON.stringify({ v: 2, type: "invite.ok" }) });

  const repliesFor = (offerId: number) => replies.filter((r) => r.offerId === offerId);

  return {
    session,
    emit,
    sendOffer,
    ackOk,
    replies,
    repliesFor,
    failReplyFor,
    paired,
    offers,
    closed,
    errors,
    expiredCount: () => expired,
  };
}

describe("pairInvite: a failed approval leaves the invite claimable", () => {
  beforeEach(async () => {
    _resetClientIdentityCache();
    await clearClientIdentity();
  });

  /** Approve offer 1, then prove a second worker's offer can still pair. */
  async function expectSecondWorkerCanPair(h: Awaited<ReturnType<typeof startHarness>>) {
    const nodeB = await h.sendOffer(2, "worker-b");
    await waitFor(() => h.offers.length === 2);
    expect(h.repliesFor(2)).toHaveLength(0); // surfaced for approval, not rejected
    await h.offers[1]!.approve();
    expect(h.repliesFor(2).map((r) => r.body.type)).toEqual(["invite.accept"]);
    h.ackOk(2);
    await waitFor(() => h.paired.length === 1);
    expect(h.paired[0]!.nodeId).toBe(nodeB);
  }

  it("recovers when the Rust listener reports an error (reply write failed) and no ack follows", async () => {
    const h = await startHarness({ ackWaitMs: 60 });
    await h.sendOffer(1, "worker-a");
    await waitFor(() => h.offers.length === 1);
    await h.offers[0]!.approve();
    expect(h.repliesFor(1).map((r) => r.body.type)).toEqual(["invite.accept"]);

    // `write_frame` failed in `iroh_client.rs`: an Error event with no offer_id.
    h.emit({ kind: "error", message: "Failed to write frame: connection lost" });

    await waitFor(() => h.errors.some((e) => /run the command on the worker again/i.test(e)));
    expect(h.closed).toContain("iroh-1");
    await expectSecondWorkerCanPair(h);
    await h.session.cancel();
  });

  it("recovers when the worker's ack never arrives at all", async () => {
    const h = await startHarness({ ackWaitMs: 60 });
    await h.sendOffer(1, "worker-a");
    await waitFor(() => h.offers.length === 1);
    await h.offers[0]!.approve();

    await waitFor(() => h.errors.some((e) => /run the command on the worker again/i.test(e)));
    await expectSecondWorkerCanPair(h);
    await h.session.cancel();
  });

  it("recovers when sending invite.accept itself fails, and reports why", async () => {
    const h = await startHarness({ ackWaitMs: 60_000 });
    h.failReplyFor.set(1, "Pairing offer already completed or timed out");
    await h.sendOffer(1, "worker-a");
    await waitFor(() => h.offers.length === 1);
    await h.offers[0]!.approve();

    expect(h.errors.some((e) => /run the command on the worker again/i.test(e))).toBe(true);
    expect(h.errors.some((e) => /already completed or timed out/.test(e))).toBe(true);
    expect(h.closed).toContain("iroh-1");
    // No ack timer needed: recovery is immediate.
    await expectSecondWorkerCanPair(h);
    await h.session.cancel();
  });

  it("recovers when the worker closes the stream instead of acking", async () => {
    const h = await startHarness({ ackWaitMs: 60_000 });
    await h.sendOffer(1, "worker-a");
    await waitFor(() => h.offers.length === 1);
    await h.offers[0]!.approve();
    h.emit({ kind: "closed", offer_id: 1 });
    await waitFor(() => h.errors.some((e) => /run the command on the worker again/i.test(e)));
    await expectSecondWorkerCanPair(h);
    await h.session.cancel();
  });

  it("ignores a late invite.ok for an approval it already gave up on", async () => {
    const h = await startHarness({ ackWaitMs: 40 });
    await h.sendOffer(1, "worker-a");
    await waitFor(() => h.offers.length === 1);
    await h.offers[0]!.approve();
    await waitFor(() => h.errors.some((e) => /run the command on the worker again/i.test(e)));

    h.ackOk(1); // too late: the UI no longer shows worker-a
    await sleep(20);
    expect(h.paired).toHaveLength(0);

    // ...and it does not consume the invite either.
    await expectSecondWorkerCanPair(h);
    await h.session.cancel();
  });

  it("holds an offer that arrives while an approval awaits its ack, then surfaces it if that approval fails", async () => {
    const h = await startHarness({ ackWaitMs: 60_000 });
    await h.sendOffer(1, "worker-a");
    await waitFor(() => h.offers.length === 1);
    await h.offers[0]!.approve();

    // The user re-runs the command while worker-a's ack is still pending.
    await h.sendOffer(2, "worker-b");
    await sleep(30);
    expect(h.repliesFor(2)).toHaveLength(0); // not rejected as "already claimed"
    expect(h.offers).toHaveLength(1); // not surfaced while a claim is in flight

    h.emit({ kind: "closed", offer_id: 1 });
    await waitFor(() => h.offers.length === 2);
    await h.offers[1]!.approve();
    h.ackOk(2);
    await waitFor(() => h.paired.length === 1);
    expect(h.paired[0]!.label).toBe("worker-b");
    // However long verification took, offer 2 was only ever accepted, never rejected.
    expect(h.repliesFor(2).map((r) => r.body.type)).toEqual(["invite.accept"]);
    await h.session.cancel();
  });

  it("rejects a held offer once the in-flight approval succeeds (single use)", async () => {
    const h = await startHarness({ ackWaitMs: 60_000 });
    await h.sendOffer(1, "worker-a");
    await waitFor(() => h.offers.length === 1);
    await h.offers[0]!.approve();
    await h.sendOffer(2, "worker-b");
    await sleep(30);
    h.ackOk(1);
    await waitFor(() => h.repliesFor(2).length === 1);
    await sleep(20);
    expect(h.repliesFor(2).map((r) => r.body.type)).toEqual(["invite.reject"]);
    expect(h.paired.map((w) => w.label)).toEqual(["worker-a"]);
    expect(h.offers).toHaveLength(1);
    await h.session.cancel();
  });

  it("never accepts two surfaced offers, even when both are approved at once", async () => {
    const h = await startHarness({ ackWaitMs: 60_000 });
    await h.sendOffer(1, "worker-a");
    await h.sendOffer(2, "worker-b");
    await waitFor(() => h.offers.length === 2);

    const approvals = Promise.all([h.offers[0]!.approve(), h.offers[1]!.approve()]);
    await waitFor(() => h.replies.length === 1);
    expect(h.replies[0]!.body.type).toBe("invite.accept");
    const first = h.replies[0]!.offerId;
    const second = first === 1 ? 2 : 1;
    await sleep(30);
    expect(h.repliesFor(second)).toHaveLength(0); // held, not accepted

    h.ackOk(first);
    await approvals;
    expect(h.repliesFor(second).map((r) => r.body.type)).toEqual(["invite.reject"]);
    expect(h.paired).toHaveLength(1);
    await h.session.cancel();
  });

  it("lets the second approval through when the first one fails", async () => {
    const h = await startHarness({ ackWaitMs: 60_000 });
    await h.sendOffer(1, "worker-a");
    await h.sendOffer(2, "worker-b");
    await waitFor(() => h.offers.length === 2);

    void h.offers[0]!.approve();
    await waitFor(() => h.repliesFor(1).length === 1);
    const second = h.offers[1]!.approve();
    await sleep(20);
    expect(h.repliesFor(2)).toHaveLength(0);

    h.emit({ kind: "closed", offer_id: 1 }); // worker-a went away before acking
    await second;
    expect(h.repliesFor(2).map((r) => r.body.type)).toEqual(["invite.accept"]);
    h.ackOk(2);
    await waitFor(() => h.paired.length === 1);
    expect(h.paired[0]!.label).toBe("worker-b");
    await h.session.cancel();
  });

  it("tells the user when a worker stops waiting before they approve", async () => {
    const h = await startHarness();
    await h.sendOffer(1, "worker-a");
    await waitFor(() => h.offers.length === 1);
    // Rust's INVITE_REPLY_TIMEOUT elapsed (or the worker hung up) while the card was shown.
    h.emit({ kind: "closed", offer_id: 1 });
    expect(h.closed).toEqual(["iroh-1"]);
    expect(h.errors.some((e) => /run the command on the worker again/i.test(e))).toBe(true);
    await expectSecondWorkerCanPair(h);
    await h.session.cancel();
  });

  it("expires instead of reopening when the failed approval outlived the invite", async () => {
    // An injected clock, not a short real TTL: with `ttlSecs: 1` the invite's
    // real life is 0–1 s (expiresAt is floored), which a slow runner can miss.
    let clockMs = Date.now();
    const h = await startHarness({ ttlSecs: 3600, ackWaitMs: 60_000, now: () => clockMs });
    await h.sendOffer(1, "worker-a");
    await waitFor(() => h.offers.length === 1);
    await h.offers[0]!.approve();
    expect(h.replies.map((r) => r.body.type)).toEqual(["invite.accept"]);

    clockMs += 3601 * 1000; // the TTL runs out while the approval awaits its ack
    h.emit({ kind: "closed", offer_id: 1 }); // ...and then the approval fails
    expect(h.expiredCount()).toBe(1);
    // The code no longer works, so the user is not told to re-run it.
    expect(h.errors.some((e) => /run the command on the worker again/i.test(e))).toBe(false);

    // The listener is torn down: nothing more is surfaced or accepted.
    await h.sendOffer(2, "worker-b");
    await sleep(30);
    expect(h.offers).toHaveLength(1);
    expect(h.replies.map((r) => r.body.type)).toEqual(["invite.accept"]);
    await h.session.cancel();
  });
});

describe("pairInvite: local WebSocket claim", () => {
  beforeEach(async () => {
    _resetClientIdentityCache();
    await clearClientIdentity();
  });

  it("after a worker turns out not to hold the code, stops asking until SLEAP's code is copied again", async () => {
    let claimAttempts = 0;
    const offers: PairInvitePendingOffer[] = [];
    const errors: string[] = [];
    const paired: PairInviteAcceptedWorker[] = [];

    const session = await startPairInviteSession({
      irohAvailable: false,
      pollIntervalMs: 20,
      onPaired: (w) => paired.push(w),
      onOffer: (o) => offers.push(o),
      onError: (e) => errors.push(e),
      createSocket: () => {
        const socket = new FakeWorkerSocket({
          handleRequest: async (method) => {
            if (method === "pair.claim") {
              claimAttempts++;
              return claimAttempts === 1
                ? { error: { code: AUTH_PAIRING_EXPIRED, msg: "Pairing secret is invalid or already used" } }
                : { result: {} };
            }
            if (method === "worker.info") return { result: { worker_name: "local-gpu" } };
            return { error: { code: "proto.unknown_method", msg: method } };
          },
        });
        queueMicrotask(() => socket.simulateOpen());
        return socket;
      },
    });
    session.armLocalPolling();

    await waitFor(() => offers.length === 1, 10_000);
    await expect(offers[0]!.approve()).rejects.toThrow();
    expect(errors.some((e) => /doesn't have SLEAP's code/.test(e))).toBe(true);

    // The same worker is not offered again on later polls (no card loop)...
    await sleep(150);
    expect(offers).toHaveLength(1);

    // ...until SLEAP's code is copied again (re-arming), e.g. to give it to the worker.
    session.armLocalPolling();
    await waitFor(() => offers.length === 2, 10_000);
    await offers[1]!.approve();
    expect(paired).toHaveLength(1);
    await session.cancel();
    expect(paired[0]!.transport).toBe("ws");
  });

  it("keeps offering a worker after a claim fails for another reason", async () => {
    let claimAttempts = 0;
    const offers: PairInvitePendingOffer[] = [];
    const session = await startPairInviteSession({
      irohAvailable: false,
      pollIntervalMs: 20,
      onPaired: () => {},
      onOffer: (o) => offers.push(o),
      onError: () => {},
      createSocket: () => {
        const socket = new FakeWorkerSocket({
          handleRequest: async (method) => {
            if (method === "pair.claim") {
              claimAttempts++;
              return { error: { code: "internal", msg: "disk full" } };
            }
            return { error: { code: "proto.unknown_method", msg: method } };
          },
        });
        queueMicrotask(() => socket.simulateOpen());
        return socket;
      },
    });
    session.armLocalPolling();
    await waitFor(() => offers.length === 1, 10_000);
    await expect(offers[0]!.approve()).rejects.toThrow();
    await waitFor(() => offers.length === 2, 10_000);
    expect(claimAttempts).toBe(1);
    await session.cancel();
  });

  it("never asks to approve a worker SLEAP is already paired with", async () => {
    // A paired worker listening on 9631 doesn't hold this invite: approving it
    // could only fail, and the next poll would ask again (a card loop).
    const offers: PairInvitePendingOffer[] = [];
    const asked: string[] = [];
    let claims = 0;

    const session = await startPairInviteSession({
      irohAvailable: false,
      pollIntervalMs: 20,
      onPaired: () => {},
      onOffer: (o) => offers.push(o),
      isKnownWorker: (nodeId) => {
        asked.push(nodeId);
        return true;
      },
      createSocket: () => {
        const socket = new FakeWorkerSocket({
          handleRequest: async (method) => {
            if (method === "pair.claim") claims++;
            return { error: { code: "proto.unknown_method", msg: method } };
          },
        });
        queueMicrotask(() => socket.simulateOpen());
        return socket;
      },
    });
    session.armLocalPolling();

    await waitFor(() => asked.length >= 3, 10_000);
    await session.cancel();
    expect(offers).toHaveLength(0);
    expect(claims).toBe(0);
  });

  describe("a worker that answers pair.check", () => {
    /**
     * A local worker announcing `pair_check`. It holds SLEAP's code only once
     * `holdsCode()` says so (the code was pasted at its prompt), and answers
     * the check the way sleap-connect does: by the nonce-bound digest.
     */
    function checkingWorker(opts: {
      secret: () => string;
      holdsCode: () => boolean;
      checks: string[];
      claims: string[];
      checkError?: () => { code: string; msg: string } | null;
    }) {
      return () => {
        const socket = new FakeWorkerSocket({
          features: [FEATURE_PAIR_CHECK],
          handleRequest: async (method, params) => {
            if (method === "pair.check") {
              opts.checks.push(String(params.secret_hash));
              const err = opts.checkError?.();
              if (err) return { error: err };
              const want = await pairCheckDigest(socket.workerNonce, opts.secret());
              return { result: { pending: opts.holdsCode() && params.secret_hash === want } };
            }
            if (method === "pair.claim") {
              opts.claims.push(String(params.secret));
              return opts.holdsCode()
                ? { result: {} }
                : { error: { code: AUTH_PAIRING_EXPIRED, msg: "Pairing secret is invalid or already used" } };
            }
            if (method === "worker.info") return { result: { worker_name: "local-gpu" } };
            return { error: { code: "proto.unknown_method", msg: method } };
          },
        });
        queueMicrotask(() => socket.simulateOpen());
        return socket;
      };
    }

    it("never offers it until it holds SLEAP's code, then offers it and pairs", async () => {
      let secret = "";
      let holds = false;
      const checks: string[] = [];
      const claims: string[] = [];
      const offers: PairInvitePendingOffer[] = [];
      const paired: PairInviteAcceptedWorker[] = [];
      const errors: string[] = [];
      const session = await startPairInviteSession({
        irohAvailable: false,
        pollIntervalMs: 20,
        onPaired: (w) => paired.push(w),
        onOffer: (o) => offers.push(o),
        onError: (e) => errors.push(e),
        createSocket: checkingWorker({
          secret: () => secret,
          holdsCode: () => holds,
          checks,
          claims,
        }),
      });
      secret = (await decodePairInvite(session.inviteCode)).secret;
      session.armLocalPolling();

      // Several polls ask; none shows a card or spends a claim.
      await waitFor(() => checks.length >= 4, 10_000);
      expect(offers).toHaveLength(0);
      expect(claims).toHaveLength(0);
      expect(errors).toHaveLength(0);
      expect(checks.some((c) => c.includes(secret))).toBe(false);

      // The user pastes SLEAP's code at the worker's prompt.
      holds = true;
      await waitFor(() => offers.length === 1, 10_000);
      await offers[0]!.approve();
      expect(paired).toHaveLength(1);
      expect(paired[0]!.transport).toBe("ws");
      expect(claims).toEqual([secret]);
      await session.cancel();
    });

    it("shows no card when the check fails (e.g. rate limited) and keeps polling", async () => {
      let secret = "";
      let failing = true;
      const checks: string[] = [];
      const claims: string[] = [];
      const offers: PairInvitePendingOffer[] = [];
      const session = await startPairInviteSession({
        irohAvailable: false,
        pollIntervalMs: 20,
        onPaired: () => {},
        onOffer: (o) => offers.push(o),
        createSocket: checkingWorker({
          secret: () => secret,
          holdsCode: () => true,
          checks,
          claims,
          checkError: () =>
            failing ? { code: "auth.rate_limited", msg: "Too many pairing checks" } : null,
        }),
      });
      secret = (await decodePairInvite(session.inviteCode)).secret;
      session.armLocalPolling();

      await waitFor(() => checks.length >= 3, 10_000);
      expect(offers).toHaveLength(0);
      failing = false;
      await waitFor(() => offers.length === 1, 10_000);
      expect(claims).toHaveLength(0);
      await session.cancel();
    });

    it("an older worker (no pair_check) is still offered without being asked", async () => {
      const offers: PairInvitePendingOffer[] = [];
      const methods: string[] = [];
      const session = await startPairInviteSession({
        irohAvailable: false,
        pollIntervalMs: 20,
        onPaired: () => {},
        onOffer: (o) => offers.push(o),
        createSocket: () => {
          const socket = new FakeWorkerSocket({
            handleRequest: async (method) => {
              methods.push(method);
              return { error: { code: "proto.unknown_method", msg: method } };
            },
          });
          queueMicrotask(() => socket.simulateOpen());
          return socket;
        },
      });
      session.armLocalPolling();
      await waitFor(() => offers.length === 1, 10_000);
      expect(methods).not.toContain("pair.check");
      await session.cancel();
    });
  });
});
