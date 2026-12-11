/**
 * Wave 1 Track B comprehensive unit tests covering:
 * - Protocol v2 `RELAY_TABLE` (Lightsail US/EU) & HTTPS relay validation
 * - Protocol v2 `pairInvite` canonical signed offers, QUIC `remote_node_id`
 *   binding, v1 rejection, and 1-click approve/decline flow
 * - `tauriIrohBlob` chunkSize/length validation & `chunkHashesSha256` commitment
 * - `sanitizeWandbUrl` XSS/phishing protection
 * - `relayGuard` (5 MB soft / 50 MB hard / 4s hole-punch grace)
 * - `workerBadges` & idle background worker nudge
 * - `forgetWorkerWithConfirm` 3-way "Stop worker & forget" when `remoteStopAllowed`
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import "fake-indexeddb/auto";
import {
  decodePairInvite,
  encodePairInvite,
  PairCodeError,
  RELAY_TABLE,
} from "@/lib/protocolV1/pairCode";
import {
  canonicalInviteAcceptPayload,
  canonicalInviteOfferMessage,
  startPairInviteSession,
  type InviteIpc,
  type PairInviteAcceptedWorker,
  type PairInvitePendingOffer,
} from "@/lib/protocolV1/pairInvite";
import {
  _resetClientIdentityCache,
  clearClientIdentity,
  getClientIdentity,
} from "@/lib/protocolV1/identity";
import { createTauriIrohBlobRangeSource, type TauriBlobIpc } from "@/lib/protocolV1/tauriIrohBlob";
import { BLOB_HASH_MISMATCH, WorkerProtocolError } from "@/lib/protocolV1/errors";
import { parseJobTelemetry, sanitizeWandbUrl } from "@/lib/protocolV1/jobTelemetry";
import {
  evaluateRelayTransferGuard,
  HOLE_PUNCH_GRACE_MS,
  RELAY_BULK_HARD_LIMIT_BYTES,
  RELAY_BULK_SOFT_LIMIT_BYTES,
} from "@/lib/protocolV1/relayGuard";
import {
  isIdleBackgroundNudgeDue,
  workerExposureBadge,
  workerLifecycleBadge,
} from "@/components/connect/workerBadges";
import { forgetWorkerWithConfirm } from "@/components/connect/forgetWorker";
import { useConnectStore } from "@/stores/connectStore";
import { useChoiceStore } from "@/stores/choiceStore";
import type { WorkerInfo } from "@/lib/protocolV1/client";
import { buildPairCode, fakeBytes } from "./buildPairCode";
import { decodePairCode } from "@/lib/protocolV1/pairCode";

function bytesToB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64UrlToBytes(b64: string): Uint8Array {
  const std = b64.replace(/-/g, "+").replace(/_/g, "/");
  const padded = std + "=".repeat((4 - (std.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("RELAY_TABLE Lightsail entries & HTTPS validation", () => {
  it("appends Lightsail US (index 4) and EU (index 5) relays to RELAY_TABLE", async () => {
    expect(RELAY_TABLE[4]).toBe("https://us.relay.sleap.ai/");
    expect(RELAY_TABLE[5]).toBe("https://eu.relay.sleap.ai/");

    const usInvite = {
      secret: bytesToB64Url(fakeBytes(16, 7)),
      expires_at: 1800000000,
      app_iroh_id: bytesToB64Url(fakeBytes(32, 3)),
      relay_url: "https://us.relay.sleap.ai/",
      ws_port: 9631,
    };
    const encoded = await encodePairInvite(usInvite);
    expect(await decodePairInvite(encoded)).toEqual(usInvite);

    const euCode = await buildPairCode({
      nodeId: fakeBytes(32, 1),
      secret: fakeBytes(16, 2),
      expiresAt: 1800000000,
      relay: { index: 6 }, // 1-based tag for RELAY_TABLE[5]
    });
    const decoded = await decodePairCode(euCode);
    expect(decoded.iroh?.relay_url).toBe("https://eu.relay.sleap.ai/");
  });

  it("rejects non-HTTPS custom relay URLs in pairing codes", async () => {
    const insecureCode = await buildPairCode({
      nodeId: fakeBytes(32, 1),
      secret: fakeBytes(16, 2),
      expiresAt: 1800000000,
      relay: { url: "http://evil.example.org/" },
      version: 1, // The current encoder refuses to make one; an old sleap1 code can carry it.
    });
    await expect(decodePairCode(insecureCode)).rejects.toThrow(PairCodeError);
  });
});

describe("protocol v2 pairInvite verification & 1-click approval", () => {
  beforeEach(async () => {
    _resetClientIdentityCache();
    await clearClientIdentity();
  });

  async function makeKeyPair() {
    const pair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const nodeId = bytesToB64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    return { pair, nodeId };
  }

  async function signStr(privateKey: CryptoKey, message: string): Promise<string> {
    const sig = await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(message));
    return bytesToB64Url(new Uint8Array(sig));
  }

  it("verifies v2 canonical offer + remote_node_id, pauses for approval, and signs v2 invite.accept", async () => {
    const worker = await makeKeyPair();
    const appIroh = await makeKeyPair();

    let emitEvent: ((ev: unknown) => void) | null = null;
    const replies: Array<Record<string, unknown>> = [];
    const ipc: InviteIpc = {
      invoke: async (cmd, args) => {
        if (cmd.endsWith("iroh_pair_invite_start")) {
          return {
            sessionId: 1,
            appIrohId: appIroh.nodeId,
            relayUrl: "https://us.relay.sleap.ai/",
            directAddrs: [],
          };
        }
        if (cmd.endsWith("iroh_pair_invite_reply")) {
          replies.push(JSON.parse(args!.replyJson as string) as Record<string, unknown>);
          return undefined;
        }
        return undefined;
      },
      createChannel: <T,>() => {
        const ch = { onmessage: null as ((payload: T) => void) | null };
        queueMicrotask(() => {
          emitEvent = (ev) => ch.onmessage?.(ev as T);
        });
        return ch;
      },
    };

    const paired: PairInviteAcceptedWorker[] = [];
    const offers: PairInvitePendingOffer[] = [];
    const errors: string[] = [];

    const session = await startPairInviteSession({
      irohAvailable: true,
      getIpc: async () => ipc,
      onPaired: (w) => paired.push(w),
      onOffer: (o) => offers.push(o),
      onError: (e) => errors.push(e),
    });
    const decoded = await decodePairInvite(session.inviteCode);
    await Promise.resolve();

    const workerNonce = "wnonce-abc123";
    const canonicalMsg = canonicalInviteOfferMessage({
      secret: decoded.secret,
      appIrohId: appIroh.nodeId,
      workerNodeId: worker.nodeId,
      workerNonce,
      workerName: "lab-rtx4090",
      ephemeral: false,
      irohNodeId: worker.nodeId,
      irohRelayUrl: "https://us.relay.sleap.ai/",
      irohDirectAddrs: ["192.168.1.10:5000", "10.0.0.2:5000"],
      addrs: ["ws://127.0.0.1:9631"],
    });
    const workerSig = await signStr(worker.pair.privateKey, canonicalMsg);

    const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    // 1. Mismatched remote_node_id MUST be rejected even with a valid signature!
    emitEvent!({
      kind: "offer",
      offer_id: 10,
      remote_node_id: "spoofed-peer-id",
      payload: JSON.stringify({
        v: 2,
        type: "invite.offer",
        secret: decoded.secret,
        worker_node_id: worker.nodeId,
        worker_nonce: workerNonce,
        worker_sig: workerSig,
        worker_name: "lab-rtx4090",
        ephemeral: false,
        iroh: {
          node_id: worker.nodeId,
          relay_url: "https://us.relay.sleap.ai/",
          direct_addrs: ["10.0.0.2:5000", "192.168.1.10:5000"],
        },
        addrs: ["ws://127.0.0.1:9631"],
      }),
    });
    await waitFor(() => replies.length >= 1);
    expect(offers).toHaveLength(0);
    expect(replies[0]).toMatchObject({ v: 2, type: "invite.reject", reason: "worker identity mismatch" });

    // 2. Legacy v1 offer MUST be rejected with upgrade prompt.
    emitEvent!({
      kind: "offer",
      offer_id: 11,
      remote_node_id: worker.nodeId,
      payload: JSON.stringify({ v: 1, type: "invite.offer", secret: decoded.secret }),
    });
    await waitFor(() => replies.length >= 2);
    expect(replies[1]).toMatchObject({ v: 2, type: "invite.reject" });
    expect(errors.some((e) => /expected v2/i.test(e))).toBe(true);

    // 3. Valid v2 offer with matching remote_node_id pauses at onOffer (NO silent auto-accept!).
    emitEvent!({
      kind: "offer",
      offer_id: 12,
      remote_node_id: worker.nodeId,
      payload: JSON.stringify({
        v: 2,
        type: "invite.offer",
        secret: decoded.secret,
        worker_node_id: worker.nodeId,
        worker_nonce: workerNonce,
        worker_sig: workerSig,
        worker_name: "lab-rtx4090",
        ephemeral: false,
        iroh: {
          node_id: worker.nodeId,
          relay_url: "https://us.relay.sleap.ai/",
          direct_addrs: ["10.0.0.2:5000", "192.168.1.10:5000"],
        },
        addrs: ["ws://127.0.0.1:9631"],
        worker_info: { gpu_model: "RTX 4090", gpu_memory_mb: 24576, gpu_count: 1 },
      }),
    });
    await waitFor(() => offers.length >= 1);
    expect(offers).toHaveLength(1);
    expect(replies).toHaveLength(2); // still NOT accepted yet!
    expect(offers[0]!.workerName).toBe("lab-rtx4090");
    expect(offers[0]!.gpuSummary).toBe("RTX 4090 · 24 GB");
    expect(offers[0]!.transport).toBe("iroh");

    // 4. Approving signs v2 invite.accept cleanly verifiable against client's pubkey!
    await offers[0]!.approve();
    expect(replies).toHaveLength(3);
    const accept = replies[2]!;
    expect(accept.v).toBe(2);
    expect(accept.type).toBe("invite.accept");

    const clientId = await getClientIdentity();
    expect(accept.client_node_id).toBe(clientId.nodeId);
    const expectedAcceptMsg =
      "sleap-connect:v2:invite-accept:" +
      canonicalInviteAcceptPayload({
        secret: decoded.secret,
        workerNonce,
        workerNodeId: worker.nodeId,
        clientNodeId: clientId.nodeId,
      });
    const clientPub = await crypto.subtle.importKey(
      "raw",
      b64UrlToBytes(clientId.nodeId) as BufferSource,
      "Ed25519",
      false,
      ["verify"],
    );
    const acceptSigValid = await crypto.subtle.verify(
      "Ed25519",
      clientPub,
      b64UrlToBytes(accept.client_sig as string) as BufferSource,
      new TextEncoder().encode(expectedAcceptMsg),
    );
    expect(acceptSigValid).toBe(true);

    // 5. Worker ack completes pairing.
    emitEvent!({ kind: "ack", offer_id: 12, payload: JSON.stringify({ v: 2, type: "invite.ok" }) });
    await new Promise((r) => setTimeout(r, 20));
    expect(paired).toHaveLength(1);
    expect(paired[0]!.nodeId).toBe(worker.nodeId);

    await session.cancel();
  });
});

describe("tauriIrohBlob integrity checks", () => {
  const bytes = new TextEncoder().encode("abcdefgh"); // 8 bytes, 2 chunks of 4

  it("validates chunkSize > 0, chunkHashes.length, and chunkHashesSha256 commitment", async () => {
    const h0 = await sha256Hex(bytes.subarray(0, 4));
    const h1 = await sha256Hex(bytes.subarray(4, 8));
    const commitment = await sha256Hex(new TextEncoder().encode(`${h0},${h1}`));

    const makeIpc = (openResp: unknown): TauriBlobIpc => ({
      invoke: async (cmd, args) => {
        if (cmd.endsWith("iroh_blob_open")) return openResp;
        if (cmd.endsWith("iroh_blob_read_range")) {
          const offset = args!.offset as number;
          const length = args!.length as number;
          return bytes.subarray(offset, offset + length);
        }
        return undefined;
      },
    });

    // Valid commitment succeeds.
    const ok = createTauriIrohBlobRangeSource(
      1,
      "a".repeat(64),
      bytes.length,
      async () => makeIpc({ size: 8, chunkSize: 4, chunkHashes: [h0, h1] }),
      { chunkHashesSha256: commitment },
    );
    expect(new TextDecoder().decode(await ok.source.readRange(0, 8))).toBe("abcdefgh");

    // Wrong commitment fails closed with BLOB_HASH_MISMATCH before any range read.
    const badCommit = createTauriIrohBlobRangeSource(
      1,
      "a".repeat(64),
      bytes.length,
      async () => makeIpc({ size: 8, chunkSize: 4, chunkHashes: [h0, h1] }),
      { chunkHashesSha256: "f".repeat(64) },
    );
    await expect(badCommit.source.readRange(0, 4)).rejects.toThrow(WorkerProtocolError);

    // chunkSize === 0 fails closed.
    const zeroChunk = createTauriIrohBlobRangeSource(
      1,
      "a".repeat(64),
      bytes.length,
      async () => makeIpc({ size: 8, chunkSize: 0, chunkHashes: [] }),
    );
    await expect(zeroChunk.source.readRange(0, 4)).rejects.toMatchObject({
      code: BLOB_HASH_MISMATCH,
    });
  });
});

describe("sanitizeWandbUrl XSS & phishing guard", () => {
  it("allows only https://wandb.ai and https://*.wandb.ai", () => {
    expect(sanitizeWandbUrl("https://wandb.ai/team/proj/runs/abc123")).toBe(
      "https://wandb.ai/team/proj/runs/abc123",
    );
    expect(sanitizeWandbUrl("https://app.wandb.ai/team/proj/runs/abc123")).toBe(
      "https://app.wandb.ai/team/proj/runs/abc123",
    );
  });

  it("rejects javascript:, http://, credentials, and phishing lookalike domains", () => {
    for (const bad of [
      "javascript:alert(1)",
      "http://wandb.ai/team/proj",
      "https://evil-wandb.ai/phish",
      "https://wandb.ai.evil.com/phish",
      "https://user:pass@wandb.ai/team/proj",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "",
      null,
    ]) {
      expect(sanitizeWandbUrl(bad)).toBeNull();
    }

    const telemetry = parseJobTelemetry({
      topic: "job.metric",
      data: { wandb_url: "javascript:alert(1)", epoch: 1 },
    });
    expect(telemetry).toMatchObject({ kind: "metric", wandbUrl: null });
  });
});

describe("evaluateRelayTransferGuard", () => {
  const basePath = {
    path: "relayed" as const,
    rttMs: 90,
    relayUrl: "https://us.relay.sleap.ai/",
    connectedAt: 1_000,
    updatedAt: 1_500,
  };

  it("allows direct P2P, WS, within hole-punch grace, and transfers <= 5 MB", () => {
    expect(
      evaluateRelayTransferGuard({
        route: "ws",
        pathInfo: basePath,
        bytes: 100 * 1024 * 1024,
        now: 10_000,
      }).kind,
    ).toBe("allow");

    expect(
      evaluateRelayTransferGuard({
        route: "iroh",
        pathInfo: { ...basePath, path: "direct" },
        bytes: 100 * 1024 * 1024,
        now: 10_000,
      }).kind,
    ).toBe("allow");

    // Within 4s hole-punch grace window.
    expect(
      evaluateRelayTransferGuard({
        route: "iroh",
        pathInfo: basePath,
        bytes: 20 * 1024 * 1024,
        now: basePath.connectedAt + HOLE_PUNCH_GRACE_MS - 1,
      }).kind,
    ).toBe("allow");

    // <= 5 MB on settled relay.
    expect(
      evaluateRelayTransferGuard({
        route: "iroh",
        pathInfo: basePath,
        bytes: RELAY_BULK_SOFT_LIMIT_BYTES,
        now: 10_000,
      }).kind,
    ).toBe("allow");
  });

  it("blocks > 5 MB with slow override up to 50 MB and hard-blocks > 50 MB", () => {
    const soft = evaluateRelayTransferGuard({
      route: "iroh",
      pathInfo: basePath,
      bytes: RELAY_BULK_SOFT_LIMIT_BYTES + 1,
      now: 10_000,
    });
    expect(soft.kind).toBe("warn-overridable");
    if (soft.kind === "warn-overridable") {
      expect(soft.relayHost).toBe("us.relay.sleap.ai");
      expect(soft.estimatedSeconds).toBeGreaterThan(0);
    }

    const hard = evaluateRelayTransferGuard({
      route: "iroh",
      pathInfo: basePath,
      bytes: RELAY_BULK_HARD_LIMIT_BYTES + 1,
      now: 10_000,
    });
    expect(hard.kind).toBe("block-hard");
  });
});

describe("workerBadges & forgetWorker remote stop", () => {
  const baseInfo: WorkerInfo = {
    gpuModel: "RTX 4090",
    gpuMemoryMb: 24576,
    gpuCount: 1,
    cudaVersion: "12.4",
    sleapNnVersion: "0.4.0a0",
    busy: false,
    features: [],
  };

  it("formats lifecycle badges, live exposure badges, and idle background nudge", () => {
    const bgInfo: WorkerInfo = {
      ...baseInfo,
      lifecycle: {
        mode: "background",
        startedAt: 1000,
        shutdownPolicy: "until_jobs_done",
        idleTimeoutSecs: null,
        idleShutdownAt: null,
        maxLifetimeAt: null,
        networkScope: "remote",
        relayHost: "us.relay.sleap.ai",
        activeClientsCount: 1,
        remoteStopAllowed: true,
      },
    };
    expect(workerLifecycleBadge(bgInfo)?.label).toBe("Until jobs done");
    expect(
      workerExposureBadge(bgInfo, "iroh", {
        path: "direct",
        rttMs: 14,
        relayUrl: null,
        connectedAt: 1,
        updatedAt: 1,
      })?.label,
    ).toBe("Remote (P2P)");
    expect(
      workerExposureBadge(bgInfo, "iroh", {
        path: "relayed",
        rttMs: 85,
        relayUrl: "https://us.relay.sleap.ai/",
        connectedAt: 1,
        updatedAt: 1,
      })?.label,
    ).toBe("Remote (relayed)");

    expect(isIdleBackgroundNudgeDue(bgInfo, false, 1000 + 3700)).toBe(true);
    expect(isIdleBackgroundNudgeDue(bgInfo, true, 1000 + 3700)).toBe(false);
    expect(isIdleBackgroundNudgeDue({ ...bgInfo, busy: true }, false, 1000 + 3700)).toBe(false);
  });

  it("forgetWorkerWithConfirm offers Stop worker & forget when remoteStopAllowed is true", async () => {
    const stopped: string[] = [];
    const forgotten: string[] = [];
    useConnectStore.setState({
      pairedWorkers: [{ nodeId: "w-stop", label: "My GPU", addrs: [], pairedAt: "2026-11-28T00:00:00Z" }],
      workerInfo: {
        "w-stop": {
          ...baseInfo,
          lifecycle: {
            mode: "foreground",
            startedAt: 1000,
            shutdownPolicy: "manual",
            idleTimeoutSecs: null,
            idleShutdownAt: null,
            maxLifetimeAt: null,
            networkScope: "local",
            relayHost: null,
            activeClientsCount: 1,
            remoteStopAllowed: true,
          },
        },
      },
      stopWorker: async (id) => {
        stopped.push(id);
        return { stopping: true, survivingJobs: 0 };
      },
      forgetWorker: async (id) => {
        forgotten.push(id);
      },
    });

    const p = forgetWorkerWithConfirm("w-stop");
    await Promise.resolve();
    const req = useChoiceStore.getState().request;
    expect(req?.options.map((o) => o.label)).toEqual(["Stop worker & forget", "Forget only"]);
    useChoiceStore.getState().respond("stop-and-forget");
    expect(await p).toBe(true);
    expect(stopped).toEqual(["w-stop"]);
    expect(forgotten).toEqual(["w-stop"]);
  });
});
