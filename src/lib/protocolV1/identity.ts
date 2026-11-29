/**
 * Persistent Ed25519 client identity for sleap-connect protocol v2.
 *
 * - **Desktop (Tauri):** Private key lives in `~/.sleap-app/connect_identity.key`
 *   (mode `0600`, managed by `src-tauri/src/connect_identity.rs`). The raw
 *   private key never enters JavaScript — JS can only read the public key
 *   (`connect_identity_pubkey`) and request domain-separated v2 signatures
 *   (`connect_identity_sign`). On first desktop launch after upgrading from v1,
 *   any legacy IndexedDB key is migrated once to Rust (`connect_identity_migrate`)
 *   and immediately deleted from IndexedDB.
 * - **Web:** Generates and stores a **non-extractable** Ed25519 `CryptoKey`
 *   in IndexedDB (`v: 3`). Legacy v2 (`pkcs8` bytes) records are transparently
 *   re-imported as non-extractable and rewritten so raw key bytes never remain
 *   in IndexedDB.
 */

import { sleapCmd } from "@/lib/sleapPlugin";
import { isTauri } from "@/platform/index";

const DB_NAME = "sleap-app-protocol-v1";
const DB_VERSION = 1;
const STORE_NAME = "identity";
const KEY_ID = "client-identity";

/** Protocol v2 client signing domains (matches Rust `connect_identity.rs` allowlist). */
export const SIGN_DOMAIN_CLIENT_AUTH = "sleap-connect:v2:client-auth" as const;
export const SIGN_DOMAIN_PAIR_CLAIM = "sleap-connect:v2:pair-claim" as const;
export const SIGN_DOMAIN_INVITE_ACCEPT = "sleap-connect:v2:invite-accept" as const;

export type SignDomain =
  | typeof SIGN_DOMAIN_CLIENT_AUTH
  | typeof SIGN_DOMAIN_PAIR_CLAIM
  | typeof SIGN_DOMAIN_INVITE_ACCEPT;

export const ALLOWED_SIGN_DOMAINS: ReadonlySet<string> = new Set([
  SIGN_DOMAIN_CLIENT_AUTH,
  SIGN_DOMAIN_PAIR_CLAIM,
  SIGN_DOMAIN_INVITE_ACCEPT,
]);

/** Validates a protocol v2 nonce: non-empty printable ASCII string <= 128 chars. */
export function isValidNonce(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[\x20-\x7e]+$/.test(value)
  );
}

/** Short human-readable key fingerprint for pairing approval cards (e.g. `AbCd-Ef12-3456`). */
export function formatKeyFingerprint(nodeId: string): string {
  const clean = nodeId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12);
  if (clean.length <= 4) return clean || "unknown";
  return clean.match(/.{1,4}/g)?.join("-") ?? clean;
}

export interface ClientIdentity {
  /** This device's public identity — URL-safe base64 Ed25519 public key (32 raw bytes). */
  readonly nodeId: string;
  /**
   * Sign a domain-separated protocol v2 message (`${domain}:${payload}`).
   * On desktop Tauri, signing executes inside Rust; on web, via a non-extractable WebCrypto key.
   */
  signDomain(domain: SignDomain, payload: string): Promise<string>;
}

