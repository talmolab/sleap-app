/**
 * Streaming embedded pkg.slp save (Phase 3 orchestration).
 *
 * Desktop-only save path for a `Labels` whose videos carry embedded images
 * (`video.hasEmbeddedImages`): writes the small "structure" half (labels graph,
 * skeletons, tracks, `videos_json`, etc — no embedded image bytes) on the main
 * thread, then appends the big embedded-image half in a Web Worker straight to
 * disk via the write B-seam (`StreamingH5Writer.openAppend` +
 * `appendEmbeddedVideos`). This avoids ever materializing a many-GB embedded
 * project in the ~4 GB wasm heap.
 *
 * DATA SAFETY: never writes in place. The file is built AND independently
 * verified in a STAGE temp file (see below), and the original `sourcePath` is
 * opened read-only (via the native range reader) and never touched. Only after
 * the stage file is verified (reopened via the range READER — a path completely
 * separate from the writer's own bookkeeping) is it published over `destPath`.
 * Any failure before that final atomic rename leaves the original file at
 * `destPath` (if any) untouched, and best-effort DELETES every temp/stage file
 * so a partial file can never be mistaken for a valid save.
 *
 * NETWORK-SHARE PERF (local-temp staging): the writer does MANY small ops
 * (per-blob reads, windowed writes, scattered HDF5 metadata seeks). Over an SMB
 * mount each op is a latency-bound network round-trip, so building directly on
 * the share is pathologically slow (~6 MB/s). Instead we build + verify the
 * stage file on a DISK-BACKED local dir (the app cache dir — see
 * `localStagePath`; NOT the OS temp dir, which is tmpfs/RAM on many Linux
 * distros), then publish it to the possibly-network destination in ONE
 * sequential bulk copy (throughput-bound). Because a cross-filesystem move is
 * not atomic, the publish sequence is:
 *   build+verify local stage -> copy_file(local stage -> dest-sibling temp on
 *   the DEST filesystem) -> atomic rename(dest-sibling temp -> destPath) ->
 *   delete local stage.
 * If a local dir can't be resolved (or the local volume is full mid-build), we
 * fall back to staging in a dest sibling: build+verify there, then a single
 * same-filesystem atomic rename over `destPath`.
 */
import {
  saveSlpStructureToBytes,
  buildSerializableEmbedPlan,
  appendEncodedVideos,
  StreamingH5Writer,
  StreamingH5File,
  type EmbedOption,
  type RangeSink,
  type RangeSource,
  type Labels,
  type SerializableEmbedPlan,
  type SlpVersion,
  type SlpWriteOptions,
  type AppendEncodedVideosOptions,
} from "@talmolab/sleap-io.js";
import type { UnlabeledAs } from "@/lib/slpFormatStatus";
import {
  withNativeWriteHandle,
  writeOpen,
  writeOpenAppend,
  writeAt,
  readAt,
  truncateFile,
  writeClose,
  renameFile,
  copyFile,
  removeFile,
} from "./nativeWrite";
import { fileSize, readRange } from "./nativeRange";
import { legacyV2WriteOptions, markLabelsSavedToSource } from "@/lib/slpFormat";
import { withImageFormat, type PackageImageOptions } from "@/lib/packageImageFormat";
import { assertRangeBackendsValid } from "@/lib/rangeReadGuard";

// Same derivation as loadProject.ts / writeBridgeSpike.ts: h5wasm must be served
// same-origin so the streaming Worker can load it under cross-origin isolation
// (COEP blocks the default cross-origin CDN importScripts).
const H5WASM_URL =
  typeof location !== "undefined" ? `${location.origin}/h5wasm/h5wasm.js` : undefined;

