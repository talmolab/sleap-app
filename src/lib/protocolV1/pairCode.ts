/**
 * One-line pairing codes (protocol spec §3.2, decided 2026-10-05).
 *
 * `sleap-rtc pair` used to print a multi-line, indented JSON ticket that a
 * user had to carefully select (awkward across a wrapped terminal line) and
 * paste into the app. This module decodes the one-line, double-click-
 * selectable replacement instead: `sleap1` + lowercase, unpadded RFC 4648
 * base32 of a small binary layout —
 *
 * | bytes | field |
 * |---|---|
 * | 1 | format version = 1 |
 * | 32 | worker node id (raw Ed25519 public key) |
 * | 16 | one-time secret (raw bytes) |
 * | 4 | expiry, uint32 big-endian Unix seconds |
 * | 1 + … | LAN addresses: count, then each: tag `4` + IPv4(4) + port(2) / tag `6` + IPv6(16) + port(2) / tag `0` + len(1) + UTF-8 URL |
 * | 1 + … | iroh relay: `0` none / `1..n` index into `RELAY_TABLE` / `255` + len(1) + UTF-8 URL |
 * | 2 | checksum: first 2 bytes of SHA-256 over everything before it |
 *
 * This is the exact mirror of `sleap_rtc/protocol_v1/pair_code.py` in
 * talmolab/sleap-connect — the two must be kept in lock-step, including
 * `RELAY_TABLE`'s contents/order (append-only: a pairing code's relay byte
 * for a known region is that tuple's position + 1). Only decoding is
 * implemented here; this app never mints pairing codes, only consumes them.
 * `tests/fixtures/pair_code_vectors.json` (copied from that repo's
 * `tests/protocol_v1/pair_code_vectors.json`) holds fixed, deterministic
 * vectors both test suites assert against, so a format change in one
 * language that isn't mirrored in the other gets caught immediately.
 */

export const CODE_PREFIX = "sleap1";
const FORMAT_VERSION = 1;

export const INVITE_PREFIX = "sleap2";
const INVITE_FORMAT_VERSION = 2;
const INVITE_FLAG_IROH = 0x01;
const INVITE_FLAG_LOCAL_WS = 0x02;

// Mirrors `sleap_connect/protocol_v1/pair_code.py`'s `RELAY_TABLE` EXACTLY.
// APPEND-ONLY: reordering or removing an entry would silently reinterpret
// already-minted codes as the wrong relay.
export const RELAY_TABLE: readonly string[] = [
  "https://aps1-1.relay.n0.iroh.link./",
  "https://euc1-1.relay.n0.iroh.link./",
  "https://use1-1.relay.n0.iroh.link./",
  "https://usw1-1.relay.n0.iroh.link./",
  "https://us.relay.sleap.ai/",
  "https://eu.relay.sleap.ai/",
];

const ADDR_TAG_IPV4 = 4;
const ADDR_TAG_IPV6 = 6;
const ADDR_TAG_URL = 0;

const RELAY_TAG_NONE = 0;
const RELAY_TAG_URL = 255;

const CHECKSUM_LEN = 2;
// version(1) + node_id(32) + secret(16) + expires_at(4) + addr count(1) +
// relay tag(1) + checksum(2) — the smallest a well-formed code's decoded
// body can be (no addrs, no relay).
const MIN_BODY_LEN = 1 + 32 + 16 + 4 + 1 + 1 + CHECKSUM_LEN;
// version(1) + flags(1) + secret(16) + expires_at(4) + checksum(2)
const MIN_INVITE_BODY_LEN = 1 + 1 + 16 + 4 + CHECKSUM_LEN;

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE32_RE = /^[a-z2-7]+$/;

/** A pairing code is malformed: bad prefix/version, truncated, or a bad checksum. */
export class PairCodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PairCodeError";
  }
}

/** Internal-only: a low-level short-read, always converted to `PairCodeError`'s generic "too short" message by `decodePairCode`'s outer catch. */
class TruncatedCodeError extends Error {}

/** The `iroh` section of a decoded ticket — see `build_iroh_section` (sleap-connect). */
export interface DecodedPairingTicketIroh {
  node_id: string;
  relay_url: string;
  /** Always empty — a pairing code never carries direct addresses (see the module docstring). */
  direct_addrs: string[];
}

