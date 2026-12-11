/**
 * One-line pairing codes (protocol spec §3.2).
 *
 * Either side can make a code, in one format: `sleap-` + lowercase, unpadded
 * RFC 4648 base32 of a small binary layout. A code means "the side that made
 * me is waiting at this address with this secret; dial it". Whoever reads it
 * dials the maker and runs that direction's handshake:
 *
 * - made by a worker (`sleap-connect pair`, plain `serve`): SLEAP dials the
 *   worker and sends `pair.claim`;
 * - made by SLEAP (the `serve --pair <code>` command, or pasted at the
 *   worker's prompt): the worker dials SLEAP and sends `invite.offer`, and
 *   the user clicks Approve.
 *
 * Layout (format version 3):
 *
 * | bytes | field |
 * |---|---|
 * | 1 | format version = 3 |
 * | 1 | flags: `0x01` iroh (reachable remotely), `0x02` ws (reachable locally), `0x04` made by SLEAP (else by a worker) |
 * | 16 | one-time secret (raw bytes) |
 * | 4 | expiry, uint32 big-endian Unix seconds |
 * | 32 | worker-made: the worker's node id, always (`pairWithTicket` checks the worker it reaches has it). SLEAP-made with iroh: SLEAP's temporary listener id |
 * | 1 + … | iroh only: relay, `0` none / `1..n` index into `RELAY_TABLE` / `255` + len(1) + UTF-8 URL |
 * | … | ws only. Worker-made: addr count(1), then each: tag `4` + IPv4(4) + port(2) / tag `6` + IPv6(16) + port(2) / tag `0` + len(1) + UTF-8 URL. SLEAP-made: WS port, uint16 big-endian |
 * | 2 | checksum: first 2 bytes of SHA-256 over everything before it |
 *
 * The old `sleap1` (worker-made, version 1) and `sleap2` (SLEAP-made,
 * version 2) codes are still decoded for one release, but never made.
 *
 * This is the exact mirror of `sleap_connect/protocol_v1/pair_code.py` in
 * talmolab/sleap-connect, `RELAY_TABLE` and the user-facing messages
 * included. `tests/fixtures/shared_pair_codes.json` is a copy of that repo's
 * `tests/protocol_v1/shared_pair_codes.json`: both test suites decode (and
 * re-encode) the same codes, so a change in one language that isn't mirrored
 * in the other fails a test.
 */

export const CODE_PREFIX = "sleap-";
const FORMAT_VERSION = 3;

const FLAG_IROH = 0x01;
const FLAG_WS = 0x02;
const FLAG_MADE_BY_SLEAP = 0x04;
const KNOWN_FLAGS = FLAG_IROH | FLAG_WS | FLAG_MADE_BY_SLEAP;

// Old formats: decoded for one release, never made.
const LEGACY_WORKER_PREFIX = "sleap1";
const LEGACY_WORKER_VERSION = 1;
const LEGACY_SLEAP_PREFIX = "sleap2";
const LEGACY_SLEAP_VERSION = 2;
const PREFIXES = [CODE_PREFIX, LEGACY_WORKER_PREFIX, LEGACY_SLEAP_PREFIX] as const;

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
// version(1) + flags(1) + secret(16) + expires_at(4) + checksum(2)
const MIN_BODY_LEN = 1 + 1 + 16 + 4 + CHECKSUM_LEN;
// version(1) + node_id(32) + secret(16) + expires_at(4) + addr count(1) + relay tag(1) + checksum(2)
const MIN_LEGACY_WORKER_BODY_LEN = 1 + 32 + 16 + 4 + 1 + 1 + CHECKSUM_LEN;
// A shorter run after a prefix is prose ("sleap-connect", "sleap-nn"), not a code.
const MIN_CANDIDATE_BODY_CHARS = 16;

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE32_RE = /^[a-z2-7]+$/;

// What each side says, worded as sleap-connect words them.
export const MSG_NOT_A_CODE =
  "That doesn't look like a pairing code. Copy the whole line starting with sleap-.";
