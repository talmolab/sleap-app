/**
 * `pairCode.ts`: the one pairing-code format (`sleap-`, version 3) plus the
 * old `sleap1`/`sleap2` codes it still reads.
 *
 * `tests/fixtures/shared_pair_codes.json` is a byte-for-byte copy of
 * sleap-connect's `tests/protocol_v1/shared_pair_codes.json`. Both suites
 * decode (and re-encode) the same codes and must agree on every field, so a
 * format drift between Python and TypeScript fails here.
 */
import { describe, it, expect } from "../bun-test";
import {
  checkNotExpired,
  codeToInvite,
  codeToTicket,
  decodeAnyCode,
  decodePairCode,
  decodePairInvite,
  encodePairCode,
  encodePairInvite,
  isCodeExpired,
  isPairCode,
  MSG_EXPIRED_SLEAP_CODE,
  MSG_EXPIRED_WORKER_CODE,
  MSG_INCOMPLETE,
  MSG_SLEAP_CODE_IN_SLEAP,
  MSG_WORKER_CODE_ON_WORKER,
  PairCodeError,
  RELAY_TABLE,
  type DecodedCode,
  type PairCodeErrorKind,
} from "@/lib/protocolV1/pairCode";
import { base64UrlEncode, buildPairCode, fakeBytes, mistypeCode } from "./buildPairCode";

interface GoodCode {
  description: string;
  input: string;
  code: string;
  encodes_back: boolean;
  made_by: "worker" | "sleap";
  version: number;
  secret: string;
  expires_at: number;
  node_id: string | null;
  relay_url: string | null;
  addrs: string[];
  ws_port: number | null;
  iroh: boolean;
  ws: boolean;
  expired: boolean;
}

interface BadCode {
  description: string;
  input: string;
  error: PairCodeErrorKind;
}

const shared = (await Bun.file("tests/fixtures/shared_pair_codes.json").json()) as {
  now: number;
  good: GoodCode[];
  bad: BadCode[];
};

function fields(c: DecodedCode) {
  return {
    made_by: c.made_by,
    version: c.version,
    secret: c.secret,
    expires_at: c.expires_at,
    node_id: c.node_id,
    relay_url: c.relay_url,
    addrs: c.addrs,
    ws_port: c.ws_port,
    iroh: c.iroh,
    ws: c.ws,
  };
}

async function errorOf(p: Promise<unknown>): Promise<PairCodeError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(PairCodeError);
    return err as PairCodeError;
  }
  throw new Error("expected a PairCodeError");
}

const NODE_ID = base64UrlEncode(fakeBytes(32, 1));
const APP_ID = base64UrlEncode(fakeBytes(32, 11));
const SECRET = base64UrlEncode(fakeBytes(16, 100));

describe("shared test codes (same as sleap-connect)", () => {
  it("cover both makers, old codes, an expired code and errors", () => {
    const kinds = new Set(shared.good.map((g) => `${g.made_by}/${g.version}`));
    expect([...kinds].sort()).toEqual(["sleap/2", "sleap/3", "worker/1", "worker/3"]);
    expect(shared.good.some((g) => g.expired)).toBe(true);
    const errors = new Set(shared.bad.map((b) => b.error));
    for (const kind of ["incomplete", "not_a_code", "unsupported"] as const) expect(errors.has(kind)).toBe(true);
  });

  for (const g of shared.good) {
    it(`decodes: ${g.description}`, async () => {
      const c = await decodeAnyCode(g.input);
      expect(fields(c)).toEqual({
        made_by: g.made_by,
        version: g.version,
        secret: g.secret,
        expires_at: g.expires_at,
        node_id: g.node_id,
        relay_url: g.relay_url,
        addrs: g.addrs,
        ws_port: g.ws_port,
        iroh: g.iroh,
        ws: g.ws,
      });
      expect(isCodeExpired(c, shared.now)).toBe(g.expired);
      expect(isPairCode(g.input)).toBe(true);
    });

    it(`the other side refuses: ${g.description}`, async () => {
      const reader = g.made_by === "worker" ? decodePairInvite : decodePairCode;
      expect((await errorOf(reader(g.input))).kind).toBe("wrong_side");
    });

    if (g.encodes_back) {
      it(`encodes back: ${g.description}`, async () => {
        const c = await decodeAnyCode(g.input);
        const again =
          c.made_by === "worker"
            ? await encodePairCode(codeToTicket(c))
            : await encodePairInvite(codeToInvite(c));
        expect(again).toBe(g.code);
      });
    }
  }

  for (const b of shared.bad) {
    it(`fails as ${b.error}: ${b.description}`, async () => {
      expect((await errorOf(decodeAnyCode(b.input))).kind).toBe(b.error);
    });
  }
});

