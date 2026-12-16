/**
 * Short pairing codes (`7-guitarist-revenge`), magic-wormhole style.
 *
 * A short code stands in for a long `sleap-…` code (`pairCode.ts`). The side
 * holding a long code (the *maker*) gets a nameplate from the sleap-codes
 * mailbox, picks two words and shows `<nameplate>-<odd word>-<even word>`.
 * The other side (the *claimer*) types it. Both run SPAKE2 with the code as
 * the password, and the maker sends its long code encrypted under the shared
 * key. The claimer then does exactly what it does with a pasted long code, so
 * short codes add no new pairing path.
 *
 * The mailbox (talmolab/sleap-connect-server, `codes/`) never sees the words
 * or a key. A wrong guess burns the code, and codes expire. The service is
 * `https://codes.sleap.ai` unless configured otherwise (`getCodesUrl`); the
 * long code always works, and is what's shown when the service can't be
 * reached.
 *
 * Mirrors sleap-connect's `sleap_connect/protocol_v1/short_code.py`; the
 * shared vectors (`tests/fixtures/short_code_vectors.json`) pin the bytes.
 */

import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { EVEN_WORDS, ODD_WORDS } from "./shortCodeWords";
import { Spake2 } from "./shortCodeSpake";

export const ID_MAKER = "sleap-codes/maker";
export const ID_CLAIMER = "sleap-codes/claimer";
const INFO_CONFIRM = "sleap-codes v1 confirm claimer";
const INFO_PAYLOAD = "sleap-codes v1 payload";
const PROTOCOL_VERSION = 1;
const NONCE_LEN = 12;

export const MAX_TTL_SECS = 600;
export const CLAIM_TIMEOUT_MS = 60_000;
const POLL_WAIT_SECS = 20;
const HTTP_TIMEOUT_MS = 10_000;
/**
 * Making a code gives up after this, so a service that's down (or not
 * deployed yet) costs a few seconds before the long code is shown instead.
 */
const ALLOCATE_TIMEOUT_MS = 4_000;

/** The short-code service used unless the build or `sleap.codesUrl` says otherwise. */
export const DEFAULT_CODES_URL = "https://codes.sleap.ai";
/** Values (case ignored) that turn short codes off, like sleap-connect's `SLEAP_CODES_URL`. */
const OFF_VALUES = new Set(["", "off", "0", "false", "no", "none"]);

/** `localStorage` key that overrides the build's service URL (`off` turns short codes off). */
export const CODES_URL_STORAGE_KEY = "sleap.codesUrl";

export const MSG_BAD_CODE_CLAIMER =
  "That code didn't match. Check it, or get a new one (it only works once).";
export const MSG_BAD_CODE_MAKER =
  "Someone entered this short code with the wrong words, so it's been cancelled. The long code still works.";
export const MSG_NO_SUCH_CODE = "That code has expired or was already used. Get a new one.";
export const MSG_EXPIRED = "The short code expired.";
export const MSG_RATE_LIMITED = "Too many tries. Wait a minute, then try again.";
export const MSG_SHORT_CODES_OFF =
  "That's a short code, but short codes are off in this version of SLEAP. Paste the worker's long sleap-… code instead.";
export const MSG_NOT_A_SHORT_CODE =
  "A short code looks like 7-guitarist-revenge: a number and two words.";

export type ShortCodeErrorKind =
  | "not_a_code"
  | "bad_word"
  | "no_such_code"
  | "bad_code"
  | "expired"
  | "rate_limited"
  | "unreachable"
  | "off"
  | "cancelled"
  | "protocol";

export class ShortCodeError extends Error {
  constructor(
    message: string,
    readonly kind: ShortCodeErrorKind = "protocol",
  ) {
    super(message);
    this.name = "ShortCodeError";
  }
}

// -- configuration ------------------------------------------------------------

/** The build's setting: a URL or an off word, `null` = default, `undefined` = not a Vite build. */
function buildCodesUrl(): string | null | undefined {
  // Not defined under `bun test` (no Vite): `typeof` keeps that safe, and
  // tests then never reach the real service unless they opt in.
  return typeof __SLEAP_CODES_URL__ === "undefined" ? undefined : __SLEAP_CODES_URL__;
}