/** What `decodePairCode` returns — the same shape `pairWithTicket` (connectStore.ts) consumes for a pasted JSON ticket. */
export interface DecodedPairingTicket {
  node_id: string;
  addrs: string[];
  secret: string;
  expires_at: number;
  /** Present only when the code carries a relay (see the module docstring). */
  iroh?: DecodedPairingTicketIroh;
}

/** App-generated `sleap2` pairing invite (mirrors `PairInvite` in `sleap-connect`). */
export interface PairInvite {
  /** 16-byte one-time secret (unpadded URL-safe base64). */
  secret: string;
  /** Unix timestamp (seconds) when the invite expires. */
  expires_at: number;
  /** 32-byte Ed25519 public key (unpadded URL-safe base64) of the desktop iroh listener, if present. */
  app_iroh_id?: string | null;
  /** Optional iroh relay URL for reaching `app_iroh_id`. */
  relay_url?: string | null;
  /** Optional localhost WS port (default 9631) for same-machine / SSH-tunneled pairing. */
  ws_port?: number | null;
}

async function hasValidChecksum(token: string, prefix: string): Promise<boolean> {
  if (!token.startsWith(prefix)) return false;
  const bodyB32 = token.slice(prefix.length);
  if (!bodyB32 || !BASE32_RE.test(bodyB32)) return false;
  let payload: Uint8Array;
  try {
    payload = base32Decode(bodyB32);
  } catch {
    return false;
  }
  if (payload.length <= CHECKSUM_LEN) return false;
  const body = payload.subarray(0, payload.length - CHECKSUM_LEN);
  const checksum = payload.subarray(payload.length - CHECKSUM_LEN);
  const expected = (await sha256(body)).subarray(0, CHECKSUM_LEN);
  return bytesEqual(checksum, expected);
}

/**
 * Extract a `prefix`-prefixed code token, tolerating terminal line wraps,
 * embedded whitespace, and surrounding pasted text ("Pairing code\nsleap1...").
 */
async function extractCode(raw: string, prefix: string): Promise<string | null> {
  const compact = raw.replace(/\s+/g, "").toLowerCase();
  if (compact.startsWith(prefix) && (await hasValidChecksum(compact, prefix))) {
    return compact;
  }

  const lines = raw.split(/\r?\n/);
  const re = new RegExp(`(?<![a-z0-9])${prefix}[a-z2-7]+`, "ig");
  let firstMatch: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const candidate = m[0].toLowerCase();
      if (firstMatch === null) firstMatch = candidate;
      if (await hasValidChecksum(candidate, prefix)) return candidate;
      // If token reaches end of line, try joining pure-base32 continuation lines (terminal wrap).
      if (line.slice(m.index + m[0].length).trim() === "") {
        let joined = candidate;
        for (let j = i + 1; j < lines.length; j++) {
          const piece = lines[j]!.replace(/\s+/g, "").toLowerCase();
          if (!piece || !BASE32_RE.test(piece)) break;
          joined += piece;
          if (await hasValidChecksum(joined, prefix)) return joined;
        }
      }
    }
  }

  if (compact.startsWith(prefix)) return compact;
  return firstMatch;
}

/**
 * Whether `text` looks like a one-line `sleap1...` pairing code rather than a
 * pasted JSON ticket — tolerates internal line wraps and pasted surrounding
 * terminal lines (e.g. "Pairing code\nsleap1...").
 */
export function isPairCode(text: string): boolean {
  const compact = text.replace(/\s+/g, "").toLowerCase();
  if (compact.startsWith(CODE_PREFIX)) return true;
  return new RegExp(`(?<![a-z0-9])${CODE_PREFIX}[a-z2-7]+`, "i").test(text);
}

/** Whether `text` looks like a `sleap2...` app-generated invite code. */
export function isPairInvite(text: string): boolean {
  const compact = text.replace(/\s+/g, "").toLowerCase();
  if (compact.startsWith(INVITE_PREFIX)) return true;
  return new RegExp(`(?<![a-z0-9])${INVITE_PREFIX}[a-z2-7]+`, "i").test(text);
}

/**
 * Reverse of `encode_pair_code` (sleap-connect `pair_code.py`).
 *
 * Strips internal whitespace/line-wraps and extracts a `sleap1...` code even
 * when surrounding terminal text was accidentally copied alongside it.
 */