export interface SaveEmbeddedPkgStreamingOptions {
  /** Same semantics as `saveSlpToBytes`'s `embed` option. Defaults to `false`
   * (re-save/preserve: already-embedded videos are auto-preserved without
   * re-encoding). A new embed of a continuous video (e.g. Export Labels
   * Package from an mp4) has its frames read here and PNG-encoded + appended
   * by the worker (io `appendEncodedVideos`). */
  embed?: EmbedOption;
  /** As `saveSlpToBytes`'s: frames embedded so far; return `false` to cancel
   * (throws io's `ExportCancelled`, after removing the partial file). */
  onProgress?: SlpWriteOptions["onProgress"];
  /** Supplies a new embed's frames from outside the app's decoders (desktop:
   * ffmpeg-extracted PNGs, see `extractFrames.ts`; io encodes them as JPEG
   * for a JPEG package); as io's `appendEncodedVideos` option. */
  frameReader?: AppendEncodedVideosOptions["frameReader"];
  /** The package's frame format (Export Labels Package). Absent or PNG:
   * written exactly as before. JPEG: new frames are stored as JPEG at its
   * quality (io's `imageFormat` / `imageQuality`), passed to both the
   * structure write and the plan so the two agree. */
  image?: PackageImageOptions;
  /** Target SLP layout for the structure write (`"auto"` by default, preserving
   * format 3.0 natively; `"v2"` writes an explicit 2.x copy for legacy tools). */
  slpVersion?: SlpVersion;
  /** How to handle unlabeled points when writing the 2.x layout (`"absent"` or
   * `"error"`). Ignored unless `slpVersion === "v2"`. */
  unlabeledAs?: UnlabeledAs;
  /** Optional read-only `RangeSource` for copying already-embedded images when
   * no local on-disk `sourcePath` exists (e.g. a remote `.pkg.slp` opened from
   * SLEAP Share over HTTP Range requests). Ignored when `sourcePath` is set. */
  sourceRangeSource?: { source: RangeSource; filename: string };
  /** When `true`, this full save overwrites or becomes the active project's
   * source file on disk: strictly AFTER the final atomic rename succeeds,
   * `markSavedToSource` is called on `labels` (with `{ layout }` when an
   * explicit `"v2"` / `"v3"` `slpVersion` was used). Leave `false`/omitted for
   * non-source copies (exports, job snapshots, uploads). */
  savedToSource?: boolean;
}

/** Fresh, collision-resistant random suffix for a temp file name. */
function randomSuffix(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Build a fresh, collision-resistant sibling temp path for `destPath` (same
 * filesystem as `destPath`, so a rename over `destPath` is atomic). Exported so
 * the in-memory (small-file) save path can share the same crash-safe
 * write-temp-then-rename pattern (see `saveProject.ts`). */
export function tempPathFor(destPath: string): string {
  return `${destPath}.sleap-tmp-${randomSuffix()}`;
}

/**
 * Build a fresh stage-file path in a genuinely DISK-BACKED local dir for the
 * perf-fix staging file. Prefers the app cache dir, then the app local-data dir
 * — both live under the user's home on real disk on every platform
 * (macOS `~/Library/Caches/<id>`, Windows `%LOCALAPPDATA%\<id>`, Linux
 * `~/.cache/<id>`). We deliberately AVOID the OS temp dir (`tempDir()`): on many
 * Linux distros (systemd default, Fedora/Arch/RHEL9+) `/tmp` is RAM-backed
 * tmpfs, and since streaming only runs for >3 GiB outputs, staging a multi-GB
 * file there would exhaust RAM (OOM/ENOSPC). The `save-staging` subdir is
 * created lazily by the native `write_open` (it `create_dir_all`s the parent),
 * so it need not exist yet. Throws if neither path API resolves — the caller
 * then falls back to dest-sibling staging.
 */
async function localStagePath(): Promise<string> {
  const { appCacheDir, appLocalDataDir, join } = await import("@tauri-apps/api/path");
  let base: string;
  try {
    base = await appCacheDir();
  } catch {
    base = await appLocalDataDir();
  }
  return join(base, "save-staging", `sleap-save-${randomSuffix()}.sleap-tmp`);
}

/**
 * Is `err` an out-of-space error surfaced from the native writer? The native
 * commands wrap `std::io::Error` into their message string, so we sniff the
 * platform variants: ENOSPC (`os error 28`, "No space left on device") on
 * macOS/Linux and ERROR_DISK_FULL (`os error 112`, "not enough space") on
 * Windows. Used to fall back from disk-backed local staging to dest-sibling
 * staging (the destination filesystem — e.g. a large network share — may still
 * have room even when the local staging volume is full).
 */
function isNoSpaceError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no space left on device|not enough space|disk is full|os error 28|os error 112|ENOSPC/i.test(
    msg
  );
}