describe("worker codes", () => {
  it("round-trip through the ticket pairWithTicket consumes", async () => {
    const ticket = {
      node_id: NODE_ID,
      addrs: ["ws://127.0.0.1:9631", "ws://[fe80::1]:9631"],
      secret: SECRET,
      expires_at: 1_700_000_300,
      iroh: { node_id: NODE_ID, relay_url: RELAY_TABLE[4]!, direct_addrs: [] },
    };
    const code = await encodePairCode(ticket);
    expect(code.startsWith("sleap-")).toBe(true);
    expect(await decodePairCode(code)).toEqual(ticket);
  });

  it("carry the node id even with only ws set", async () => {
    const c = await decodeAnyCode(
      await encodePairCode({ node_id: NODE_ID, addrs: ["ws://127.0.0.1:9631"], secret: SECRET, expires_at: 1 }),
    );
    expect([c.iroh, c.ws, c.node_id]).toEqual([false, true, NODE_ID]);
  });

  it("an old sleap1 code still decodes", async () => {
    const code = await buildPairCode({
      nodeId: fakeBytes(32),
      secret: fakeBytes(16, 100),
      expiresAt: 1_700_000_000,
      relay: { index: 5 },
      version: 1,
    });
    expect(code.startsWith("sleap1")).toBe(true);
    expect((await decodePairCode(code)).iroh?.relay_url).toBe(RELAY_TABLE[4]!);
  });
});

describe("SLEAP's codes", () => {
  it("a web (ws only) code is short", async () => {
    const code = await encodePairInvite({ secret: SECRET, expires_at: 1_700_003_600, ws_port: 9631 });
    expect(code.length).toBeLessThanOrEqual(52);
  });

  it("round-trip with iroh and ws", async () => {
    const invite = {
      secret: SECRET,
      expires_at: 1_700_003_600,
      app_iroh_id: APP_ID,
      relay_url: RELAY_TABLE[4]!,
      ws_port: 9631,
    };
    expect(await decodePairInvite(await encodePairInvite(invite))).toEqual(invite);
  });

  it("needs a way to reach SLEAP", async () => {
    await expect(encodePairInvite({ secret: SECRET, expires_at: 1 })).rejects.toThrow(/app_iroh_id, ws_port/);
  });
});

describe("messages", () => {
  it("a SLEAP code pasted in SLEAP", async () => {
    const code = await encodePairInvite({ secret: SECRET, expires_at: 1, ws_port: 9631 });
    expect((await errorOf(decodePairCode(code))).message).toBe(MSG_SLEAP_CODE_IN_SLEAP);
  });

  it("a worker code read as SLEAP's", async () => {
    const code = await buildPairCode({ nodeId: fakeBytes(32), secret: fakeBytes(16), expiresAt: 1 });
    expect((await errorOf(decodePairInvite(code))).message).toBe(MSG_WORKER_CODE_ON_WORKER);
  });

  it("an incomplete paste", async () => {
    const code = await buildPairCode({ nodeId: fakeBytes(32), secret: fakeBytes(16), expiresAt: 1 });
    expect((await errorOf(decodePairCode(code.slice(0, -15)))).message).toBe(MSG_INCOMPLETE);
    expect((await errorOf(decodePairCode(mistypeCode(code)))).kind).toBe("incomplete");
  });

  it("expired, by who made it", async () => {
    const worker = await decodeAnyCode(
      await buildPairCode({ nodeId: fakeBytes(32), secret: fakeBytes(16), expiresAt: 100 }),
    );
    const sleap = await decodeAnyCode(await encodePairInvite({ secret: SECRET, expires_at: 100, ws_port: 9631 }));
    expect(() => checkNotExpired(worker, 101)).toThrow(MSG_EXPIRED_WORKER_CODE);
    expect(() => checkNotExpired(sleap, 101)).toThrow(MSG_EXPIRED_SLEAP_CODE);
    expect(() => checkNotExpired(sleap, 100)).not.toThrow();
  });
});

describe("isPairCode", () => {
  it("is false for JSON, prose and the command name", () => {
    expect(isPairCode('{"node_id": "abc"}')).toBe(false);
    expect(isPairCode("")).toBe(false);
    expect(isPairCode("sleap-connect serve --remote")).toBe(false);
  });

  it("is true for a truncated code (which then decodes to 'incomplete')", () => {
    expect(isPairCode("sleap-ambdedndchgc4ppl5y3wytm")).toBe(true);
  });
});