export async function decodePairCode(code: string): Promise<DecodedPairingTicket> {
  const lowered = await extractCode(code, CODE_PREFIX);
  if (!lowered || !lowered.startsWith(CODE_PREFIX)) {
    throw new PairCodeError(
      `Not a sleap-connect pairing code (expected it to start with "${CODE_PREFIX}")`,
    );
  }

  const payload = base32Decode(lowered.slice(CODE_PREFIX.length));
  if (payload.length < MIN_BODY_LEN) {
    throw new PairCodeError(
      "This pairing code is too short — it's probably truncated or mistyped",
    );
  }

  const body = payload.subarray(0, payload.length - CHECKSUM_LEN);
  const checksum = payload.subarray(payload.length - CHECKSUM_LEN);
  const expectedChecksum = (await sha256(body)).subarray(0, CHECKSUM_LEN);
  if (!bytesEqual(checksum, expectedChecksum)) {
    throw new PairCodeError(
      "This pairing code is incomplete or mistyped (checksum mismatch)",
    );
  }

  let pos = 0;
  const version = readByte(body, pos);
  pos += 1;
  if (version !== FORMAT_VERSION) {
    throw new PairCodeError(`Unsupported pairing code version: ${version}`);
  }

  try {
    const nodeIdBytes = readBytes(body, pos, 32);
    pos += 32;
    const secretBytes = readBytes(body, pos, 16);
    pos += 16;
    const expiresAt = readUint32(body, pos);
    pos += 4;

    const addrCount = readByte(body, pos);
    pos += 1;
    const addrs: string[] = [];
    for (let i = 0; i < addrCount; i++) {
      const [addr, next] = decodeAddr(body, pos);
      addrs.push(addr);
      pos = next;
    }

    const relayTag = readByte(body, pos);
    pos += 1;
    let relayUrl: string | undefined;
    if (relayTag === RELAY_TAG_NONE) {
      relayUrl = undefined;
    } else if (relayTag === RELAY_TAG_URL) {
      const len = readByte(body, pos);
      pos += 1;
      relayUrl = utf8Decode(readBytes(body, pos, len));
      pos += len;
      if (!isHttpsRelayUrl(relayUrl)) {
        throw new PairCodeError(`Relay URL in pairing code must use https://: ${relayUrl}`);
      }
    } else if (relayTag >= 1 && relayTag <= RELAY_TABLE.length) {
      relayUrl = RELAY_TABLE[relayTag - 1];
    } else {
      throw new PairCodeError(`Unknown relay table index: ${relayTag}`);
    }

    if (pos !== body.length) {
      throw new PairCodeError(
        "This pairing code has unexpected trailing data — it's probably mistyped",
      );
    }

    const node_id = base64UrlEncode(nodeIdBytes);
    const secret = base64UrlEncode(secretBytes);

    return {
      node_id,
      addrs,
      secret,
      expires_at: expiresAt,
      iroh: relayUrl ? { node_id, relay_url: relayUrl, direct_addrs: [] } : undefined,
    };
  } catch (err) {
    if (err instanceof PairCodeError) throw err;
    throw new PairCodeError(
      "This pairing code is too short — it's probably truncated or mistyped",
    );
  }
}

/** Decode one tagged addr entry starting at `pos`. Returns `[addr, nextPos]`. */
function decodeAddr(body: Uint8Array, pos: number): [string, number] {
  const tag = readByte(body, pos);
  pos += 1;
  if (tag === ADDR_TAG_IPV4) {
    const bytes = readBytes(body, pos, 4);
    pos += 4;
    const port = readUint16(body, pos);
    pos += 2;
    return [`ws://${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}:${port}`, pos];
  }
  if (tag === ADDR_TAG_IPV6) {
    const bytes = readBytes(body, pos, 16);
    pos += 16;
    const port = readUint16(body, pos);
    pos += 2;
    return [`ws://[${formatIpv6(bytes)}]:${port}`, pos];
  }
  if (tag === ADDR_TAG_URL) {
    const len = readByte(body, pos);
    pos += 1;
    const url = utf8Decode(readBytes(body, pos, len));
    pos += len;
    return [url, pos];
  }
  throw new PairCodeError(`Unknown address tag: ${tag}`);
}

