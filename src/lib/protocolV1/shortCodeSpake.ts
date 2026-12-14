/**
 * SPAKE2 on Ed25519, byte-compatible with python-spake2 0.9 (the reference
 * magic-wormhole and sleap-connect use), asymmetric sides A and B.
 *
 * python-spake2's construction, which this mirrors exactly:
 * - password scalar w = int_be(HKDF-SHA256(pw, salt="", info="SPAKE2 pw", 48)) mod L
 * - M, N = its "arbitrary elements" for seeds "M" and "N" (pinned below; the
 *   shared test vectors check them against Python)
 * - side A: X = x·G, sends "A" ‖ enc(X + w·M); side B: "B" ‖ enc(Y + w·N)
 * - K = x·(Y* − w·N) (A) or y·(X* − w·M) (B)
 * - key = SHA256(SHA256(pw) ‖ SHA256(idA) ‖ SHA256(idB) ‖ X* ‖ Y* ‖ enc(K))
 * - a random scalar is 64 random bytes, big-endian, mod L
 *
 * `tests/fixtures/short_code_vectors.json` (made by sleap-connect with
 * python-spake2) pins every byte.
 */

import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";

const Point = ed25519.Point;
type Pt = InstanceType<typeof Point>;
const L = ed25519.CURVE.n;

/** python-spake2's M and N for Ed25519 (`ParamsEd25519.M/N.to_bytes()`). */
export const SPAKE2_M_HEX = "15cfd18e385952982b6a8f8c7854963b58e34388c8e6dae891db756481a02312";
export const SPAKE2_N_HEX = "f04f2e7eb734b2a8f8b472eaf9c3c632576ac64aea650b496a8a20ff00e583c3";

let mn: { M: Pt; N: Pt } | null = null;
function points(): { M: Pt; N: Pt } {
  if (!mn) mn = { M: Point.fromHex(SPAKE2_M_HEX), N: Point.fromHex(SPAKE2_N_HEX) };
  return mn;
}

const SIDE_A = 0x41; // "A"
const SIDE_B = 0x42; // "B"

export class Spake2Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Spake2Error";
  }
}

function beToBigint(bytes: Uint8Array): bigint {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return n;
}

function mod(n: bigint): bigint {
  const r = n % L;
  return r < 0n ? r + L : r;
}

const utf8 = new TextEncoder();

/** python-spake2's `password_to_scalar` for Ed25519. */
export function passwordToScalar(pw: Uint8Array): bigint {
  return mod(beToBigint(hkdf(sha256, pw, new Uint8Array(0), utf8.encode("SPAKE2 pw"), 48)));
}

/** python-spake2's `scalar_to_bytes`: 32 bytes little-endian. */
export function scalarToBytesLE(s: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let n = mod(s);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function mul(p: Pt, s: bigint): Pt {
  const k = mod(s);
  if (k === 0n) throw new Spake2Error("zero scalar");
  return p.multiply(k);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function defaultEntropy(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** One side of a SPAKE2 run. Call `start` once, then `finish` once. */
export class Spake2 {
  private readonly pw: Uint8Array;
  private readonly w: bigint;
  private xy = 0n;
  private outbound: Uint8Array | null = null;
  private finished = false;

  constructor(
    private readonly side: "A" | "B",
    password: Uint8Array,
    private readonly idA: Uint8Array,
    private readonly idB: Uint8Array,
    private readonly entropy: (n: number) => Uint8Array = defaultEntropy,
  ) {
    this.pw = password;
    this.w = passwordToScalar(password);
  }

  /** The message to send: the side byte, then the 32-byte blinded point. */
  start(): Uint8Array {
    if (this.outbound) throw new Spake2Error("start() can only be called once");
    const { M, N } = points();
    this.xy = mod(beToBigint(this.entropy(64)));
    const blind = this.side === "A" ? M : N;
    const elem = mul(Point.BASE, this.xy).add(mul(blind, this.w));
    this.outbound = elem.toBytes();
    return concat(Uint8Array.of(this.side === "A" ? SIDE_A : SIDE_B), this.outbound);
  }

  /** The shared 32-byte key, given the other side's message. */
  finish(inbound: Uint8Array): Uint8Array {
    if (!this.outbound) throw new Spake2Error("call start() first");
    if (this.finished) throw new Spake2Error("finish() can only be called once");
    this.finished = true;
    if (inbound.length !== 33) throw new Spake2Error("bad message length");
    const theirSide = inbound[0];
    if (theirSide !== SIDE_A && theirSide !== SIDE_B) throw new Spake2Error("unknown side");
    if (theirSide === (this.side === "A" ? SIDE_A : SIDE_B)) {
      throw new Spake2Error("message from the same side");
    }
    const msg = inbound.subarray(1);
    let elem: Pt;
    try {
      elem = Point.fromBytes(msg);
    } catch {
      throw new Spake2Error("not a curve point");
    }
    if (elem.is0() || !elem.isTorsionFree()) throw new Spake2Error("point not in the group");
    if (equalBytes(elem.toBytes(), this.outbound)) throw new Spake2Error("reflected message");

    const { M, N } = points();
    const unblind = this.side === "A" ? N : M;
    const K = elem.add(mul(unblind, L - this.w)).multiply(this.xy);
    // The transcript uses the bytes as received (python-spake2 does too).
    const xMsg = this.side === "A" ? this.outbound : msg;
    const yMsg = this.side === "A" ? msg : this.outbound;
    return sha256(
      concat(sha256(this.pw), sha256(this.idA), sha256(this.idB), xMsg, yMsg, K.toBytes()),
    );
  }
}