export const MSG_INCOMPLETE = "This code looks incomplete. Copy it again.";
export const MSG_WORKER_CODE_ON_WORKER = "That's a worker's code. Paste it into SLEAP instead.";
export const MSG_SLEAP_CODE_IN_SLEAP =
  "That code is for the worker. Run the command above, or paste it at the worker's prompt.";
export const MSG_EXPIRED_WORKER_CODE = "This code expired. Get a fresh one from the worker.";
export const MSG_EXPIRED_SLEAP_CODE = "This code expired. Make a new one in SLEAP.";

/** Why a code can't be used, as the same word sleap-connect uses. */
export type PairCodeErrorKind =
  | "not_a_code"
  | "incomplete"
  | "unsupported"
  | "malformed"
  | "wrong_side"
  | "expired";

/** A pairing code can't be used; `kind` says why. */
export class PairCodeError extends Error {
  readonly kind: PairCodeErrorKind;
  constructor(message: string, kind: PairCodeErrorKind = "malformed") {
    super(message);
    this.name = "PairCodeError";
    this.kind = kind;
  }
}

/** Internal-only: a low-level short read, always converted to a `PairCodeError` (`incomplete`). */
class TruncatedCodeError extends Error {}

export type CodeMaker = "worker" | "sleap";

/** Any decoded pairing code, whoever made it (mirrors `PairCode` in sleap-connect). */
export interface DecodedCode {
  made_by: CodeMaker;
  /** 3, or 1/2 for an old `sleap1`/`sleap2` code. */
  version: number;
  /** One-time secret (unpadded URL-safe base64). */
  secret: string;
  /** Unix seconds. */
  expires_at: number;
  /** The worker's node id (worker-made), SLEAP's listener id (SLEAP-made with iroh), else null. */
  node_id: string | null;
  relay_url: string | null;
  /** Worker-made: the worker's local addresses. */
  addrs: string[];
  /** SLEAP-made: the localhost WS port SLEAP polls. */
  ws_port: number | null;
  /** The `iroh` flag (an old code: whether it has a relay / listener). */
  iroh: boolean;
  /** The `ws` flag (an old code: whether it has addrs / a port). */
  ws: boolean;
}

/** The `iroh` section of a decoded ticket — see `build_iroh_section` (sleap-connect). */
export interface DecodedPairingTicketIroh {
  node_id: string;
  relay_url: string;
  /** Always empty — a pairing code never carries direct addresses. */
  direct_addrs: string[];
}

/** A worker-made code as `pairWithTicket` (connectStore.ts) consumes it — the same shape as a pasted JSON ticket. */
export interface DecodedPairingTicket {
  node_id: string;
  addrs: string[];
  secret: string;
  expires_at: number;
  /** Present only when the code carries a relay. */
  iroh?: DecodedPairingTicketIroh;
}

/** A SLEAP-made code (mirrors `PairInvite` in sleap-connect). */
export interface PairInvite {
  /** 16-byte one-time secret (unpadded URL-safe base64). */
  secret: string;
  /** Unix timestamp (seconds) when the code expires. */
  expires_at: number;
  /** 32-byte Ed25519 public key (unpadded URL-safe base64) of the desktop iroh listener, if present. */
  app_iroh_id?: string | null;
  /** Optional iroh relay URL for reaching `app_iroh_id`. */
  relay_url?: string | null;
  /** Optional localhost WS port (default 9631) for same-machine / SSH-tunneled pairing. */
  ws_port?: number | null;
}

// --- finding a code in pasted text -------------------------------------------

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

function candidateRe(prefix: string, flags: string): RegExp {
  const escaped = prefix.replace(/[-]/g, "\\-");
  return new RegExp(`(?<![a-z0-9])${escaped}[a-z2-7]+(?![a-z0-9_\\-\\[./])`, flags);
}

/**
 * Extract a `prefix`-prefixed code, tolerating terminal line wraps,
 * whitespace and surrounding pasted text. Returns the first token whose
 * checksum holds, else the first candidate (so the caller can say it looks
 * incomplete), else null. Mirrors `_extract_code` (sleap-connect).
 */