/** RFC 5952 canonical compressed form — matches Python's `str(IPv6Address(...))`. */
function formatIpv6(bytes: Uint8Array): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i]! << 8) | bytes[i + 1]!);

  // Longest run of zero groups (length >= 2) to compress; first such run
  // wins on a tie.
  let bestStart = -1;
  let bestLen = 0;
  let i = 0;
  while (i < 8) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    const len = j - i;
    if (len > bestLen) {
      bestLen = len;
      bestStart = i;
    }
    i = j;
  }

  if (bestLen < 2) return groups.map((g) => g.toString(16)).join(":");

  const before = groups.slice(0, bestStart).map((g) => g.toString(16));
  const after = groups.slice(bestStart + bestLen).map((g) => g.toString(16));
  return `${before.join(":")}::${after.join(":")}`;
}

function readByte(body: Uint8Array, pos: number): number {
  if (pos >= body.length) throw new TruncatedCodeError();
  return body[pos]!;
}

function readBytes(body: Uint8Array, pos: number, len: number): Uint8Array {
  if (pos + len > body.length) throw new TruncatedCodeError();
  return body.subarray(pos, pos + len);
}

function readUint16(body: Uint8Array, pos: number): number {
  const bytes = readBytes(body, pos, 2);
  return (bytes[0]! << 8) | bytes[1]!;
}

function readUint32(body: Uint8Array, pos: number): number {
  const bytes = readBytes(body, pos, 4);
  return ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
}

function utf8Decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new TruncatedCodeError();
  }
}

function isHttpsRelayUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname.length > 0 && !u.username && !u.password;
  } catch {
    return false;
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return new Uint8Array(digest);
}

/** URL-safe, unpadded base64 — matches `sleap_rtc.auth.keypair` / `identity.ts`. */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Pack an app-generated `PairInvite` into a one-line `sleap2...` code.
 * Exact byte-for-byte mirror of `encode_pair_invite` in `sleap-connect`.
 */
export async function encodePairInvite(invite: PairInvite): Promise<string> {
  const secretBytes = base64UrlDecode(invite.secret);
  if (secretBytes.length !== 16) {
    throw new Error(`secret must decode to 16 bytes, got ${secretBytes.length}`);
  }

  let flags = 0;
  let appIrohBytes: Uint8Array | null = null;
  if (invite.app_iroh_id) {
    appIrohBytes = base64UrlDecode(invite.app_iroh_id);
    if (appIrohBytes.length !== 32) {
      throw new Error(`app_iroh_id must decode to 32 bytes, got ${appIrohBytes.length}`);
    }
    flags |= INVITE_FLAG_IROH;
  }

  if (invite.ws_port !== undefined && invite.ws_port !== null) {
    if (!Number.isInteger(invite.ws_port) || invite.ws_port < 1 || invite.ws_port > 65535) {
      throw new Error(`ws_port must be 1..65535, got ${invite.ws_port}`);
    }
    flags |= INVITE_FLAG_LOCAL_WS;
  }

  if (flags === 0) {
    throw new Error("PairInvite must include app_iroh_id, ws_port, or both");
  }

  const out: number[] = [];
  out.push(INVITE_FORMAT_VERSION, flags);
  for (const b of secretBytes) out.push(b);
  const exp = Math.floor(invite.expires_at) >>> 0;
  out.push((exp >>> 24) & 0xff, (exp >>> 16) & 0xff, (exp >>> 8) & 0xff, exp & 0xff);

  if (appIrohBytes) {
    for (const b of appIrohBytes) out.push(b);
    const relayUrl = invite.relay_url ?? null;
    if (!relayUrl) {
      out.push(RELAY_TAG_NONE);
    } else {
      const idx = RELAY_TABLE.indexOf(relayUrl);
      if (idx !== -1) {
        out.push(idx + 1);
      } else {
        const raw = new TextEncoder().encode(relayUrl);
        if (raw.length > 255) {
          throw new Error(`relay_url is too long to encode (${raw.length} bytes)`);
        }
        out.push(RELAY_TAG_URL, raw.length);
        for (const b of raw) out.push(b);
      }
    }
  }

  if (invite.ws_port !== undefined && invite.ws_port !== null) {
    out.push((invite.ws_port >>> 8) & 0xff, invite.ws_port & 0xff);
  }

  const body = new Uint8Array(out);
  const checksum = (await sha256(body)).subarray(0, CHECKSUM_LEN);
  const full = new Uint8Array(body.length + CHECKSUM_LEN);
  full.set(body, 0);
  full.set(checksum, body.length);
  return INVITE_PREFIX + base32Encode(full);
}

