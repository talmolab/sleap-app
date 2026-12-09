import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import "fake-indexeddb/auto";
import {
  getClientIdentity,
  clearClientIdentity,
  _resetClientIdentityCache,
  _setDesktopIdentityTestHooks,
  SIGN_DOMAIN_CLIENT_AUTH,
  SIGN_DOMAIN_PAIR_CLAIM,
  SIGN_DOMAIN_INVITE_ACCEPT,
  formatKeyFingerprint,
} from "@/lib/protocolV1/identity";

/** Reads/writes the identity record directly, bypassing identity.ts. */
function rawStore(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("sleap-app-protocol-v1", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("identity");
    open.onsuccess = () => {
      const db = open.result;
      const req = fn(db.transaction("identity", mode).objectStore("identity"));
      req.onsuccess = () => {
        db.close();
        resolve(req.result);
      };
      req.onerror = () => reject(req.error);
    };
    open.onerror = () => reject(open.error);
  });
}

describe("protocolV2 identity (web non-extractable CryptoKey)", () => {
  beforeEach(async () => {
    _setDesktopIdentityTestHooks({ useDesktop: false, getIpc: null });
    _resetClientIdentityCache();
    await clearClientIdentity();
  });

  afterEach(() => {
    _setDesktopIdentityTestHooks({ useDesktop: null, getIpc: null });
  });

  it("generates a node_id that looks like URL-safe base64 and decodes to 32 raw bytes", async () => {
    const identity = await getClientIdentity();
    expect(identity.nodeId).toMatch(/^[A-Za-z0-9_-]+$/);
    let b64 = identity.nodeId.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    expect(bytes.length).toBe(32);
  });

  it("memoizes across calls within the same process and persists across cache resets", async () => {
    const a = await getClientIdentity();
    const b = await getClientIdentity();
    expect(b.nodeId).toBe(a.nodeId);

    _resetClientIdentityCache();
    const c = await getClientIdentity();
    expect(c.nodeId).toBe(a.nodeId);
  });

  it("generates a new identity after clearClientIdentity()", async () => {
    const a = await getClientIdentity();
    _resetClientIdentityCache();
    await clearClientIdentity();
    const b = await getClientIdentity();
    expect(b.nodeId).not.toBe(a.nodeId);
  });

  it("stores a non-extractable CryptoKey in IndexedDB (v3), never raw pkcs8 bytes", async () => {
    await getClientIdentity();
    const stored = (await rawStore("readonly", (s) => s.get("client-identity"))) as Record<
      string,
      unknown
    >;
    expect(stored.v).toBe(3);
    expect("pkcs8" in stored).toBe(false);
    expect(Object.prototype.toString.call(stored.publicRaw)).toBe("[object ArrayBuffer]");
    expect((stored.privateKey as CryptoKey).extractable).toBe(false);
  });

  it("migrates legacy v2 raw pkcs8 record to v3 non-extractable CryptoKey, keeping the same node_id", async () => {
    const pair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
    const publicRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
    await rawStore("readwrite", (s) => s.put({ v: 2, pkcs8, publicRaw }, "client-identity"));

    const identity = await getClientIdentity();
    let b64 = identity.nodeId.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    expect(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))).toEqual(new Uint8Array(publicRaw));

    const stored = (await rawStore("readonly", (s) => s.get("client-identity"))) as Record<
      string,
      unknown
    >;
    expect(stored.v).toBe(3);
    expect("pkcs8" in stored).toBe(false);
    expect((stored.privateKey as CryptoKey).extractable).toBe(false);
  });

  it("migrates a legacy stored CryptoKeyPair to v3 non-extractable, keeping the same node_id", async () => {
    const pair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    await rawStore("readwrite", (s) => s.put(pair, "client-identity"));
    const legacyRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));

    const identity = await getClientIdentity();
    let b64 = identity.nodeId.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    expect(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))).toEqual(legacyRaw);

    const stored = (await rawStore("readonly", (s) => s.get("client-identity"))) as Record<
      string,
      unknown
    >;
    expect(stored.v).toBe(3);
    expect((stored.privateKey as CryptoKey).extractable).toBe(false);
  });

  it("refuses to replace a stored record it can't read (never silently re-keys)", async () => {
    await rawStore("readwrite", (s) => s.put({ unreadable: true }, "client-identity"));
    await expect(getClientIdentity()).rejects.toThrow(/Couldn't read this device's saved pairing key/);
    const stored = (await rawStore("readonly", (s) => s.get("client-identity"))) as Record<
      string,
      unknown
    >;
    expect(stored).toEqual({ unreadable: true });
  });

  it("concurrent first calls share one load (same identity object)", async () => {
    const [a, b, c] = await Promise.all([
      getClientIdentity(),
      getClientIdentity(),
      getClientIdentity(),
    ]);
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  describe("signDomain", () => {
    it("produces verifiable domain-separated signatures for all v2 client domains", async () => {
      const identity = await getClientIdentity();
      let b64 = identity.nodeId.replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      const publicKey = await crypto.subtle.importKey(
        "raw",
        Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)),
        "Ed25519",
        false,
        ["verify"],
      );

      for (const [domain, payload] of [
        [SIGN_DOMAIN_CLIENT_AUTH, "worker-nonce-1"],
        [SIGN_DOMAIN_PAIR_CLAIM, "worker-nonce-1:secret-xyz"],
        [SIGN_DOMAIN_INVITE_ACCEPT, JSON.stringify(["s", "n", "w", identity.nodeId])],
      ] as const) {
        const sig = await identity.signDomain(domain, payload);
        expect(sig).toMatch(/^[A-Za-z0-9_-]+$/);
        let sigB64 = sig.replace(/-/g, "+").replace(/_/g, "/");
        while (sigB64.length % 4) sigB64 += "=";
        const valid = await crypto.subtle.verify(
          "Ed25519",
          publicKey,
          Uint8Array.from(atob(sigB64), (c) => c.charCodeAt(0)),
          new TextEncoder().encode(`${domain}:${payload}`),
        );
        expect(valid).toBe(true);
      }
    });

    it("rejects domains outside the protocol v2 client allowlist", async () => {
      const identity = await getClientIdentity();
      await expect(
        identity.signDomain("sleap-connect:v2:worker-hello" as never, "nonce"),
      ).rejects.toThrow(/Unsupported signing domain/);
    });
  });

  it("formatKeyFingerprint formats short grouped key fingerprints", () => {
    expect(formatKeyFingerprint("ABCDEFGHIJKLmnop")).toBe("ABCD-EFGH-IJKL");
  });
});