async function extractCode(raw: string, prefix: string): Promise<string | null> {
  const compact = raw.replace(/\s+/g, "").toLowerCase();
  if (compact.startsWith(prefix) && (await hasValidChecksum(compact, prefix))) {
    return compact;
  }

  const lines = raw.split(/\r\n|\r|\n/);
  const re = candidateRe(prefix, "ig");
  let firstMatch: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const candidate = m[0].toLowerCase();
      if (await hasValidChecksum(candidate, prefix)) return candidate;
      // If the token runs to the end of this line, try joining pure-base32 continuation lines (terminal wrap).
      let joined = candidate;
      if (line.slice(m.index + m[0].length).trim() === "") {
        for (let j = i + 1; j < lines.length; j++) {
          const piece = lines[j]!.replace(/\s+/g, "").toLowerCase();
          if (!piece || !BASE32_RE.test(piece)) break;
          joined += piece;
          if (await hasValidChecksum(joined, prefix)) return joined;
        }
      }
      if (firstMatch === null && joined.length - prefix.length >= MIN_CANDIDATE_BODY_CHARS) {
        firstMatch = joined;
      }
    }
  }

  if (firstMatch === null && compact.startsWith(prefix)) {
    const rest = compact.slice(prefix.length);
    if (BASE32_RE.test(rest) && rest.length >= MIN_CANDIDATE_BODY_CHARS) return compact;
  }
  return firstMatch;
}

async function findCode(raw: string): Promise<[string, string] | null> {
  if (typeof raw !== "string") return null;
  let fallback: [string, string] | null = null;
  for (const prefix of PREFIXES) {
    const token = await extractCode(raw, prefix);
    if (token === null) continue;
    if (await hasValidChecksum(token, prefix)) return [prefix, token];
    if (fallback === null) fallback = [prefix, token];
  }
  return fallback;
}

/**
 * Whether `text` looks like a pairing code (any maker, old ones included)
 * rather than a pasted JSON ticket. Cheap and synchronous: it doesn't check
 * the checksum, so a truncated code still counts (and then decodes to an
 * "incomplete" error).
 */
export function isPairCode(text: string): boolean {
  const compact = text.replace(/\s+/g, "").toLowerCase();
  for (const prefix of PREFIXES) {
    const rest = compact.slice(prefix.length);
    if (compact.startsWith(prefix) && BASE32_RE.test(rest) && rest.length >= MIN_CANDIDATE_BODY_CHARS) {
      return true;
    }
    for (const m of text.matchAll(candidateRe(prefix, "gi"))) {
      if (m[0].length - prefix.length >= MIN_CANDIDATE_BODY_CHARS) return true;
    }
  }
  return false;
}

async function checkedBody(token: string, prefix: string, minLen: number): Promise<Uint8Array> {
  let payload: Uint8Array;
  try {
    payload = base32Decode(token.slice(prefix.length));
  } catch {
    throw new PairCodeError(MSG_INCOMPLETE, "incomplete");
  }
  if (payload.length < minLen) throw new PairCodeError(MSG_INCOMPLETE, "incomplete");
  const body = payload.subarray(0, payload.length - CHECKSUM_LEN);
  const checksum = payload.subarray(payload.length - CHECKSUM_LEN);
  if (!bytesEqual(checksum, (await sha256(body)).subarray(0, CHECKSUM_LEN))) {
    throw new PairCodeError(MSG_INCOMPLETE, "incomplete");
  }
  return body;
}

// --- reading -----------------------------------------------------------------

/**
 * Decode the pairing code in `raw`, whoever made it. Tolerates surrounding
 * text, line wraps, whitespace and case; accepts `sleap-` codes and, for one
 * release, old `sleap1`/`sleap2` codes.
 *
 * @throws PairCodeError — `not_a_code`, `incomplete`, `unsupported` or `malformed`.
 */