/**
 * Best-effort delete of a temp/stage file on failure (and of the local stage
 * on success). Closes any dangling native write handle first — on Windows an
 * open handle blocks deletion, and there is only ever one save (hence one
 * handle) in flight. Never throws; a cleanup failure must not mask the original
 * error, and the original destination is untouched regardless (that invariant
 * only depends on the final atomic rename never having run).
 */
async function removeFileBestEffort(path: string): Promise<void> {
  try {
    await writeClose().catch(() => {});
    await removeFile(path);
  } catch {
    // Best-effort only.
  }
}

/**
 * Open the temp file in append mode (preserving the structure bytes already
 * written) and add every planned video's embedded images to it via the
 * `StreamingH5Writer`: stored images are stream-copied from `sourcePath` (raw
 * entries, dual bridge), and new embeds have their frames read from `labels`
 * and PNG-encoded + appended in the worker (encode entries). Always closes
 * both the worker and the native write handle, even on failure.
 */
async function appendEmbeddedVideosToTemp(
  plan: SerializableEmbedPlan,
  tempPath: string,
  sourcePath: string | null,
  labels: Labels,
  options: Pick<
    SaveEmbeddedPkgStreamingOptions,
    "onProgress" | "frameReader" | "sourceRangeSource"
  > = {}
): Promise<void> {
  await writeOpenAppend(tempPath);
  const writer = new StreamingH5Writer();
  try {
    const destSize = await fileSize(tempPath);
    const destSink: RangeSink = {
      writeAt: (o, b) => writeAt(o, b),
      readAt: (o, l) => readAt(o, l),
      truncate: (l) => truncateFile(l),
      close: () => writeClose(),
    };

    if (plan.entries.length > 0) {
      let source: RangeSource;
      let sourceName: string;
      if (sourcePath) {
        const sourceSize = await fileSize(sourcePath);
        source = {
          size: sourceSize,
          readRange: (o, l) => readRange(sourcePath, o, l),
        };
        sourceName = sourcePath;
      } else if (options.sourceRangeSource) {
        source = options.sourceRangeSource.source;
        sourceName = options.sourceRangeSource.filename;
      } else {
        throw new Error(
          "saveEmbeddedPkgStreaming: copying already-embedded images needs the source file"
        );
      }
      await writer.openAppend(destSink, tempPath, destSize, source, sourceName, H5WASM_URL);
      const res = await writer.appendEmbeddedVideos(plan.entries);
      if (res.success !== true) {
        throw new Error(
          `saveEmbeddedPkgStreaming: appendEmbeddedVideos failed: ${
            res.error ?? JSON.stringify(res)
          }`
        );
      }
      console.log(
        `[saveEmbeddedPkgStreaming] appended ${plan.entries.length} video(s) ` +
          `(perVideo=${JSON.stringify(res.perVideo)})`
      );
    } else {
      await writer.openWrite(destSink, tempPath, destSize, H5WASM_URL);
    }

    if (plan.encodeEntries.length > 0) {
      await appendEncodedVideos(writer, labels, plan.encodeEntries, {
        onProgress: options.onProgress,
        frameReader: options.frameReader,
      });
      console.log(
        `[saveEmbeddedPkgStreaming] embedded ${plan.encodeEntries.length} video(s) ` +
          `(${plan.encodeEntries.reduce((n, e) => n + e.frameNumbers.length, 0)} frames)`
      );
    }
  } finally {
    // Belt-and-suspenders close, mirroring writeBridgeSpike.ts's pattern: close
    // the worker first, then the native handle. Both are best-effort so a
    // "already closed" error on either can't mask a real failure above.
    await writer.close().catch(() => {});
    await writeClose().catch(() => {});
  }
}

/**
 * Independently verify the freshly-appended temp file by REOPENING it via the
 * range reader (`StreamingH5File` / `RangeSource`) — a path completely separate
 * from the writer's own bookkeeping. For every planned entry, asserts the
 * destination's `video{i}/frame_numbers` length matches the number of frames
 * that were supposed to be copied. Throws (rather than returning false) on any
 * mismatch — including the "planned N, wrote 0" case — so the caller's
 * temp-cleanup + no-rename path always runs.
 */