function parseCodesUrl(raw: string): string | null {
  const v = raw.trim();
  if (OFF_VALUES.has(v.toLowerCase())) return null;
  return v.replace(/\/+$/, "");
}

/**
 * The short-code service URL, or `null` when short codes are off.
 *
 * A non-empty `localStorage` override (`sleap.codesUrl`: a URL, or `off`)
 * wins. Then the build's `SLEAP_CODES_URL` / `VITE_SLEAP_CODES_URL`: a URL,
 * or empty / `off` for none. Unset: {@link DEFAULT_CODES_URL}. Outside a Vite
 * build (unit tests) it is off unless overridden.
 */
export function getCodesUrl(): string | null {
  let override = "";
  try {
    override = globalThis.localStorage?.getItem(CODES_URL_STORAGE_KEY) ?? "";
  } catch {
    override = "";
  }
  return resolveCodesUrl(override, buildCodesUrl());
}

/** {@link getCodesUrl}'s rule, given the override and the build's setting. */
export function resolveCodesUrl(override: string, built: string | null | undefined): string | null {
  if (override.trim()) return parseCodesUrl(override);
  if (built === undefined) return null;
  if (built === null) return DEFAULT_CODES_URL;
  return parseCodesUrl(built);
}

// -- the code itself ------------------------------------------------------------

const ODD = new Set(ODD_WORDS);
const EVEN = new Set(EVEN_WORDS);
const SHAPE_RE = /^([1-9][0-9]{0,5})-([a-z]+)-([a-z]+)$/;

/** Trim, lowercase and join on single `-` (`7 Guitarist_revenge` works). */
export function normalizeShortCode(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Whether `raw` has a short code's shape (the words aren't checked). */
export function isShortCode(raw: string): boolean {
  return SHAPE_RE.test(normalizeShortCode(raw));
}

function randomIndex(n: number): number {
  // n is 256: one random byte is exactly uniform.
  return crypto.getRandomValues(new Uint8Array(1))[0] % n;
}

/** `<nameplate>-<odd word>-<even word>` with words picked at random. */
export function makeShortCode(
  nameplate: number,
  pick: (n: number) => number = randomIndex,
): string {
  return `${nameplate}-${ODD_WORDS[pick(ODD_WORDS.length)]}-${EVEN_WORDS[pick(EVEN_WORDS.length)]}`;
}

/**
 * Check a typed short code before touching the service, so a typo never
 * burns it. Returns the nameplate and the normalized code.
 */
export function parseShortCode(raw: string): { nameplate: number; code: string } {
  const code = normalizeShortCode(raw);
  const m = SHAPE_RE.exec(code);
  if (!m) throw new ShortCodeError(MSG_NOT_A_SHORT_CODE, "not_a_code");
  const checks: [string, Set<string>, Set<string>][] = [
    [m[2], ODD, EVEN],
    [m[3], EVEN, ODD],
  ];
  for (const [word, words, other] of checks) {
    if (!words.has(word)) {
      const hint = other.has(word) ? " (the two words may be swapped)" : "";
      throw new ShortCodeError(
        `'${word}' isn't one of the code's words${hint}. Check the spelling.`,
        "bad_word",
      );
    }
  }
  return { nameplate: Number(m[1]), code };
}

/** SHA-256 of both word lists (pinned by the shared vectors). */
export function wordsDigestHex(): string {
  const joined = ODD_WORDS.join("\n") + "\n\n" + EVEN_WORDS.join("\n");
  return toHex(sha256(utf8.encode(joined)));
}

// -- crypto -----------------------------------------------------------------------