export async function decodeAnyCode(raw: string): Promise<DecodedCode> {
  const found = await findCode(raw);
  if (!found) throw new PairCodeError(MSG_NOT_A_CODE, "not_a_code");
  const [prefix, token] = found;
  try {
    if (prefix === LEGACY_WORKER_PREFIX) return await decodeLegacyWorker(token);
    if (prefix === LEGACY_SLEAP_PREFIX) return await decodeLegacySleap(token);
    return await decodeV3(token);
  } catch (err) {
    if (err instanceof PairCodeError) throw err;
    throw new PairCodeError(MSG_INCOMPLETE, "incomplete");
  }
}

/** Whether the code's expiry has passed (`now` in Unix seconds). */
export function isCodeExpired(code: { expires_at: number }, now = Date.now() / 1000): boolean {
  return code.expires_at < now;
}

/** Throw `PairCodeError` (`expired`) with the message for who made the code. */
export function checkNotExpired(code: DecodedCode, now = Date.now() / 1000): void {
  if (isCodeExpired(code, now)) {
    throw new PairCodeError(
      code.made_by === "worker" ? MSG_EXPIRED_WORKER_CODE : MSG_EXPIRED_SLEAP_CODE,
      "expired",
    );
  }
}

/** A worker-made code as the ticket SLEAP claims with. */
export function codeToTicket(code: DecodedCode): DecodedPairingTicket {
  if (code.made_by !== "worker" || code.node_id === null) {
    throw new PairCodeError(MSG_SLEAP_CODE_IN_SLEAP, "wrong_side");
  }
  return {
    node_id: code.node_id,
    addrs: [...code.addrs],
    secret: code.secret,
    expires_at: code.expires_at,
    iroh: code.relay_url
      ? { node_id: code.node_id, relay_url: code.relay_url, direct_addrs: [] }
      : undefined,
  };
}

/** A SLEAP-made code as the worker reads it. */
export function codeToInvite(code: DecodedCode): PairInvite {
  if (code.made_by !== "sleap") {
    throw new PairCodeError(MSG_WORKER_CODE_ON_WORKER, "wrong_side");
  }
  return {
    secret: code.secret,
    expires_at: code.expires_at,
    app_iroh_id: code.iroh ? code.node_id : null,
    relay_url: code.relay_url,
    ws_port: code.ws_port,
  };
}

/**
 * Read a worker-made code, as SLEAP does.
 *
 * @throws PairCodeError — as `decodeAnyCode`, or `wrong_side` for a SLEAP-made code.
 */
export async function decodePairCode(raw: string): Promise<DecodedPairingTicket> {
  return codeToTicket(await decodeAnyCode(raw));
}

/**
 * Read a SLEAP-made code, as the worker does (kept for tests and parity).
 *
 * @throws PairCodeError — as `decodeAnyCode`, or `wrong_side` for a worker-made code.
 */
export async function decodePairInvite(raw: string): Promise<PairInvite> {
  return codeToInvite(await decodeAnyCode(raw));
}

function unsupported(what: string): PairCodeError {
  return new PairCodeError(
    `This pairing code has ${what}. Update SLEAP and sleap-connect so they match.`,
    "unsupported",
  );
}

const TRAILING = () =>
  new PairCodeError("This pairing code has unexpected trailing data. Copy it again.", "malformed");
const BAD_PORT = () => new PairCodeError("This pairing code has an invalid port (0).", "malformed");