async function verifyAppendedTemp(
  plan: SerializableEmbedPlan,
  tempPath: string
): Promise<void> {
  const size = await fileSize(tempPath);
  const source: RangeSource = {
    size,
    readRange: (o, l) => readRange(tempPath, o, l),
  };
  const reader = new StreamingH5File();
  await reader.openRange(source, { h5wasmUrl: H5WASM_URL });
  try {
    for (const entry of [...plan.entries, ...plan.encodeEntries]) {
      const group = `video${entry.videoIndex}`;
      const meta = await reader.getDatasetMeta(`${group}/frame_numbers`);
      const got = meta.shape[0] ?? 0;
      const expected = entry.frameNumbers.length;
      if (got !== expected) {
        throw new Error(
          `saveEmbeddedPkgStreaming: verify failed for ${group}: ` +
            `frame_numbers has ${got} entries, expected ${expected} ` +
            `(partial/corrupt append — original left untouched)`
        );
      }
    }
  } finally {
    await reader.close().catch(() => {});
  }
}

/**
 * Save `labels` to `destPath`, preserving embedded images already stored in
 * `sourcePath`, without ever materializing the embedded image data in the main
 * thread's wasm heap.
 *
 * Desktop (Tauri) only — requires cross-origin isolation (SharedArrayBuffer)
 * for the write B-seam's Worker bridge. Throws on ANY failure; the original
 * file at `destPath` (if any) is guaranteed untouched up to the point of the
 * final atomic rename, which only happens after the appended data has been
 * independently verified.
 *
 * @param labels Labels to save (already-open embedded video backends).
 * @param destPath Final on-disk destination (may equal `sourcePath` for an
 *   in-place re-save, or a new path for Save As).
 * @param sourcePath On-disk path of the currently-open project file that the
 *   embedded images are copied FROM (read-only). `null` when no video's images
 *   are already embedded (e.g. exporting a package of an mp4 project).
 * @param options `embed` mirrors `saveSlpToBytes`'s option; defaults to
 *   `false` (re-save/preserve). `onProgress` reports (and can cancel) a new
 *   embed.
 */
export function saveEmbeddedPkgStreaming(
  labels: Labels,
  destPath: string,
  sourcePath: string | null,
  options?: SaveEmbeddedPkgStreamingOptions
): Promise<void> {
  // One save/export at a time owns the native write handle (see
  // withNativeWriteHandle); a second one waits instead of breaking the first.
  return withNativeWriteHandle(() =>
    saveEmbeddedPkgStreamingNow(labels, destPath, sourcePath, options)
  );
}