const utf8 = new TextEncoder();
const utf8d = new TextDecoder();

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function fromHex(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function b64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

function unb64(text: unknown): Uint8Array {
  if (typeof text !== "string") throw new ShortCodeError("Unexpected pairing message.");
  try {
    const s = atob(text);
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  } catch {
    throw new ShortCodeError("Unexpected pairing message.");
  }
}

function derive(key: Uint8Array, info: string): Uint8Array {
  return hkdf(sha256, key, new Uint8Array(0), utf8.encode(info), 32);
}

/** What the claimer sends to prove it has the same key. */
export function confirmTag(key: Uint8Array): Uint8Array {
  return derive(key, INFO_CONFIRM);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function aesKey(key: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", derive(key, INFO_PAYLOAD) as BufferSource, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** `nonce ‖ AES-256-GCM` of `{"v":1,"long_code":…}`. */
export async function seal(
  key: Uint8Array,
  longCode: string,
  nonce: Uint8Array = crypto.getRandomValues(new Uint8Array(NONCE_LEN)),
): Promise<Uint8Array> {
  const plaintext = utf8.encode(JSON.stringify({ v: PROTOCOL_VERSION, long_code: longCode }));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource, additionalData: utf8.encode(INFO_PAYLOAD) },
      await aesKey(key),
      plaintext as BufferSource,
    ),
  );
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce);
  out.set(ct, nonce.length);
  return out;
}

/** The long code in a sealed payload. */
export async function unseal(key: Uint8Array, blob: Uint8Array): Promise<string> {
  let longCode: unknown;
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: blob.subarray(0, NONCE_LEN) as BufferSource,
        additionalData: utf8.encode(INFO_PAYLOAD),
      },
      await aesKey(key),
      blob.subarray(NONCE_LEN) as BufferSource,
    );
    longCode = (JSON.parse(utf8d.decode(plain)) as { long_code?: unknown }).long_code;
  } catch {
    throw new ShortCodeError("The pairing reply couldn't be read.");
  }
  if (typeof longCode !== "string" || !longCode) {
    throw new ShortCodeError("The pairing reply was empty.");
  }
  return longCode;
}

export function newSpake(
  side: "A" | "B",
  code: string,
  entropy?: (n: number) => Uint8Array,
): Spake2 {
  return new Spake2(side, utf8.encode(code), utf8.encode(ID_MAKER), utf8.encode(ID_CLAIMER), entropy);
}

function parseMessage(body: string): Record<string, unknown> {
  let msg: unknown;
  try {
    msg = JSON.parse(body);
  } catch {
    throw new ShortCodeError("Unexpected pairing message.");
  }
  if (!msg || typeof msg !== "object" || (msg as { v?: unknown }).v !== PROTOCOL_VERSION) {
    throw new ShortCodeError(
      "The other side uses a different short-code version. Use the long sleap-… code instead.",
    );
  }
  return msg as Record<string, unknown>;
}

// -- the mailbox client ------------------------------------------------------------

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface Session {
  id: string;
  token: string;
  seen: number;
}

export interface CodesClientOptions {
  fetch?: FetchLike;
  pollWaitSecs?: number;
  httpTimeoutMs?: number;
}

function closedError(reason: string | null | undefined, maker: boolean): ShortCodeError {
  if (reason === "bad_code") {
    return new ShortCodeError(maker ? MSG_BAD_CODE_MAKER : MSG_BAD_CODE_CLAIMER, "bad_code");
  }
  if (reason === "expired" || !reason) {
    return new ShortCodeError(maker ? MSG_EXPIRED : MSG_NO_SUCH_CODE, "expired");
  }
  return new ShortCodeError(
    maker ? "The other side cancelled." : "The other side cancelled. Get a new code.",
    "cancelled",
  );
}

function errorText(data: unknown): string {
  const m = (data as { message?: unknown } | null)?.message;
  return typeof m === "string" ? m : "The pairing service gave an unexpected answer.";
}

/** Talks to the sleap-codes mailbox at `baseUrl`. */
export class CodesClient {
  readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly pollWaitSecs: number;
  private readonly httpTimeoutMs: number;

  constructor(baseUrl: string, opts: CodesClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.pollWaitSecs = opts.pollWaitSecs ?? POLL_WAIT_SECS;
    this.httpTimeoutMs = opts.httpTimeoutMs ?? HTTP_TIMEOUT_MS;
  }