async function decodeV3(token: string): Promise<DecodedCode> {
  const body = await checkedBody(token, CODE_PREFIX, MIN_BODY_LEN);
  const version = body[0]!;
  const flags = body[1]!;
  if (version !== FORMAT_VERSION) throw unsupported(`an unsupported version (${version})`);
  if ((flags & ~KNOWN_FLAGS) !== 0) {
    throw unsupported(`unsupported flags (0x${flags.toString(16).padStart(2, "0")})`);
  }
  const madeBy: CodeMaker = flags & FLAG_MADE_BY_SLEAP ? "sleap" : "worker";
  const hasIroh = (flags & FLAG_IROH) !== 0;
  const hasWs = (flags & FLAG_WS) !== 0;
  if (madeBy === "sleap" && !hasIroh && !hasWs) {
    throw new PairCodeError("This pairing code doesn't say how to reach SLEAP.", "malformed");
  }

  let pos = 2;
  const secret = base64UrlEncode(readBytes(body, pos, 16));
  pos += 16;
  const expiresAt = readUint32(body, pos);
  pos += 4;
  let nodeId: string | null = null;
  if (madeBy === "worker" || hasIroh) {
    nodeId = base64UrlEncode(readBytes(body, pos, 32));
    pos += 32;
  }
  let relayUrl: string | null = null;
  if (hasIroh) [relayUrl, pos] = decodeRelay(body, pos);
  const addrs: string[] = [];
  let wsPort: number | null = null;
  if (hasWs) {
    if (madeBy === "worker") {
      const count = readByte(body, pos);
      pos += 1;
      for (let i = 0; i < count; i++) {
        const [addr, next] = decodeAddr(body, pos);
        addrs.push(addr);
        pos = next;
      }
    } else {
      wsPort = readUint16(body, pos);
      pos += 2;
      if (wsPort === 0) throw BAD_PORT();
    }
  }
  if (pos !== body.length) throw TRAILING();

  return {
    made_by: madeBy,
    version: FORMAT_VERSION,
    secret,
    expires_at: expiresAt,
    node_id: nodeId,
    relay_url: relayUrl,
    addrs,
    ws_port: wsPort,
    iroh: hasIroh,
    ws: hasWs,
  };
}

/** An old `sleap1` code (format version 1). */
async function decodeLegacyWorker(token: string): Promise<DecodedCode> {
  const body = await checkedBody(token, LEGACY_WORKER_PREFIX, MIN_LEGACY_WORKER_BODY_LEN);
  const version = body[0]!;
  if (version !== LEGACY_WORKER_VERSION) {
    throw new PairCodeError(`This pairing code has an unsupported version (${version}).`, "unsupported");
  }
  let pos = 1;
  const nodeId = base64UrlEncode(readBytes(body, pos, 32));
  pos += 32;
  const secret = base64UrlEncode(readBytes(body, pos, 16));
  pos += 16;
  const expiresAt = readUint32(body, pos);
  pos += 4;
  const count = readByte(body, pos);
  pos += 1;
  const addrs: string[] = [];
  for (let i = 0; i < count; i++) {
    const [addr, next] = decodeAddr(body, pos);
    addrs.push(addr);
    pos = next;
  }
  const [relayUrl, end] = decodeRelay(body, pos);
  if (end !== body.length) throw TRAILING();
  return {
    made_by: "worker",
    version: LEGACY_WORKER_VERSION,
    secret,
    expires_at: expiresAt,
    node_id: nodeId,
    relay_url: relayUrl,
    addrs,
    ws_port: null,
    iroh: relayUrl !== null,
    ws: addrs.length > 0,
  };
}

/** An old `sleap2` code (format version 2). */
async function decodeLegacySleap(token: string): Promise<DecodedCode> {
  const body = await checkedBody(token, LEGACY_SLEAP_PREFIX, MIN_BODY_LEN);
  const version = body[0]!;
  const flags = body[1]!;
  if (version !== LEGACY_SLEAP_VERSION) {
    throw new PairCodeError(`This pairing code has an unsupported version (${version}).`, "unsupported");
  }
  if (flags === 0 || (flags & ~(FLAG_IROH | FLAG_WS)) !== 0) {
    throw new PairCodeError(
      `This pairing code has unsupported flags (0x${flags.toString(16).padStart(2, "0")}).`,
      "unsupported",
    );
  }
  const hasIroh = (flags & FLAG_IROH) !== 0;
  const hasWs = (flags & FLAG_WS) !== 0;
  let pos = 2;
  const secret = base64UrlEncode(readBytes(body, pos, 16));
  pos += 16;
  const expiresAt = readUint32(body, pos);
  pos += 4;
  let nodeId: string | null = null;
  let relayUrl: string | null = null;
  if (hasIroh) {
    nodeId = base64UrlEncode(readBytes(body, pos, 32));
    pos += 32;
    [relayUrl, pos] = decodeRelay(body, pos);
  }
  let wsPort: number | null = null;
  if (hasWs) {
    wsPort = readUint16(body, pos);
    pos += 2;
    if (wsPort === 0) throw BAD_PORT();
  }
  if (pos !== body.length) throw TRAILING();
  return {
    made_by: "sleap",
    version: LEGACY_SLEAP_VERSION,
    secret,
    expires_at: expiresAt,
    node_id: nodeId,
    relay_url: relayUrl,
    addrs: [],
    ws_port: wsPort,
    iroh: hasIroh,
    ws: hasWs,
  };
}

