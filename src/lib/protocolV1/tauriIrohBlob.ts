/**
 * A sleap-io.js `RangeSource` (`{size, readRange(offset, length)}`) backed
 * by a dedicated iroh QUIC stream to a worker (item 2.4), for merging a
 * remote job's result without buffering the whole blob in memory.
 *
 * Protocol v2 integrity guarantees:
 * - Validates `chunkSize > 0`, `chunkHashes.length === (size === 0 ? 0 : Math.ceil(size / chunkSize))`.
 * - When `chunkHashesSha256` (from `job.result` `BlobRef.chunk_hashes_sha256`)
 *   is provided, verifies `sha256(chunkHashes.join(",")) === chunkHashesSha256`
 *   before trusting any chunk hash list from the blob stream!
 * - Verifies every fetched byte range chunk-by-chunk against `chunkHashes`.
 */

import { sleapCmd } from "@/lib/sleapPlugin";
import { WorkerProtocolError, BLOB_HASH_MISMATCH } from "./errors";
import type { RangeSource } from "@talmolab/sleap-io.js";

export interface TauriBlobIpc {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export interface CreateTauriIrohBlobOptions {
  /** Optional commitment `sha256(chunkHashes.join(","))` from `job.result` `BlobRef.chunk_hashes_sha256`. */
  chunkHashesSha256?: string;
}

async function defaultTauriIpc(): Promise<TauriBlobIpc> {
  const { invoke } = await import("@tauri-apps/api/core");
  return { invoke };
}

interface IrohBlobOpenResult {
  size: number;
  chunkSize: number;
  chunkHashes: string[];
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function validateOpenResult(
  sha256: string,
  expectedSize: number,
  res: IrohBlobOpenResult,
  expectedChunkHashesSha256?: string,
): Promise<IrohBlobOpenResult> {
  if (
    typeof res.chunkSize !== "number" ||
    !Number.isInteger(res.chunkSize) ||
    res.chunkSize <= 0
  ) {
    throw new WorkerProtocolError(
      BLOB_HASH_MISMATCH,
      `Blob ${sha256}: invalid chunkSize ${String(res.chunkSize)}`,
    );
  }
  if (!Array.isArray(res.chunkHashes)) {
    throw new WorkerProtocolError(BLOB_HASH_MISMATCH, `Blob ${sha256}: missing chunkHashes`);
  }
  const effectiveSize = typeof res.size === "number" && res.size >= 0 ? res.size : expectedSize;
  const expectedCount = effectiveSize === 0 ? 0 : Math.ceil(effectiveSize / res.chunkSize);
  if (res.chunkHashes.length !== expectedCount) {
    throw new WorkerProtocolError(
      BLOB_HASH_MISMATCH,
      `Blob ${sha256}: expected ${expectedCount} chunk hashes for ${effectiveSize} bytes ` +
        `(chunkSize=${res.chunkSize}), got ${res.chunkHashes.length}`,
    );
  }
  for (let i = 0; i < res.chunkHashes.length; i++) {
    if (typeof res.chunkHashes[i] !== "string" || res.chunkHashes[i]!.length === 0) {
      throw new WorkerProtocolError(
        BLOB_HASH_MISMATCH,
        `Blob ${sha256}: malformed chunk hash at index ${i}`,
      );
    }
  }
  if (expectedChunkHashesSha256) {
    const actualCommitment = await sha256Hex(
      new TextEncoder().encode(res.chunkHashes.join(",")),
    );
    if (actualCommitment !== expectedChunkHashesSha256) {
      throw new WorkerProtocolError(
        BLOB_HASH_MISMATCH,
        `Blob ${sha256}: chunkHashes commitment mismatch ` +
          `(expected ${expectedChunkHashesSha256}, got ${actualCommitment})`,
      );
    }
  }
  return res;
}

/**
 * Builds a `RangeSource` for one blob's worth of reads over iroh connection
 * `connId`, plus a `dispose()` the caller MUST run once done.
 */
export function createTauriIrohBlobRangeSource(
  connId: number,
  sha256: string,
  size: number,
  getIpc: () => Promise<TauriBlobIpc> = defaultTauriIpc,
  opts?: CreateTauriIrohBlobOptions,
): { source: RangeSource; dispose: () => Promise<void> } {
  let opened: Promise<IrohBlobOpenResult> | null = null;
  const ensureOpen = (ipc: TauriBlobIpc): Promise<IrohBlobOpenResult> => {
    if (!opened) {
      opened = (
        ipc.invoke(sleapCmd("iroh_blob_open"), { connId, sha256 }) as Promise<IrohBlobOpenResult>
      ).then((res) => validateOpenResult(sha256, size, res, opts?.chunkHashesSha256));
    }
    return opened;
  };

  return {
    source: {
      size,
      readRange: async (offset: number, length: number): Promise<Uint8Array> => {
        if (length <= 0 || size === 0 || offset >= size) {
          return new Uint8Array(0);
        }
        const ipc = await getIpc();
        const { chunkSize, chunkHashes } = await ensureOpen(ipc);

        const clampedLength = Math.min(length, size - offset);
        const firstChunk = Math.floor(offset / chunkSize);
        const lastChunk = Math.floor((offset + clampedLength - 1) / chunkSize);
        const alignedOffset = firstChunk * chunkSize;
        const alignedLength = Math.min(size, (lastChunk + 1) * chunkSize) - alignedOffset;

        const raw = await ipc.invoke(sleapCmd("iroh_blob_read_range"), {
          connId,
          offset: alignedOffset,
          length: alignedLength,
        });
        const window = Uint8Array.from(raw as ArrayLike<number>);

        for (let c = firstChunk; c <= lastChunk; c++) {
          const start = (c - firstChunk) * chunkSize;
          const end = Math.min(start + chunkSize, window.length);
          const actual = await sha256Hex(window.subarray(start, end));
          if (actual !== chunkHashes[c]) {
            throw new WorkerProtocolError(
              BLOB_HASH_MISMATCH,
              `Blob ${sha256} chunk ${c}: expected ${chunkHashes[c]}, got ${actual}`,
            );
          }
        }

        return window.subarray(offset - alignedOffset, offset - alignedOffset + clampedLength);
      },
    },
    dispose: async () => {
      if (!opened) return;
      const ipc = await getIpc();
      await ipc.invoke(sleapCmd("iroh_blob_close"), { connId });
    },
  };
}