  private async request(
    method: string,
    path: string,
    opts: {
      token?: string;
      body?: unknown;
      extraWaitMs?: number;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<{ status: number; data: unknown }> {
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    const ctrl = new AbortController();
    const timer = setTimeout(
      () => ctrl.abort(),
      (opts.timeoutMs ?? this.httpTimeoutMs) + (opts.extraWaitMs ?? 0),
    );
    const onAbort = () => ctrl.abort();
    opts.signal?.addEventListener("abort", onAbort);
    try {
      const resp = await this.fetchFn(this.baseUrl + path, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: ctrl.signal,
      });
      const text = await resp.text();
      const data: unknown = text ? JSON.parse(text) : null;
      if (resp.status === 429) throw new ShortCodeError(MSG_RATE_LIMITED, "rate_limited");
      if (resp.status >= 500) {
        throw new ShortCodeError(
          "The pairing service is busy. Use the long sleap-… code instead.",
          "unreachable",
        );
      }
      return { status: resp.status, data };
    } catch (err) {
      if (err instanceof ShortCodeError) throw err;
      if (opts.signal?.aborted) throw new ShortCodeError("Cancelled.", "cancelled");
      throw new ShortCodeError(
        `Can't reach the pairing service (${this.baseUrl}). Use the long sleap-… code instead.`,
        "unreachable",
      );
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** @internal */
  async postMessage(s: Session, msg: object, signal?: AbortSignal): Promise<void> {
    const { status, data } = await this.request("POST", `/v1/sessions/${s.id}/messages`, {
      token: s.token,
      body: { body: JSON.stringify(msg) },
      signal,
    });
    if (status === 409) throw new ShortCodeError(MSG_NO_SUCH_CODE, "no_such_code");
    if (status !== 201) throw new ShortCodeError(errorText(data));
  }

  /** @internal The peer's next message, or `{ reason }` once the session closed. */
  async nextMessage(
    s: Session,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ msg: Record<string, unknown> } | { reason: string }> {
    for (;;) {
      if (signal?.aborted) throw new ShortCodeError("Cancelled.", "cancelled");
      const leftMs = deadline - Date.now();
      if (leftMs <= 0) return { reason: "expired" };
      const wait = Math.max(0, Math.min(this.pollWaitSecs, leftMs / 1000));
      const { status, data } = await this.request(
        "GET",
        `/v1/sessions/${s.id}/messages?after=${s.seen}&wait=${wait.toFixed(1)}`,
        { token: s.token, extraWaitMs: wait * 1000, signal },
      );
      if (status === 404) return { reason: "expired" };
      if (status !== 200 || !data || typeof data !== "object") {
        throw new ShortCodeError(errorText(data));
      }
      const d = data as {
        messages?: { seq: number; body: string }[];
        closed?: boolean;
        reason?: string | null;
      };
      const first = d.messages?.[0];
      if (first) {
        s.seen = Number(first.seq);
        return { msg: parseMessage(first.body) };
      }
      if (d.closed) return { reason: d.reason || "expired" };
    }
  }

  async close(s: Session, reason: "done" | "bad_code" | "cancelled"): Promise<void> {
    try {
      await this.request("DELETE", `/v1/sessions/${s.id}`, { token: s.token, body: { reason } });
    } catch {
      // Best effort: the service expires it anyway.
    }
  }

  /**
   * Put `longCode` on offer under a fresh short code. Resolves once the code
   * exists; `ShortCodeOffer.wait` then hands the long code to whoever claims
   * it with the right words.
   */
  async offer(
    longCode: string,
    ttlSecs = 300,
    opts: { entropy?: (n: number) => Uint8Array; pick?: (n: number) => number } = {},
  ): Promise<ShortCodeOffer> {
    const ttl = Math.max(1, Math.min(Math.floor(ttlSecs), MAX_TTL_SECS));
    const { status, data } = await this.request("POST", "/v1/codes", {
      body: { ttl },
      timeoutMs: Math.min(this.httpTimeoutMs, ALLOCATE_TIMEOUT_MS),
    });
    const d = data as { nameplate?: number; session?: string; token?: string; expires_in?: number };
    if (status !== 201 || !d?.session || !d.token || !d.nameplate) {
      throw new ShortCodeError(errorText(data), "unreachable");
    }
    const session: Session = { id: d.session, token: d.token, seen: 0 };
    const code = makeShortCode(d.nameplate, opts.pick);
    const spake = newSpake("A", code, opts.entropy);
    try {
      await this.postMessage(session, { v: PROTOCOL_VERSION, pake: b64(spake.start()) });
    } catch (err) {
      await this.close(session, "cancelled");
      throw err;
    }
    return new ShortCodeOffer(this, code, longCode, d.expires_in ?? ttl, session, spake);
  }

  /**
   * Claim a short code and return the long `sleap-…` code it stands for.
   * `bad_code` means the words were wrong and the code is now burnt.
   */
  async redeem(
    raw: string,
    opts: { timeoutMs?: number; signal?: AbortSignal; entropy?: (n: number) => Uint8Array } = {},
  ): Promise<string> {
    const { nameplate, code } = parseShortCode(raw);
    const { status, data } = await this.request("POST", `/v1/codes/${nameplate}/claim`, {
      signal: opts.signal,
    });
    if (status === 404) throw new ShortCodeError(MSG_NO_SUCH_CODE, "no_such_code");
    const d = data as { session?: string; token?: string };
    if (status !== 200 || !d?.session || !d.token) throw new ShortCodeError(errorText(data));
    const session: Session = { id: d.session, token: d.token, seen: 0 };
    const deadline = Date.now() + (opts.timeoutMs ?? CLAIM_TIMEOUT_MS);
    let done = false;
    try {
      const first = await this.nextMessage(session, deadline, opts.signal);
      if (!("msg" in first)) throw closedError(first.reason, false);
      const spake = newSpake("B", code, opts.entropy);
      const outbound = spake.start();
      let key: Uint8Array;
      try {
        key = spake.finish(unb64(first.msg.pake));
      } catch (err) {
        if (err instanceof ShortCodeError) throw err;
        throw new ShortCodeError("Unexpected pairing message.");
      }
      await this.postMessage(
        session,
        { v: PROTOCOL_VERSION, pake: b64(outbound), confirm: b64(confirmTag(key)) },
        opts.signal,
      );
      const second = await this.nextMessage(session, deadline, opts.signal);
      if (!("msg" in second)) throw closedError(second.reason, false);
      const longCode = await unseal(key, unb64(second.msg.payload));
      done = true;
      return longCode;
    } finally {
      await this.close(session, done ? "done" : "cancelled");
    }
  }
}

/** A short code on offer (maker side). */
export class ShortCodeOffer {
  private cancelled = false;
  private readonly abort = new AbortController();

  constructor(
    private readonly client: CodesClient,
    readonly code: string,
    readonly longCode: string,
    readonly expiresInSecs: number,
    private readonly session: Session,
    private readonly spake: Spake2,
  ) {}

  /**
   * Hand the long code to a claimer with the right words; resolves once it's
   * sent. Rejects with `bad_code` (wrong words, code burnt), `expired`,
   * `cancelled`, `unreachable`…
   */
  async wait(): Promise<void> {
    const deadline = Date.now() + (this.expiresInSecs + 150) * 1000;
    const signal = this.abort.signal;
    let closeWith: "done" | "bad_code" | "cancelled" | null = "cancelled";
    try {
      const first = await this.client.nextMessage(this.session, deadline, signal);
      if (!("msg" in first)) {
        closeWith = null;
        throw closedError(first.reason, true);
      }
      let key: Uint8Array | null = null;
      let theirs: Uint8Array = new Uint8Array(0);
      try {
        key = this.spake.finish(unb64(first.msg.pake));
        theirs = unb64(first.msg.confirm);
      } catch {
        key = null;
      }
      if (!key || !equalBytes(theirs, confirmTag(key))) {
        closeWith = "bad_code";
        throw new ShortCodeError(MSG_BAD_CODE_MAKER, "bad_code");
      }
      await this.client.postMessage(
        this.session,
        { v: PROTOCOL_VERSION, payload: b64(await seal(key, this.longCode)) },
        signal,
      );
      closeWith = "done";
    } finally {
      if (closeWith) await this.client.close(this.session, closeWith);
    }
  }

  /** Withdraw the code (it stops working at once). */
  async cancel(): Promise<void> {
    if (this.cancelled) return;
    this.cancelled = true;
    this.abort.abort();
    await this.client.close(this.session, "cancelled");
  }
}