function decodeRelay(body: Uint8Array, pos: number): [string | null, number] {
  const tag = readByte(body, pos);
  pos += 1;
  if (tag === RELAY_TAG_NONE) return [null, pos];
  if (tag === RELAY_TAG_URL) {
    const len = readByte(body, pos);
    pos += 1;
    const url = utf8Decode(readBytes(body, pos, len));
    pos += len;
    if (!isHttpsRelayUrl(url)) {
      throw new PairCodeError(
        `Custom relay_url must use https:// with a valid hostname: ${JSON.stringify(url)}`,
      );
    }
    return [url, pos];
  }
  if (tag >= 1 && tag <= RELAY_TABLE.length) return [RELAY_TABLE[tag - 1]!, pos];
  throw unsupported(`an unknown relay (${tag})`);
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

// --- making ------------------------------------------------------------------

/**
 * Make a SLEAP-made code (what the Add Worker screen shows). Byte-for-byte
 * mirror of `encode_pair_invite` in sleap-connect.
 */
export async function encodePairInvite(invite: PairInvite): Promise<string> {
  const secretBytes = base64UrlDecode(invite.secret);
  if (secretBytes.length !== 16) {
    throw new Error(`secret must decode to 16 bytes, got ${secretBytes.length}`);
  }
  let flags = FLAG_MADE_BY_SLEAP;
  let appIrohBytes: Uint8Array | null = null;
  if (invite.app_iroh_id) {
    appIrohBytes = base64UrlDecode(invite.app_iroh_id);
    if (appIrohBytes.length !== 32) {
      throw new Error(`app_iroh_id must decode to 32 bytes, got ${appIrohBytes.length}`);
    }
    flags |= FLAG_IROH;
  }
  const hasPort = invite.ws_port !== undefined && invite.ws_port !== null;
  if (hasPort) {
    const port = invite.ws_port!;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`ws_port must be 1..65535, got ${port}`);
    }
    flags |= FLAG_WS;
  }
  if ((flags & (FLAG_IROH | FLAG_WS)) === 0) {
    throw new Error("PairInvite must include app_iroh_id, ws_port, or both");
  }

  const out: number[] = [FORMAT_VERSION, flags, ...secretBytes, ...uint32(invite.expires_at)];
  if (appIrohBytes) {
    out.push(...appIrohBytes, ...encodeRelay(invite.relay_url ?? null));
  }
  if (hasPort) out.push((invite.ws_port! >>> 8) & 0xff, invite.ws_port! & 0xff);
  return finish(out);
}

/**
 * Make a worker-made code. SLEAP never needs to (workers make their own);
 * this mirrors `encode_pair_code` in sleap-connect so tests can build real
 * codes and check both languages agree.
 */