/** Reverse of `encodePairInvite` (exact mirror of Python `decode_pair_invite`). */
export async function decodePairInvite(code: string): Promise<PairInvite> {
  const lowered = await extractCode(code, INVITE_PREFIX);
  if (!lowered || !lowered.startsWith(INVITE_PREFIX)) {
    throw new PairCodeError(
      `Not a sleap-connect invite code (expected it to start with "${INVITE_PREFIX}")`,
    );
  }

  const payload = base32Decode(lowered.slice(INVITE_PREFIX.length));
  if (payload.length < MIN_INVITE_BODY_LEN) {
    throw new PairCodeError(
      "This invite code is too short — it's probably truncated or mistyped",
    );
  }

  const body = payload.subarray(0, payload.length - CHECKSUM_LEN);
  const checksum = payload.subarray(payload.length - CHECKSUM_LEN);
  const expectedChecksum = (await sha256(body)).subarray(0, CHECKSUM_LEN);
  if (!bytesEqual(checksum, expectedChecksum)) {
    throw new PairCodeError(
      "This invite code is incomplete or mistyped (checksum mismatch)",
    );
  }

  let pos = 0;
  const version = readByte(body, pos);
  pos += 1;
  if (version !== INVITE_FORMAT_VERSION) {
    throw new PairCodeError(`Unsupported invite code version: ${version}`);
  }

  const flags = readByte(body, pos);
  pos += 1;
  const knownFlags = INVITE_FLAG_IROH | INVITE_FLAG_LOCAL_WS;
  if (flags === 0 || (flags & ~knownFlags) !== 0) {
    throw new PairCodeError(`Unsupported invite flags: 0x${flags.toString(16).padStart(2, "0")}`);
  }

  try {
    const secretBytes = readBytes(body, pos, 16);
    pos += 16;
    const expiresAt = readUint32(body, pos);
    pos += 4;

    let appIrohId: string | null = null;
    let relayUrl: string | null = null;
    if (flags & INVITE_FLAG_IROH) {
      appIrohId = base64UrlEncode(readBytes(body, pos, 32));
      pos += 32;
      const relayTag = readByte(body, pos);
      pos += 1;
      if (relayTag === RELAY_TAG_NONE) {
        relayUrl = null;
      } else if (relayTag === RELAY_TAG_URL) {
        const len = readByte(body, pos);
        pos += 1;
        relayUrl = utf8Decode(readBytes(body, pos, len));
        pos += len;
        if (!isHttpsRelayUrl(relayUrl)) {
          throw new PairCodeError(`Relay URL in invite code must use https://: ${relayUrl}`);
        }
      } else if (relayTag >= 1 && relayTag <= RELAY_TABLE.length) {
        relayUrl = RELAY_TABLE[relayTag - 1]!;
      } else {
        throw new PairCodeError(`Unknown relay table index: ${relayTag}`);
      }
    }

    let wsPort: number | null = null;
    if (flags & INVITE_FLAG_LOCAL_WS) {
      wsPort = readUint16(body, pos);
      pos += 2;
      if (wsPort === 0) {
        throw new PairCodeError("Invalid ws_port 0 in invite code");
      }
    }

    if (pos !== body.length) {
      throw new PairCodeError(
        "This invite code has unexpected trailing data — it's probably mistyped",
      );
    }

    return {
      secret: base64UrlEncode(secretBytes),
      expires_at: expiresAt,
      app_iroh_id: appIrohId,
      relay_url: relayUrl,
      ws_port: wsPort,
    };
  } catch (err) {
    if (err instanceof PairCodeError) throw err;
    throw new PairCodeError(
      "This invite code is too short — it's probably truncated or mistyped",
    );
  }
}

/** URL-safe, unpadded base64 decode. */
function base64UrlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Lowercase RFC 4648 base32 (no padding) from raw bytes. */
function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
      value &= (1 << bits) - 1;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return out;
}

/**
 * Lowercase RFC 4648 base32 (no padding) to raw bytes — a plain MSB-first
 * bit-accumulator, equivalent to the padded block decode Python's
 * `base64.b32decode` performs on `encode_pair_code`'s own (unpadded) output.
 */
function base32Decode(input: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new PairCodeError(`Malformed pairing code: invalid character ${JSON.stringify(ch)}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
      // Keep only the not-yet-emitted low bits — otherwise `value` grows
      // without bound across a ~100-character code and overflows the 32-bit
      // range JS bitwise ops operate on.
      value &= (1 << bits) - 1;
    }
  }
  return new Uint8Array(out);
}
