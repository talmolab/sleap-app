/**
 * PR6a §a.1 — `pairCode.ts`'s decode side of the one-line pairing code
 * format (protocol spec §3.2). `tests/fixtures/pair_code_vectors.json` is a
 * byte-for-byte copy of sleap-connect's own
 * `tests/protocol_v1/pair_code_vectors.json` — the two suites assert
 * against the SAME fixture so a format drift between languages is always
 * caught.
 */
import { describe, it, expect } from "../bun-test";
import {
  decodePairCode,
  decodePairInvite,
  encodePairInvite,
  isPairCode,
  isPairInvite,
  PairCodeError,
  RELAY_TABLE,
  type PairInvite,
} from "@/lib/protocolV1/pairCode";
import { buildPairCode, fakeBytes, mistypeCode } from "./buildPairCode";

interface InviteVector {
  description: string;
  invite: PairInvite;
  code: string;
}

const inviteVectors = (await Bun.file("tests/fixtures/pair_invite_vectors.json").json()) as InviteVector[];

interface Vector {
  description: string;
  ticket: {
    node_id: string;
    secret: string;
    expires_at: number;
    addrs: string[];
    relay_url: string | null;
  };
  code: string;
}

const vectors = (await Bun.file("tests/fixtures/pair_code_vectors.json").json()) as Vector[];

describe("isPairCode", () => {
  it("is true for a sleap1-prefixed string, whitespace/case tolerant", () => {
    expect(isPairCode("sleap1abc")).toBe(true);
    expect(isPairCode("  SLEAP1abc\n")).toBe(true);
  });

  it("is false for a pasted JSON ticket", () => {
    expect(isPairCode('{"node_id": "abc"}')).toBe(false);
    expect(isPairCode("")).toBe(false);
  });
});

describe("decodePairCode — shared vectors", () => {
  for (const vector of vectors) {
    it(vector.description, async () => {
      const ticket = await decodePairCode(vector.code);
      expect(ticket.node_id).toBe(vector.ticket.node_id);
      expect(ticket.secret).toBe(vector.ticket.secret);
      expect(ticket.expires_at).toBe(vector.ticket.expires_at);
      expect(ticket.addrs).toEqual(vector.ticket.addrs);
      if (vector.ticket.relay_url) {
        expect(ticket.iroh).toEqual({
          node_id: vector.ticket.node_id,
          relay_url: vector.ticket.relay_url,
          direct_addrs: [],
        });
      } else {
        expect(ticket.iroh).toBeUndefined();
      }
    });
  }

  it("is case-insensitive and whitespace-tolerant (including terminal wraps and surrounding text)", async () => {
    const vector = vectors[1]!;
    const noisy = `  ${vector.code.toUpperCase()}\n`;
    expect((await decodePairCode(noisy)).node_id).toBe(vector.ticket.node_id);

    const wrapped = `${vector.code.slice(0, 40)}\r\n${vector.code.slice(40, 80)}  \n${vector.code.slice(80)}`;
    expect((await decodePairCode(wrapped)).node_id).toBe(vector.ticket.node_id);

    const dirty = `Pairing code\n  ${vector.code.slice(0, 50)}\n${vector.code.slice(50)}\nExpires in 300 seconds.\n`;
    expect(isPairCode(dirty)).toBe(true);
    expect((await decodePairCode(dirty)).node_id).toBe(vector.ticket.node_id);
  });

  it("known relay indices resolve into RELAY_TABLE", async () => {
    const vector = vectors.find((v) => v.description.includes("known relay"))!;
    const ticket = await decodePairCode(vector.code);
    const relayUrl = ticket.iroh?.relay_url;
    expect(relayUrl).toBe(vector.ticket.relay_url ?? undefined);
    expect(RELAY_TABLE).toContain(relayUrl!);
  });
});

describe("decodePairCode — errors", () => {
  it("rejects a string with the wrong prefix", async () => {
    await expect(decodePairCode("notacode")).rejects.toThrow(PairCodeError);
    await expect(decodePairCode("notacode")).rejects.toThrow(/sleap-connect pairing code/);
  });

  it("rejects a truncated code", async () => {
    const short = "sleap1aeaqeayeaudaocajbi"; // valid prefix, far too short
    await expect(decodePairCode(short)).rejects.toThrow(PairCodeError);
    await expect(decodePairCode(short)).rejects.toThrow(/too short/);
  });

  it("rejects a mistyped code (bad checksum)", async () => {
    const mistyped = mistypeCode(vectors[0]!.code);
    await expect(decodePairCode(mistyped)).rejects.toThrow(PairCodeError);
    await expect(decodePairCode(mistyped)).rejects.toThrow(/incomplete or mistyped/);
  });

  it("rejects an unsupported format version", async () => {
    const code = await buildPairCode({
      nodeId: fakeBytes(32),
      secret: fakeBytes(16, 101),
      expiresAt: 1700000000,
      version: 99,
    });
    await expect(decodePairCode(code)).rejects.toThrow(PairCodeError);
    await expect(decodePairCode(code)).rejects.toThrow(/Unsupported pairing code version/);
  });
});

describe("sleap2 PairInvite — shared vectors & round trips", () => {
  for (const vector of inviteVectors) {
    it(vector.description, async () => {
      const encoded = await encodePairInvite(vector.invite);
      expect(encoded).toBe(vector.code);
      expect(isPairInvite(encoded)).toBe(true);
      const decoded = await decodePairInvite(encoded);
      expect(decoded).toEqual(vector.invite);
    });
  }

  it("tolerates internal wraps and surrounding CLI text", async () => {
    const vector = inviteVectors[1]!;
    const dirty = `uvx ... --pair ${vector.code.slice(0, 45)}\r\n${vector.code.slice(45)}`;
    expect(isPairInvite(dirty)).toBe(true);
    expect(await decodePairInvite(dirty)).toEqual(vector.invite);
  });

  it("rejects mistyped checksum and wrong prefix", async () => {
    await expect(decodePairInvite(vectors[0]!.code)).rejects.toThrow(PairCodeError);
    await expect(decodePairInvite(mistypeCode(inviteVectors[0]!.code))).rejects.toThrow(/checksum/);
  });
});