export async function encodePairCode(ticket: {
  node_id: string;
  addrs: string[];
  secret: string;
  expires_at: number;
  iroh?: { relay_url?: string | null } | null;
}): Promise<string> {
  const nodeId = base64UrlDecode(ticket.node_id);
  if (nodeId.length !== 32) throw new Error(`node_id must decode to 32 bytes, got ${nodeId.length}`);
  const secret = base64UrlDecode(ticket.secret);
  if (secret.length !== 16) throw new Error(`secret must decode to 16 bytes, got ${secret.length}`);
  if (ticket.addrs.length > 255) throw new Error(`too many addrs (${ticket.addrs.length}); max 255`);

  const relayUrl = ticket.iroh?.relay_url || null;
  const flags = (relayUrl ? FLAG_IROH : 0) | (ticket.addrs.length ? FLAG_WS : 0);
  const out: number[] = [FORMAT_VERSION, flags, ...secret, ...uint32(ticket.expires_at), ...nodeId];
  if (relayUrl) out.push(...encodeRelay(relayUrl));
  if (ticket.addrs.length) {
    out.push(ticket.addrs.length);
    for (const addr of ticket.addrs) out.push(...encodeAddr(addr));
  }
  return finish(out);
}

async function finish(out: number[]): Promise<string> {
  const body = new Uint8Array(out);
  const checksum = (await sha256(body)).subarray(0, CHECKSUM_LEN);
  const full = new Uint8Array(body.length + CHECKSUM_LEN);
  full.set(body, 0);
  full.set(checksum, body.length);
  return CODE_PREFIX + base32Encode(full);
}

function uint32(n: number): number[] {
  const v = Math.floor(n) >>> 0;
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function encodeRelay(relayUrl: string | null): number[] {
  if (!relayUrl) return [RELAY_TAG_NONE];
  const idx = RELAY_TABLE.indexOf(relayUrl);
  if (idx !== -1) return [idx + 1];
  if (!isHttpsRelayUrl(relayUrl)) {
    throw new PairCodeError(
      `Custom relay_url must use https:// with a valid hostname: ${JSON.stringify(relayUrl)}`,
    );
  }
  const raw = new TextEncoder().encode(relayUrl);
  if (raw.length > 255) throw new Error(`relay_url is too long to encode (${raw.length} bytes)`);
  return [RELAY_TAG_URL, raw.length, ...raw];
}

/** One `ws://...` address as a tagged entry (mirrors `_encode_addr`). */
function encodeAddr(addr: string): number[] {
  const v4 = /^ws:\/\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(addr);
  if (v4) {
    const octets = v4.slice(1, 5);
    const port = Number(v4[5]);
    const ok = octets.every((o) => Number(o) <= 255 && (o === "0" || !o.startsWith("0")));
    if (ok && port <= 65535) {
      return [ADDR_TAG_IPV4, ...octets.map(Number), (port >>> 8) & 0xff, port & 0xff];
    }
  }
  const v6 = /^ws:\/\/\[([0-9a-fA-F:]+)\]:(\d{1,5})$/.exec(addr);
  if (v6) {
    const bytes = parseIpv6(v6[1]!);
    const port = Number(v6[2]);
    if (bytes && port <= 65535) return [ADDR_TAG_IPV6, ...bytes, (port >>> 8) & 0xff, port & 0xff];
  }
  const raw = new TextEncoder().encode(addr);
  if (raw.length > 255) throw new Error(`addr is too long to encode (${raw.length} bytes): ${addr}`);
  return [ADDR_TAG_URL, raw.length, ...raw];
}

/** 16 bytes for a plain hex IPv6 address (with at most one `::`), else null. */
function parseIpv6(text: string): number[] | null {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(":") : []);
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    out.push((n >>> 8) & 0xff, n & 0xff);
  }
  return out;
}

// --- bytes -------------------------------------------------------------------

/** RFC 5952 canonical compressed form — matches Python's `str(IPv6Address(...))`. */
function formatIpv6(bytes: Uint8Array): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i]! << 8) | bytes[i + 1]!);

  // Longest run of zero groups (length >= 2) to compress; first such run wins on a tie.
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

/** URL-safe, unpadded base64 — matches `sleap_connect.auth.keypair` / `identity.ts`. */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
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
 * `base64.b32decode` performs on sleap-connect's own (unpadded) output.
 */
function base32Decode(input: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new PairCodeError(MSG_INCOMPLETE, "incomplete");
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
