/**
 * `shortCode.ts` / `shortCodeSpake.ts`: short pairing codes.
 *
 * `tests/fixtures/short_code_vectors.json` is a byte-for-byte copy of
 * sleap-connect's `tests/protocol_v1/short_code_vectors.json`, made with
 * python-spake2. The TypeScript SPAKE2 must reproduce every message and key,
 * which is what lets a Python worker and this app agree on a key.
 *
 * Flows run against an in-memory mailbox, or a real local service when
 * `SLEAP_CODES_TEST_URL` is set. Nothing here reaches a deployed service.
 */
import { afterEach, describe, expect, it } from "../bun-test";
import vectors from "../fixtures/short_code_vectors.json";
import {
  CODES_URL_STORAGE_KEY,
  CodesClient,
  ShortCodeError,
  type ShortCodeErrorKind,
  confirmTag,
  fromHex,
  getCodesUrl,
  resolveCodesUrl,
  DEFAULT_CODES_URL,
  isShortCode,
  makeShortCode,
  newSpake,
  normalizeShortCode,
  parseShortCode,
  seal,
  toHex,
  unseal,
  wordsDigestHex,
} from "@/lib/protocolV1/shortCode";
import { passwordToScalar, scalarToBytesLE, Spake2Error, SPAKE2_M_HEX, SPAKE2_N_HEX } from "@/lib/protocolV1/shortCodeSpake";
import { EVEN_WORDS, ODD_WORDS } from "@/lib/protocolV1/shortCodeWords";
import { FakeCodesService } from "./fakeCodesService";

const LONG = "sleap-aebqcaz7xmplelongcodeforthetests";
const utf8 = new TextEncoder();

function entropy(hex: string) {
  const data = fromHex(hex);
  return (n: number) => {
    expect(n).toBe(data.length);
    return data;
  };
}

async function expectKind(p: Promise<unknown>, kind: ShortCodeErrorKind) {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ShortCodeError);
    expect((err as ShortCodeError).kind).toBe(kind);
    return err as ShortCodeError;
  }
  throw new Error(`expected a ShortCodeError(${kind})`);
}

describe("format", () => {
  it("has the PGP word lists, identical to sleap-connect's", () => {
    expect(ODD_WORDS.length).toBe(256);
    expect(EVEN_WORDS.length).toBe(256);
    expect(new Set([...ODD_WORDS, ...EVEN_WORDS]).size).toBe(512);
    expect(wordsDigestHex()).toBe(vectors.words_sha256);
  });

  it("normalizes like sleap-connect", () => {
    for (const c of vectors.normalize) expect(normalizeShortCode(c.in)).toBe(c.out);
  });

  it("makes codes that parse back", () => {
    for (let i = 0; i < 200; i++) {
      const code = makeShortCode(1 + (i % 9999));
      expect(parseShortCode(code).code).toBe(code);
    }
  });

  it("names a misspelled or swapped word without calling the service", () => {
    expect(() => parseShortCode("7-guitarist-revenj")).toThrow(/revenj/);
    try {
      parseShortCode("7-revenge-guitarist");
    } catch (err) {
      expect((err as ShortCodeError).kind).toBe("bad_word");
      expect((err as Error).message).toMatch(/swapped/);
    }
    for (const bad of ["0-guitarist-revenge", "07-guitarist-revenge", "7-guitarist", "", "sleap-abc"]) {
      expect(() => parseShortCode(bad)).toThrow(ShortCodeError);
    }
  });

  it("tells a short code from a long one", () => {
    expect(isShortCode("7-guitarist-revenge")).toBe(true);
    expect(isShortCode(" 42 Guitarist Revenge ")).toBe(true);
    expect(isShortCode("sleap-aebqcaz7xmplelongcode")).toBe(false);
    expect(isShortCode("sleap1abcdef")).toBe(false);
    expect(isShortCode('{"node_id":"x"}')).toBe(false);
  });
});