describe("protocolV2 identity (desktop Rust IPC backend + legacy migration)", () => {
  beforeEach(async () => {
    _resetClientIdentityCache();
    await clearClientIdentity();
  });

  afterEach(() => {
    _setDesktopIdentityTestHooks({ useDesktop: null, getIpc: null });
    _resetClientIdentityCache();
  });

  it("delegates pubkey + signDomain to Rust IPC, migrates legacy IndexedDB pkcs8 once, and deletes raw key from IndexedDB", async () => {
    // Seed a legacy v2 raw key in IndexedDB before switching to desktop mode.
    const pair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
    const publicRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
    await rawStore("readwrite", (s) => s.put({ v: 2, pkcs8, publicRaw }, "client-identity"));

    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    _setDesktopIdentityTestHooks({
      useDesktop: true,
      getIpc: async () => ({
        invoke: async (cmd, args) => {
          calls.push({ cmd, args });
          if (cmd.endsWith("connect_identity_migrate")) return "desktop-migrated-pubkey";
          if (cmd.endsWith("connect_identity_pubkey")) return "desktop-migrated-pubkey";
          if (cmd.endsWith("connect_identity_sign")) return "rust-sig-b64url";
          throw new Error(`unexpected cmd: ${cmd}`);
        },
      }),
    });

    const identity = await getClientIdentity();
    expect(identity.nodeId).toBe("desktop-migrated-pubkey");

    // Legacy raw key MUST have been migrated and deleted from IndexedDB!
    const migrateCall = calls.find((c) => c.cmd.endsWith("connect_identity_migrate"));
    expect(migrateCall).toBeDefined();
    expect(typeof migrateCall?.args?.pkcs8B64).toBe("string");
    const remaining = await rawStore("readonly", (s) => s.get("client-identity"));
    expect(remaining).toBeUndefined();

    // Signing delegates strictly to Rust IPC with domain + payload.
    const sig = await identity.signDomain(SIGN_DOMAIN_CLIENT_AUTH, "nonce-99");
    expect(sig).toBe("rust-sig-b64url");
    expect(calls.find((c) => c.cmd.endsWith("connect_identity_sign"))?.args).toEqual({
      domain: SIGN_DOMAIN_CLIENT_AUTH,
      payload: "nonce-99",
    });
  });
});

describe("protocolV2 identity: first run in two tabs at once", () => {
  beforeEach(async () => {
    _setDesktopIdentityTestHooks({ useDesktop: false, getIpc: null });
  });

  afterEach(() => {
    _setDesktopIdentityTestHooks({ useDesktop: null, getIpc: null });
  });

  async function twoTabsFirstRun(): Promise<[string, string]> {
    _resetClientIdentityCache();
    await clearClientIdentity();
    const a = getClientIdentity();
    _resetClientIdentityCache();
    const b = getClientIdentity();
    const [ia, ib] = await Promise.all([a, b]);
    _resetClientIdentityCache();
    return [ia.nodeId, ib.nodeId];
  }

  it("both tabs end up with the same stored key when Web Locks serializes creation", async () => {
    let tail: Promise<unknown> = Promise.resolve();
    const locks = {
      request: (_name: string, _opts: unknown, fn: () => Promise<unknown>) => {
        const run = tail.then(fn);
        tail = run.catch(() => {});
        return run;
      },
    };
    const original = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
    try {
      const [a, b] = await twoTabsFirstRun();
      expect(a).toBe(b);
      expect((await getClientIdentity()).nodeId).toBe(a);
    } finally {
      if (original) Object.defineProperty(navigator, "locks", original);
      else delete (navigator as unknown as Record<string, unknown>).locks;
    }
  });
});
