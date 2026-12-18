/**
 * The desktop `.slp` range source: small reads are answered from cached
 * blocks (HDF5's many small structure reads were each a network round trip),
 * large reads pass straight through, and a save drops what was cached.
 */
import { describe, it, expect } from "../bun-test";
import {
  BLOCK_BYTES,
  BLOCK_TTL_MS,
  SMALL_READ_BYTES,
  invalidateSlpRangeCache,
  openSlpRangeSource,
} from "@/lib/slpRangeSource";

/** A file whose byte at `i` is `i % 251`, and a log of the native reads made. */
function fakeFile(size: number) {
  const reads: Array<[number, number]> = [];
  let salt = 0;
  const read = async (_path: string, offset: number, length: number) => {
    reads.push([offset, length]);
    const n = Math.max(0, Math.min(length, size - offset));
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) out[i] = (offset + i + salt) % 251;
    return out;
  };
  return { read, reads, rewrite: () => (salt += 7) };
}

const expected = (offset: number, length: number, salt = 0) =>
  Uint8Array.from({ length }, (_, i) => (offset + i + salt) % 251);

describe("openSlpRangeSource", () => {
  it("answers neighbouring small reads from one block read", async () => {
    const f = fakeFile(BLOCK_BYTES * 4);
    const src = openSlpRangeSource("/p/a.slp", BLOCK_BYTES * 4, f.read);
    expect(await src.readRange(100, 512)).toEqual(expected(100, 512));
    expect(await src.readRange(5000, 96)).toEqual(expected(5000, 96));
    expect(await src.readRange(BLOCK_BYTES - 8, 8)).toEqual(expected(BLOCK_BYTES - 8, 8));
    expect(f.reads).toEqual([[0, BLOCK_BYTES]]);
    expect(src.stats.requests).toBe(3);
    expect(src.stats.nativeReads).toBe(1);
  });

  it("stitches a small read that straddles two blocks", async () => {
    const f = fakeFile(BLOCK_BYTES * 3);
    const src = openSlpRangeSource("/p/b.slp", BLOCK_BYTES * 3, f.read);
    const at = BLOCK_BYTES - 10;
    expect(await src.readRange(at, 40)).toEqual(expected(at, 40));
    expect(f.reads.map((r) => r[0]).sort((a, b) => a - b)).toEqual([0, BLOCK_BYTES]);
  });

  it("passes a large read straight through, uncached", async () => {
    const f = fakeFile(BLOCK_BYTES * 40);
    const src = openSlpRangeSource("/p/c.slp", BLOCK_BYTES * 40, f.read);
    const length = SMALL_READ_BYTES + 1;
    expect((await src.readRange(1234, length)).length).toBe(length);
    expect((await src.readRange(1234, length)).length).toBe(length);
    expect(f.reads).toEqual([
      [1234, length],
      [1234, length],
    ]);
  });

  it("returns a short read at the end of the file, and none past it", async () => {
    const size = BLOCK_BYTES + 100;
    const f = fakeFile(size);
    const src = openSlpRangeSource("/p/d.slp", size, f.read);
    expect(await src.readRange(size - 20, 500)).toEqual(expected(size - 20, 20));
    expect((await src.readRange(size, 10)).length).toBe(0);
    expect((await src.readRange(size + 5, 10)).length).toBe(0);
    // The last block is read at its real length, never past the file.
    expect(f.reads).toEqual([[BLOCK_BYTES, 100]]);
  });

  it("shares one native read between requests made at once", async () => {
    const f = fakeFile(BLOCK_BYTES * 2);
    const src = openSlpRangeSource("/p/e.slp", BLOCK_BYTES * 2, f.read);
    const [a, b] = await Promise.all([src.readRange(10, 10), src.readRange(200, 10)]);
    expect(a).toEqual(expected(10, 10));
    expect(b).toEqual(expected(200, 10));
    expect(f.reads.length).toBe(1);
  });

  it("reads a block again once it is older than the time limit", async () => {
    const f = fakeFile(BLOCK_BYTES);
    let t = 0;
    const src = openSlpRangeSource("/p/f.slp", BLOCK_BYTES, f.read, () => t);
    await src.readRange(0, 16);
    t = BLOCK_TTL_MS - 1;
    await src.readRange(0, 16);
    expect(f.reads.length).toBe(1);
    t = BLOCK_TTL_MS * 2;
    await src.readRange(0, 16);
    expect(f.reads.length).toBe(2);
  });

  it("serves the new bytes after a save invalidates the file's cache", async () => {
    const f = fakeFile(BLOCK_BYTES);
    const src = openSlpRangeSource("C:\\proj\\G.slp", BLOCK_BYTES, f.read);
    expect(await src.readRange(0, 4)).toEqual(expected(0, 4));
    f.rewrite();
    // Still the cached block: nothing said the file changed.
    expect(await src.readRange(0, 4)).toEqual(expected(0, 4));
    // The save names the file its own way (separators, case): same file.
    invalidateSlpRangeCache("c:/proj/g.slp");
    expect(await src.readRange(0, 4)).toEqual(expected(0, 4, 7));
    // And with no path, every open file is dropped.
    f.rewrite();
    invalidateSlpRangeCache();
    expect(await src.readRange(0, 4)).toEqual(expected(0, 4, 14));
  });

  it("does not keep a failed read", async () => {
    let fail = true;
    const src = openSlpRangeSource("/p/h.slp", BLOCK_BYTES, async (_p, offset, length) => {
      if (fail) throw new Error("link down");
      return expected(offset, length);
    });
    await expect(src.readRange(0, 8)).rejects.toThrow(/link down/);
    fail = false;
    expect(await src.readRange(0, 8)).toEqual(expected(0, 8));
  });
});