describe("SPAKE2 matches python-spake2 byte for byte", () => {
  it("has the same M and N", () => {
    expect(SPAKE2_M_HEX).toBe(vectors.M);
    expect(SPAKE2_N_HEX).toBe(vectors.N);
  });

  it("derives the same password scalars", () => {
    for (const p of vectors.password_scalars) {
      expect(toHex(scalarToBytesLE(passwordToScalar(utf8.encode(p.code))))).toBe(p.scalar_le);
    }
  });

  for (const run of vectors.runs) {
    it(`reproduces run ${run.label}`, async () => {
      const a = newSpake("A", run.maker_code, entropy(run.maker_entropy));
      const b = newSpake("B", run.claimer_code, entropy(run.claimer_entropy));
      const msgA = a.start();
      const msgB = b.start();
      expect(toHex(msgA)).toBe(run.msg_a);
      expect(toHex(msgB)).toBe(run.msg_b);
      const keyA = a.finish(msgB);
      const keyB = b.finish(msgA);
      expect(toHex(keyA)).toBe(run.key_a);
      expect(toHex(keyB)).toBe(run.key_b);
      expect(toHex(keyA) === toHex(keyB)).toBe(run.match);
      expect(toHex(confirmTag(keyB))).toBe(run.confirm_b);
      if (run.match && "payload" in run) {
        const r = run as typeof run & { nonce: string; payload: string; long_code: string };
        const blob = await seal(keyA, r.long_code, fromHex(r.nonce));
        expect(toHex(blob)).toBe(r.payload);
        expect(await unseal(keyB, blob)).toBe(r.long_code);
      }
    });
  }

  it("rejects bad inbound messages", () => {
    const run = vectors.runs[0];
    const mk = () => {
      const s = newSpake("A", run.maker_code, entropy(run.maker_entropy));
      s.start();
      return s;
    };
    const msgA = fromHex(run.msg_a);
    expect(() => mk().finish(msgA)).toThrow(Spake2Error); // Same side.
    const notPoint = new Uint8Array(33).fill(0xff);
    notPoint[0] = 0x42;
    expect(() => mk().finish(notPoint)).toThrow(Spake2Error);
    const identity = new Uint8Array(33);
    identity[0] = 0x42;
    identity[1] = 1; // Encoded neutral element (0, 1).
    expect(() => mk().finish(identity)).toThrow(Spake2Error);
    expect(() => mk().finish(new Uint8Array(10))).toThrow(Spake2Error);
  });

  it("rejects a tampered or wrongly keyed payload", async () => {
    const key = new Uint8Array(32).fill(7);
    const blob = await seal(key, LONG);
    expect(await unseal(key, blob)).toBe(LONG);
    await expectKind(unseal(new Uint8Array(32), blob), "protocol");
    blob[blob.length - 1] ^= 1;
    await expectKind(unseal(key, blob), "protocol");
  });
});

describe("getCodesUrl", () => {
  afterEach(() => localStorage.removeItem(CODES_URL_STORAGE_KEY));

  it("is off without a build URL or override", () => {
    expect(getCodesUrl()).toBeNull();
  });

  it("takes the localStorage override, without a trailing slash", () => {
    localStorage.setItem(CODES_URL_STORAGE_KEY, " http://127.0.0.1:9650/ ");
    expect(getCodesUrl()).toBe("http://127.0.0.1:9650");
  });

  it("is turned off by an `off` override", () => {
    localStorage.setItem(CODES_URL_STORAGE_KEY, "off");
    expect(getCodesUrl()).toBeNull();
  });
});

