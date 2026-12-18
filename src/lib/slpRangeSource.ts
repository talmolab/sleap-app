/**
 * The byte source the desktop app opens a `.slp` through (sleap-io.js's
 * `{ size, readRange }` range source): native range reads, with a block cache
 * in front of the small ones.
 *
 * HDF5 finds a dataset by walking small structures scattered over the file:
 * the superblock, group tables, object headers, B-tree nodes, heap blocks.
 * Opening a project asks for hundreds of them, a few hundred bytes to a few
 * kilobytes each, and every one used to be its own native read. On a network
 * drive each read is a round trip (or several), so those reads, not the data,
 * were most of the time it took to open a project.
 *
 * Here a small read fetches the aligned block it falls in and keeps it, so the
 * structures next to it are answered from memory. Large reads (the pose and
 * image data itself) pass straight through: caching them would only copy them.
 *
 * Staleness: a cached block is dropped after {@link BLOCK_TTL_MS}, and the
 * save paths call {@link invalidateSlpRangeCache} after writing a file, so a
 * reader kept open across a save (the embedded videos of a `.pkg.slp`) never
 * answers from bytes the save replaced.
 */
import { readRange } from "./nativeRange";
import { normalizeDiskPath } from "./rangeReadGuard";

/** A sleap-io.js range source (see `RangeSource` in sleap-io.js). */
export interface SlpRangeSource {
  size: number;
  readRange: (offset: number, length: number) => Promise<Uint8Array>;
}

/** Cached block size. */
export const BLOCK_BYTES = 256 * 1024;
/** Reads up to this long go through the block cache; longer ones pass through. */
export const SMALL_READ_BYTES = 128 * 1024;
/** Blocks kept per open file (32 MB). */
const MAX_BLOCKS = 128;
/** A cached block older than this is read again. */
export const BLOCK_TTL_MS = 30_000;

interface CachedBlock {
  bytes: Promise<Uint8Array>;
  at: number;
}

/**
 * The open caches, by normalized path, so a save can drop them. Held weakly:
 * a cache lives as long as its range source (the reader that owns it) does.
 */
const openCaches = new Map<string, Set<WeakRef<Map<number, CachedBlock>>>>();

/** The live caches of `key`, forgetting the ones whose reader is gone. */
function liveCaches(key: string): Map<number, CachedBlock>[] {
  const refs = openCaches.get(key);
  if (!refs) return [];
  const live: Map<number, CachedBlock>[] = [];
  for (const ref of refs) {
    const cache = ref.deref();
    if (cache) live.push(cache);
    else refs.delete(ref);
  }
  if (refs.size === 0) openCaches.delete(key);
  return live;
}

/**
 * Drop every cached block of `path` (all files when omitted). Call after
 * writing a `.slp` that may still be open for reading.
 */
export function invalidateSlpRangeCache(path?: string | null): void {
  const keys = path ? [normalizeDiskPath(path)] : [...openCaches.keys()];
  for (const key of keys) {
    for (const cache of liveCaches(key)) cache.clear();
  }
}

/** Counts for tests and diagnostics: native reads made, reads served. */
export interface SlpRangeStats {
  nativeReads: number;
  nativeBytes: number;
  requests: number;
  cacheHits: number;
}

/**
 * A range source over the file at `path`, `size` bytes long. `read` is the
 * native reader (tests pass their own); `now` the clock.
 */
export function openSlpRangeSource(
  path: string,
  size: number,
  read: (path: string, offset: number, length: number) => Promise<Uint8Array> = readRange,
  now: () => number = () => performance.now(),
): SlpRangeSource & { stats: SlpRangeStats } {
  const cache = new Map<number, CachedBlock>();
  const key = normalizeDiskPath(path);
  for (const k of [...openCaches.keys()]) liveCaches(k); // forget closed readers
  let caches = openCaches.get(key);
  if (!caches) {
    caches = new Set();
    openCaches.set(key, caches);
  }
  caches.add(new WeakRef(cache));
  const stats: SlpRangeStats = { nativeReads: 0, nativeBytes: 0, requests: 0, cacheHits: 0 };

  const native = async (offset: number, length: number): Promise<Uint8Array> => {
    stats.nativeReads += 1;
    stats.nativeBytes += length;
    return read(path, offset, length);
  };

  const block = (index: number): Promise<Uint8Array> => {
    const hit = cache.get(index);
    const t = now();
    if (hit && t - hit.at < BLOCK_TTL_MS) {
      // Most recently used last, so the first key is the one to drop.
      cache.delete(index);
      cache.set(index, hit);
      stats.cacheHits += 1;
      return hit.bytes;
    }
    const start = index * BLOCK_BYTES;
    const bytes = native(start, Math.min(BLOCK_BYTES, size - start));
    const entry: CachedBlock = { bytes, at: t };
    cache.delete(index);
    cache.set(index, entry);
    // A failed read is not kept: the next request reads again.
    bytes.catch(() => {
      if (cache.get(index) === entry) cache.delete(index);
    });
    while (cache.size > MAX_BLOCKS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return bytes;
  };

  return {
    size,
    stats,
    async readRange(offset: number, length: number): Promise<Uint8Array> {
      stats.requests += 1;
      const end = Math.min(size, offset + length);
      if (offset < 0 || end <= offset) return new Uint8Array(0);
      const want = end - offset;
      if (want > SMALL_READ_BYTES) return native(offset, want);

      const first = Math.floor(offset / BLOCK_BYTES);
      const last = Math.floor((end - 1) / BLOCK_BYTES);
      if (first === last) {
        const bytes = await block(first);
        const at = offset - first * BLOCK_BYTES;
        return bytes.subarray(at, Math.min(bytes.length, at + want));
      }
      // Straddles a block boundary: stitch the two (a small read spans at most two).
      const parts = await Promise.all(
        Array.from({ length: last - first + 1 }, (_, i) => block(first + i)),
      );
      const out = new Uint8Array(want);
      let filled = 0;
      parts.forEach((bytes, i) => {
        const blockStart = (first + i) * BLOCK_BYTES;
        const from = Math.max(offset, blockStart) - blockStart;
        const to = Math.min(end, blockStart + bytes.length) - blockStart;
        if (to > from) {
          out.set(bytes.subarray(from, to), filled);
          filled += to - from;
        }
      });
      return filled === want ? out : out.subarray(0, filled);
    },
  };
}