/** Injectable desktop IPC surface (for unit tests without a Tauri runtime). */
export interface DesktopIdentityIpc {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

let _desktopIpcOverride: (() => Promise<DesktopIdentityIpc>) | null = null;
let _useDesktopBackendOverride: boolean | null = null;

/** Test-only hook to exercise the desktop Rust IPC identity backend in bun unit tests. */
export function _setDesktopIdentityTestHooks(opts: {
  useDesktop?: boolean | null;
  getIpc?: (() => Promise<DesktopIdentityIpc>) | null;
}): void {
  if ("useDesktop" in opts) _useDesktopBackendOverride = opts.useDesktop ?? null;
  if ("getIpc" in opts) _desktopIpcOverride = opts.getIpc ?? null;
}

async function defaultDesktopIpc(): Promise<DesktopIdentityIpc> {
  const { invoke } = await import("@tauri-apps/api/core");
  return { invoke };
}

function shouldUseDesktopBackend(): boolean {
  return _useDesktopBackendOverride ?? isTauri;
}

// ── base64 helpers ──────────────────────────────────────────────────

function bytesToB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytesToStdB64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

// ── IndexedDB storage (web non-extractable v3 + legacy v2 migration) ──

/** Legacy v2 format (raw PKCS#8 bytes — migrated to v3 non-extractable on web, or Rust on desktop). */
interface LegacyStoredIdentityV2 {
  v: 2;
  pkcs8: ArrayBuffer;
  publicRaw: ArrayBuffer;
}

/** Current web v3 format: privateKey is a non-extractable CryptoKey; publicRaw is the 32-byte pubkey. */
interface StoredIdentityV3 {
  v: 3;
  privateKey: CryptoKey;
  publicRaw: ArrayBuffer;
}

const isArrayBuffer = (v: unknown): v is ArrayBuffer =>
  Object.prototype.toString.call(v) === "[object ArrayBuffer]";

function isLegacyStoredIdentityV2(value: unknown): value is LegacyStoredIdentityV2 {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { v?: unknown }).v === 2 &&
    isArrayBuffer((value as { pkcs8?: unknown }).pkcs8) &&
    isArrayBuffer((value as { publicRaw?: unknown }).publicRaw)
  );
}

function isStoredIdentityV3(value: unknown): value is StoredIdentityV3 {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { v?: unknown }).v === 3 &&
    typeof (value as { privateKey?: unknown }).privateKey === "object" &&
    (value as { privateKey?: unknown }).privateKey !== null &&
    isArrayBuffer((value as { publicRaw?: unknown }).publicRaw)
  );
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined";
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function loadStoredValue(): Promise<unknown> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const request = tx.objectStore(STORE_NAME).get(KEY_ID);
    request.onsuccess = () => {
      db.close();
      resolve(request.result ?? null);
    };
    request.onerror = () => {
      db.close();
      reject(request.error);
    };
  });
}

async function hasStoredRecord(): Promise<boolean> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const request = tx.objectStore(STORE_NAME).count(KEY_ID);
    request.onsuccess = () => {
      db.close();
      resolve(request.result > 0);
    };
    request.onerror = () => {
      db.close();
      reject(request.error);
    };
  });
}

async function storeIdentity(stored: StoredIdentityV3): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(stored, KEY_ID);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

/** Deletes the stored IndexedDB identity — for tests and post-migration cleanup on desktop. */
export async function clearClientIdentity(): Promise<void> {
  if (!hasIndexedDb()) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(KEY_ID);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export const IDENTITY_LOCK_NAME = "sleap-app-protocol-v1-identity";

export async function withIdentityLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks?.request) return fn();
  return locks.request(IDENTITY_LOCK_NAME, { mode: "exclusive" }, fn);
}

let _cached: ClientIdentity | null = null;
let _pending: Promise<ClientIdentity> | null = null;

async function migrateLegacyIndexedDbToDesktop(ipc: DesktopIdentityIpc): Promise<void> {
  if (!hasIndexedDb()) return;
  let value: unknown;
  try {
    value = await loadStoredValue();
  } catch {
    return;
  }
  if (!value) return;

  let pkcs8Buf: ArrayBuffer | null = null;
  if (isLegacyStoredIdentityV2(value)) {
    pkcs8Buf = value.pkcs8;
  } else if (
    typeof value === "object" &&
    "privateKey" in value &&
    (value as { privateKey?: CryptoKey }).privateKey?.extractable
  ) {
    try {
      pkcs8Buf = await crypto.subtle.exportKey(
        "pkcs8",
        (value as { privateKey: CryptoKey }).privateKey,
      );
    } catch {
      pkcs8Buf = null;
    }
  }

  if (pkcs8Buf) {
    try {
      const pkcs8B64 = bytesToStdB64(new Uint8Array(pkcs8Buf));
      await ipc.invoke(sleapCmd("connect_identity_migrate"), { pkcs8B64 });
      await clearClientIdentity();
    } catch (err) {
      console.warn("[connect:identity] Legacy IndexedDB migration failed:", err);
    }
  }
}