describe("resolveCodesUrl", () => {
  it("defaults to codes.sleap.ai in a build with SLEAP_CODES_URL unset", () => {
    expect(resolveCodesUrl("", null)).toBe("https://codes.sleap.ai");
    expect(DEFAULT_CODES_URL).toBe("https://codes.sleap.ai");
  });

  it("takes the build's URL, or an off word", () => {
    expect(resolveCodesUrl("", "http://127.0.0.1:9650/")).toBe("http://127.0.0.1:9650");
    for (const off of ["", " ", "off", "OFF", "0", "false", "no", "none"]) {
      expect(resolveCodesUrl("", off)).toBeNull();
    }
  });

  it("lets a non-empty override win over the build", () => {
    expect(resolveCodesUrl("http://127.0.0.1:9650", null)).toBe("http://127.0.0.1:9650");
    expect(resolveCodesUrl("off", "https://codes.sleap.ai")).toBeNull();
    expect(resolveCodesUrl("  ", "http://x")).toBe("http://x");
  });

  it("is off outside a Vite build (unit tests never reach the real service)", () => {
    expect(resolveCodesUrl("", undefined)).toBeNull();
  });
});

const realUrl = process.env.SLEAP_CODES_TEST_URL;

describe(`flows (${realUrl ? `real service at ${realUrl}` : "in-memory mailbox"})`, () => {
  const setup = () => {
    const fake = new FakeCodesService();
    const client = () =>
      realUrl
        ? new CodesClient(realUrl, { pollWaitSecs: 2, httpTimeoutMs: 5000 })
        : new CodesClient(fake.url, { fetch: fake.fetch, pollWaitSecs: 2, httpTimeoutMs: 5000 });
    return { fake, client };
  };

  it("hands over the long code", async () => {
    const { client } = setup();
    const offer = await client().offer(LONG, 60);
    parseShortCode(offer.code);
    const waiting = offer.wait();
    expect(await client().redeem(offer.code)).toBe(LONG);
    await waiting;
  });

  it("accepts sloppy typing", async () => {
    const { client } = setup();
    const offer = await client().offer(LONG, 60);
    const waiting = offer.wait();
    expect(await client().redeem(`  ${offer.code.toUpperCase().replace(/-/g, " ")}\n`)).toBe(LONG);
    await waiting;
  });

  it("burns the code on a wrong guess, on both sides", async () => {
    const { client } = setup();
    const offer = await client().offer(LONG, 60);
    const waiting = expectKind(offer.wait(), "bad_code");
    const [n, odd, even] = offer.code.split("-");
    const wrong = EVEN_WORDS.find((w) => w !== even)!;
    await expectKind(client().redeem(`${n}-${odd}-${wrong}`), "bad_code");
    await waiting;
    await expectKind(client().redeem(offer.code), "no_such_code");
  });

  it("works once", async () => {
    const { client } = setup();
    const offer = await client().offer(LONG, 60);
    const waiting = offer.wait();
    expect(await client().redeem(offer.code)).toBe(LONG);
    await waiting;
    await expectKind(client().redeem(offer.code), "no_such_code");
  });

  it("is withdrawn by cancel", async () => {
    const { client } = setup();
    const offer = await client().offer(LONG, 60);
    const waiting = expectKind(offer.wait(), "cancelled");
    await offer.cancel();
    await waiting;
    await expectKind(client().redeem(offer.code), "no_such_code");
  });

  it.skipIf(!!realUrl)("expires", async () => {
    const { fake, client } = setup();
    const offer = await client().offer(LONG, 60);
    const waiting = expectKind(offer.wait(), "expired");
    const sid = [...fake.sessions.keys()][0];
    fake.expireNow(sid);
    await waiting;
    await expectKind(client().redeem(offer.code), "no_such_code");
  });

  it.skipIf(!!realUrl)("never calls the service for a misspelled word", async () => {
    const { fake, client } = setup();
    await expectKind(client().redeem("7-guitarist-revenj"), "bad_word");
    expect(fake.claims).toBe(0);
  });

  it.skipIf(!!realUrl)("maps rate limits and outages", async () => {
    const { fake, client } = setup();
    fake.forceStatus = 429;
    await expectKind(client().redeem("7-guitarist-revenge"), "rate_limited");
    fake.forceStatus = 503;
    await expectKind(client().offer(LONG), "unreachable");
  });

  it("says the service is unreachable", async () => {
    const c = new CodesClient("http://codes.invalid", {
      fetch: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    const err = await expectKind(c.offer(LONG), "unreachable");
    expect(err.message).toMatch(/long sleap-/);
  });
});
