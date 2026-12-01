/**
 * Safety guard for desktop `.pkg.slp` projects opened via the lazy disk range
 * reader (`readSlpStreaming` over native `readRange(path, ...)`).
 *
 * When a `>1 GB` `.pkg.slp` is opened lazily, its embedded videos hold
 * `StreamingHdf5VideoBackend` instances backed by a `StreamingH5File` reader
 * that caches the HDF5 superblock / B-tree offsets from open time while each
 * frame read pulls bytes from the file currently at that path on disk.
 *
 * If a full atomic rewrite (either `saveEmbeddedPkgStreaming` or
 * `saveSlpToBytes` + `writeSlpBytesAtomic`) replaces that file on disk — e.g.
 * because `saveLabelsInPlace` was inapplicable (Python enum table, track/video
 * edit, format 3.0 upgrade) — those live range readers immediately point at
 * stale byte offsets in the new HDF5 layout, causing corrupt frames in the
 * viewer and corrupt images on any subsequent save/export/copy/upload.
 *
 * Eager loads (`loadSlp(bytes)`) can use the same backend class over an
 * in-memory byte buffer, so we explicitly track which `Labels` and `h5file`
 * readers were opened against an on-disk path via `markDiskRangeBackedLabels`.
 *
 * After a full rewrite of a disk-range-backed project:
 * - `saveProjectAsSlp` cleanly reloads the project from the newly written file
 *   on disk and retires the old range readers.
 * - If reloading fails after overwriting the open source file, the old range
 *   readers are immediately retired/closed and the `Labels` object is marked
 *   invalidated so every downstream frame read and every subsequent save,
 *   Save As, export, upload, or job copy fails loudly instead of reading or
 *   writing corrupted frames.
 */
import type { Labels, Video } from "@talmolab/sleap-io.js";

/** User-facing message when a range-backed project's handles were invalidated. */
export const STALE_RANGE_BACKEND_MESSAGE =
  "The underlying .pkg.slp file was rewritten on disk and its video readers " +
  "could not be reloaded. Close and reopen the project before reading frames " +
  "or saving again.";

/** Thrown when code attempts to read or write using invalidated range handles. */
export class StaleRangeBackendError extends Error {
  constructor(message = STALE_RANGE_BACKEND_MESSAGE) {
    super(message);
    this.name = "StaleRangeBackendError";
  }
}

/** Normalize a disk path for reliable same-file comparison across platforms. */
export function normalizeDiskPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const unc = trimmed.startsWith("\\\\") || trimmed.startsWith("//");
  let normalized = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (unc && !normalized.startsWith("//")) {
    normalized = "/" + normalized;
  }
  if (normalized.length > 1 && normalized.endsWith("/") && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (/^[A-Z]:\//.test(normalized)) {
    normalized = normalized[0].toLowerCase() + normalized.slice(1);
  }
  return normalized;
}

/** True when two disk paths refer to the same normalized file path. */
export function isSameDiskPath(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  const na = normalizeDiskPath(a);
  const nb = normalizeDiskPath(b);
  return na.length > 0 && na === nb;
}

/** Labels opened via disk range reader -> normalized source disk path. */
const diskRangeLabelsPath = new WeakMap<Labels, string>();

/** Labels -> all `StreamingH5File`-like readers ever attached from disk range open. */
const diskRangeReadersByLabels = new WeakMap<Labels, Set<object>>();

/** `StreamingH5File`-like reader -> normalized source disk path. */
const diskRangeReaderPath = new WeakMap<object, string>();

/** Readers closed/retired after reload or reload failure. */
const retiredReaders = new WeakSet<object>();

/** Labels whose disk-backed range readers were invalidated (reload failed). */
const invalidatedRangeLabels = new WeakMap<Labels, string>();

interface StreamingLeaf {
  leaf: Record<string, unknown>;
  h5file: object;
}

/** Unwrap wrapper backends (crop, grayscale) to find a streaming HDF5 backend. */
function unwrapStreamingBackend(video: Video | null | undefined): StreamingLeaf | null {
  let backend: unknown = video?.backend;
  for (let depth = 0; backend && typeof backend === "object" && depth < 4; depth += 1) {
    const rec = backend as Record<string, unknown>;
    const h5file = rec.h5file;
    if (h5file && typeof h5file === "object") {
      return { leaf: rec, h5file };
    }
    const inner = rec.inner;
    if (!inner || typeof inner !== "object") return null;
    backend = inner;
  }
  return null;
}

/**
 * Record that `labels` (and its streaming HDF5 video readers) read embedded
 * frames directly from `sourcePath` on disk via a range reader.
 */
export function markDiskRangeBackedLabels(labels: Labels, sourcePath: string): void {
  const normalized = normalizeDiskPath(sourcePath);
  if (!normalized) return;

  let readers = diskRangeReadersByLabels.get(labels);
  let foundReader = false;
  for (const video of labels.videos ?? []) {
    const found = unwrapStreamingBackend(video);
    if (found) {
      if (!readers) {
        readers = new Set<object>();
        diskRangeReadersByLabels.set(labels, readers);
      }
      readers.add(found.h5file);
      diskRangeReaderPath.set(found.h5file, normalized);
      foundReader = true;
    }
  }

  if (foundReader || (labels.videos ?? []).some((v) => v?.hasEmbeddedImages)) {
    diskRangeLabelsPath.set(labels, normalized);
  }
}