async function loadDesktopIdentity(): Promise<ClientIdentity> {
  const ipc = await (_desktopIpcOverride ?? defaultDesktopIpc)();
  await migrateLegacyIndexedDbToDesktop(ipc);
  const nodeId = (await ipc.invoke(sleapCmd("connect_identity_pubkey"))) as string;
  if (typeof nodeId !== "string" || !nodeId) {
    throw new Error("Desktop identity backend returned an empty public key");
  }
  return {
    nodeId,
    async signDomain(domain: SignDomain, payload: string): Promise<string> {
      if (!ALLOWED_SIGN_DOMAINS.has(domain)) {
        throw new Error(`Unsupported signing domain: ${domain}`);
      }
      const sig = (await ipc.invoke(sleapCmd("connect_identity_sign"), {
        domain,
        payload,
      })) as string;
      if (typeof sig !== "string" || !sig) {
        throw new Error("Desktop identity backend returned an empty signature");
      }
      return sig;
    },
  };
}

async function loadWebIdentity(): Promise<ClientIdentity> {
  const value = await loadStoredValue();
  let stored: StoredIdentityV3;

  if (isStoredIdentityV3(value)) {
    stored = value;
  } else if (isLegacyStoredIdentityV2(value)) {
    // One-time upgrade on web: re-import as non-extractable CryptoKey and
    // purge raw PKCS#8 private key bytes from IndexedDB.
    const privateKey = await crypto.subtle.importKey(
      "pkcs8",
      value.pkcs8,
      "Ed25519",
      false,
      ["sign"],
    );
    stored = { v: 3, privateKey, publicRaw: value.publicRaw };
    await storeIdentity(stored);
  } else if (value && typeof value === "object" && "privateKey" in value && "publicKey" in value) {
    // Legacy pre-v2 CryptoKeyPair: preserve exact key, make non-extractable if possible.
    const pair = value as CryptoKeyPair;
    const publicRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
    let privateKey = pair.privateKey;
    if (privateKey.extractable) {
      const pkcs8 = await crypto.subtle.exportKey("pkcs8", privateKey);
      privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", false, ["sign"]);
    }
    stored = { v: 3, privateKey, publicRaw };
    await storeIdentity(stored);
  } else {
    if (await hasStoredRecord()) {
      throw new Error(
        "Couldn't read this device's saved pairing key. Clear site storage or allow key access and try again.",
      );
    }
    // Generate directly as non-extractable (publicKey remains exportable per WebCrypto spec).
    const pair = (await crypto.subtle.generateKey("Ed25519", false, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const publicRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
    stored = { v: 3, privateKey: pair.privateKey, publicRaw };
    await storeIdentity(stored);
  }

  const privateKey = stored.privateKey;
  const nodeId = bytesToB64Url(new Uint8Array(stored.publicRaw));

  return {
    nodeId,
    async signDomain(domain: SignDomain, payload: string): Promise<string> {
      if (!ALLOWED_SIGN_DOMAINS.has(domain)) {
        throw new Error(`Unsupported signing domain: ${domain}`);
      }
      const data = new TextEncoder().encode(`${domain}:${payload}`);
      const signature = await crypto.subtle.sign("Ed25519", privateKey, data);
      return bytesToB64Url(new Uint8Array(signature));
    },
  };
}

async function loadOrCreateIdentity(): Promise<ClientIdentity> {
  if (shouldUseDesktopBackend()) {
    return loadDesktopIdentity();
  }
  return loadWebIdentity();
}

export async function getClientIdentity(): Promise<ClientIdentity> {
  if (_cached) return _cached;
  if (!_pending) {
    _pending = withIdentityLock(loadOrCreateIdentity)
      .then((identity) => {
        _cached = identity;
        return identity;
      })
      .finally(() => {
        _pending = null;
      });
  }
  return _pending;
}

/** Drops the in-memory cache — for tests only; does not touch storage. */
export function _resetClientIdentityCache(): void {
  _cached = null;
  _pending = null;
}