async function saveEmbeddedPkgStreamingNow(
  labels: Labels,
  destPath: string,
  sourcePath: string | null,
  options?: SaveEmbeddedPkgStreamingOptions
): Promise<void> {
  assertRangeBackendsValid(labels);
  if (
    typeof SharedArrayBuffer === "undefined" ||
    !(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated
  ) {
    throw new Error(
      "saveEmbeddedPkgStreaming requires cross-origin isolation (SharedArrayBuffer " +
        "unavailable) — the caller should only route embedded-pkg saves here when it is " +
        "available."
    );
  }

  const embedMode = options?.embed ?? false;

  /**
   * Build + verify the file at `stagePath`, then publish it over `destPath`.
   * `stagedLocally` selects the publish strategy: a local (cross-filesystem)
   * stage is bulk-copied into a dest-sibling temp and atomically renamed; a
   * dest-sibling stage is renamed directly (same-fs, atomic). Cleans up its own
   * temp/stage files and rethrows the RAW error on any failure (so the caller
   * can inspect it for a retry) — the original `destPath` is untouched because
   * the final rename never ran.
   */
  const runSave = async (stagePath: string, stagedLocally: boolean): Promise<void> => {
    let stageCreated = false;
    // In local-staging mode, the dest-sibling temp the stage is bulk-copied into
    // before the atomic rename; tracked so a failed rename can clean it up.
    let destTemp: string | null = null;
    try {
      // 1+2. Main-thread structure write: labels graph + videos_json ONLY, no
      // embedded image data. Small (KB-MB), so writing it whole to a byte
      // buffer first (rather than streaming) is fine.
      const baseStructureOpts = withImageFormat({ embed: embedMode }, options?.image);
      const structureOpts: SlpWriteOptions =
        options?.slpVersion === "v2"
          ? options.unlabeledAs
            ? { ...baseStructureOpts, slpVersion: "v2", unlabeledAs: options.unlabeledAs }
            : legacyV2WriteOptions(baseStructureOpts)
          : options?.slpVersion
            ? { ...baseStructureOpts, slpVersion: options.slpVersion }
            : baseStructureOpts;
      const structureBytes = await saveSlpStructureToBytes(labels, structureOpts);
      await writeOpen(stagePath);
      stageCreated = true;
      await writeAt(0, structureBytes);
      await writeClose();
      console.log(
        `[saveEmbeddedPkgStreaming] wrote structure (${structureBytes.byteLength} bytes) -> ${stagePath}` +
          (stagedLocally ? " (local stage)" : " (dest-sibling stage)")
      );

      // Use the SAME embedMode for the plan as for the structure write, so
      // videos_json (which claims which videos are embedded) and the actually
      // appended datasets agree.
      const plan = await buildSerializableEmbedPlan(
        labels,
        embedMode,
        sourcePath ?? options?.sourceRangeSource?.filename ?? "",
        withImageFormat({ allowEncode: true }, options?.image)
      );

      if (plan.entries.length === 0 && plan.encodeEntries.length === 0) {
        // Nothing to append — the structure IS the whole file.
        console.log(
          "[saveEmbeddedPkgStreaming] no embedded entries to append; structure is the whole file"
        );
      } else {
        await appendEmbeddedVideosToTemp(
          plan,
          stagePath,
          sourcePath,
          labels,
          {
            onProgress: options?.onProgress,
            frameReader: options?.frameReader,
            sourceRangeSource: options?.sourceRangeSource,
          }
        );
        await verifyAppendedTemp(plan, stagePath);
      }

      // Publish the verified stage file over destPath. The original destPath is
      // only destroyed by the final atomic rename, which only runs after the
      // stage has been fully written and (if applicable) verified.
      if (stagedLocally) {
        // Cross-filesystem: rename can't move local disk -> the dest fs, so copy
        // the stage into a dest-sibling temp (ONE sequential bulk transfer) and
        // then atomically rename that over destPath (same-fs => atomic).
        destTemp = tempPathFor(destPath);
        await copyFile(stagePath, destTemp);
        await renameFile(destTemp, destPath);
        destTemp = null; // consumed by the rename; nothing left to clean up
        console.log(
          `[saveEmbeddedPkgStreaming] published ${stagePath} -> ${destPath} (bulk copy + atomic rename)`
        );
        await removeFileBestEffort(stagePath); // delete the local stage file
      } else {
        await renameFile(stagePath, destPath);
        console.log(`[saveEmbeddedPkgStreaming] renamed ${stagePath} -> ${destPath}`);
      }
      if (options?.savedToSource) {
        const explicitLayout =
          options.slpVersion === "v2" || options.slpVersion === "v3"
            ? options.slpVersion
            : undefined;
        markLabelsSavedToSource(
          labels,
          explicitLayout ? { layout: explicitLayout } : undefined
        );
      }
    } catch (err) {
      // Clean up in reverse order of creation. Both are best-effort deletes; the
      // original destPath is untouched because the final rename never ran. A
      // clean slate also lets the caller safely retry with a different stage.
      if (destTemp) {
        await removeFileBestEffort(destTemp);
      }
      if (stageCreated) {
        await removeFileBestEffort(stagePath);
      }
      throw err;
    }
  };

  // Prefer disk-backed local staging (fast per-op, avoids the network round-trip
  // per op); fall back to dest-sibling staging if no local dir resolves. See the
  // module-level NETWORK-SHARE PERF note.
  let localStage: string | null = null;
  try {
    localStage = await localStagePath();
  } catch {
    localStage = null;
  }

  try {
    if (localStage) {
      try {
        await runSave(localStage, true);
        return;
      } catch (err) {
        if (!isNoSpaceError(err)) throw err;
        // The disk-backed local staging volume ran out of space. The destination
        // filesystem (e.g. a large network share) may still have room, so retry
        // once staging directly on it. runSave already cleaned up its partial
        // local stage, so this starts from a clean slate.
        console.warn(
          "[saveEmbeddedPkgStreaming] local staging ran out of space; " +
            "retrying with dest-sibling staging",
          err
        );
        await runSave(tempPathFor(destPath), false);
        return;
      }
    }
    await runSave(tempPathFor(destPath), false);
  } catch (err) {
    throw err instanceof Error
      ? err
      : new Error(`saveEmbeddedPkgStreaming failed: ${String(err)}`);
  }
}