/** Return the normalized disk path that `labels`'s range readers read from, if any. */
export function getDiskRangeSourcePath(labels: Labels | null | undefined): string | null {
  if (!labels) return null;
  const direct = diskRangeLabelsPath.get(labels);
  if (direct) return direct;
  for (const video of labels.videos ?? []) {
    const found = unwrapStreamingBackend(video);
    if (found) {
      const p = diskRangeReaderPath.get(found.h5file);
      if (p) return p;
    }
  }
  return null;
}

/**
 * True when `labels` has disk-backed range readers (either directly or on any
 * live video backend). When `targetPath` is given, true only if those readers
 * point at `targetPath`.
 */
export function hasDiskRangeBackedVideos(
  labels: Labels | null | undefined,
  targetPath?: string | null,
): boolean {
  if (!labels) return false;
  const target = targetPath ? normalizeDiskPath(targetPath) : null;

  const direct = diskRangeLabelsPath.get(labels);
  if (direct && (!target || direct === target)) {
    return true;
  }

  for (const video of labels.videos ?? []) {
    const found = unwrapStreamingBackend(video);
    if (!found) continue;
    const readerPath = diskRangeReaderPath.get(found.h5file);
    if (readerPath && (!target || readerPath === target)) {
      return true;
    }
  }
  return false;
}

/** Async read methods on sleap-io.js `StreamingH5File` to poison on retirement. */
const ASYNC_READ_METHODS = [
  "getKeys",
  "getAttr",
  "getAttrs",
  "getDatasetMeta",
  "getDatasetValue",
  "readDataset",
  "getDataset",
] as const;

/**
 * Retire and close every disk-backed range reader associated with `labels`.
 * Poisoning read methods before closing ensures any stale video reference fails
 * fast with `StaleRangeBackendError` instead of hanging or returning garbage
 * bytes from an overwritten HDF5 layout.
 */
export async function retireDiskRangeBackends(
  labels: Labels,
  message = STALE_RANGE_BACKEND_MESSAGE,
): Promise<void> {
  const readers = new Set<object>(diskRangeReadersByLabels.get(labels) ?? []);
  for (const video of labels.videos ?? []) {
    const found = unwrapStreamingBackend(video);
    if (!found) continue;
    if (diskRangeReaderPath.has(found.h5file) || diskRangeLabelsPath.has(labels)) {
      readers.add(found.h5file);
    }
    // Clear cached metadata/buffers on the leaf backend so stale offsets aren't reused.
    try {
      if ("metaCache" in found.leaf) {
        found.leaf.metaCache = null;
      }
      if ("legacy" in found.leaf) {
        found.leaf.legacy = { whole: null, offsets: null };
      }
    } catch {
      /* frozen / read-only backend property */
    }
  }

  diskRangeReadersByLabels.delete(labels);

  for (const reader of readers) {
    if (retiredReaders.has(reader)) continue;
    retiredReaders.add(reader);
    const methods = reader as Record<string, unknown>;
    const close =
      typeof methods.close === "function"
        ? (methods.close as () => unknown).bind(reader)
        : null;
    for (const name of ASYNC_READ_METHODS) {
      if (name in methods || typeof methods[name] === "function") {
        try {
          methods[name] = () => Promise.reject(new StaleRangeBackendError(message));
        } catch {
          /* frozen / read-only method */
        }
      }
    }
    if ("keys" in methods || typeof methods.keys === "function") {
      try {
        methods.keys = () => {
          throw new StaleRangeBackendError(message);
        };
      } catch {
        /* frozen / read-only method */
      }
    }
    try {
      await close?.();
    } catch {
      /* best-effort close */
    }
  }
}

/** Mark `labels` as having invalidated disk range handles (reload failed after overwrite). */
export function markRangeBackendsInvalidated(
  labels: Labels,
  message = STALE_RANGE_BACKEND_MESSAGE,
): void {
  invalidatedRangeLabels.set(labels, message);
}

/** True when `labels` (or any live video reader on it) has invalidated range handles. */
export function isRangeBackendsInvalidated(labels: Labels | null | undefined): boolean {
  if (!labels) return false;
  if (invalidatedRangeLabels.has(labels)) return true;
  for (const video of labels.videos ?? []) {
    const found = unwrapStreamingBackend(video);
    if (found && retiredReaders.has(found.h5file)) {
      return true;
    }
  }
  return false;
}

/**
 * Fail loudly before any save, Save As, export, upload, or job copy if `labels`
 * holds invalidated range readers (e.g. a prior full rewrite overwrote the file
 * and reloading from disk failed).
 */
export function assertRangeBackendsValid(labels: Labels | null | undefined): void {
  if (!labels) return;
  const msg = invalidatedRangeLabels.get(labels);
  if (msg) {
    throw new StaleRangeBackendError(msg);
  }
  for (const video of labels.videos ?? []) {
    const found = unwrapStreamingBackend(video);
    if (found && retiredReaders.has(found.h5file)) {
      throw new StaleRangeBackendError(STALE_RANGE_BACKEND_MESSAGE);
    }
  }
}
