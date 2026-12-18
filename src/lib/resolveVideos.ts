/**
 * Resolve external video files that couldn't be loaded from the SLP.
 * When loadSlp() encounters external MP4 references, the video.backend
 * may be null because the bare filename can't be fetched in the browser.
 * This module provides helpers to locate those files via the Videos panel,
 * and auto-resolution via the filesystem in Tauri mode.
 */

import {
  Mp4BoxVideoBackend,
  MediaBunnyVideoBackend,
  SeqVideoBackend,
  AviVideoBackend,
  GrayscaleVideoBackend,
  Video,
  createVideoBackend,
  WorkerMp4BoxBackend,
  isWorkerDecodeAvailable,
  TiffVideoBackend,
  ImageVideoBackend,
  isTiffLayout,
  hasFileByteSourceFactory,
  type TiffVideoOptions,
  type VideoBackend,
  type VideoBackendError,
  type RangeSource,
} from "@talmolab/sleap-io.js";
import { toast } from "@/lib/notify";
import type { Labels } from "../types";
import { getPlatform } from "../platform/index";
import {
  ancestorGraftCandidates,
  candidateFolders,
  tailGraftCandidates,
} from "./pathCandidates";
import {
  USE_SYSTEM_DIALOG,
  askLocate,
  type LocatePick,
  type LocateRequest,
  type StartReason,
  type TriedPlace,
} from "@/stores/locateStore";
import { findFilesNamed, toBrowserPath, toNativePath } from "./localBrowser";
import { applyPrefixSwap, computePrefixSwap, type VideoPrefixSwap } from "./videoPrefixSwaps";

export { computePrefixSwap };
import { fileSize, readRange } from "./nativeRange";
import { nativeImageBytesReader } from "./nativeImageReader";
import { isTiffName, withoutUrlQuery } from "./mediaNames";
import { useAppStore } from "@/stores/appStore";
import { DEFAULT_VIDEO_BUFFERS, currentVideoBufferOptions, type VideoBufferOptions } from "@/lib/videoBuffers";
import {
  closeQuietly,
  forgetVideoSource,
  holdVideoBackend,
  isSourceFileGone,
  isVideoHeld,
  noteReopenFailed,
  noteVideoOpened,
  openVideos,
  reopenWaitMs,
  videoSource,
  wasVideoOpened,
  type VideoSource,
} from "@/lib/videoBackendPool";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import {
  ensureDecodablePath,
  getTranscodeCacheInfo,
  clearTranscodeCache,
  enforceCacheCap,
  DEFAULT_VIDEO_CACHE_CAP_BYTES,
  type TranscodeDeps,
} from "./transcode/transcodeVideo";
import { computeCacheKey } from "./transcode/transcodeCache";
import { createTauriTranscodeDeps } from "./transcode/transcodeDepsTauri";
import { shouldBuildScrubProxy } from "./transcode/proxyPolicy";
import {
  ensureScrubProxyPath,
  type ScrubProxyResult,
} from "./transcode/scrubProxy";
import { runBackgroundProxySwap } from "./transcode/backgroundProxySwap";
import {
  buildTauriByteSourceDescriptor,
  buildBlobByteSourceDescriptor,
  buildUrlByteSourceDescriptor,
  runWorkerDecodeUpgrade,
  type WorkerUpgradeOutcome,
} from "./workerDecodeUpgrade";
import type { ByteSourceDescriptor } from "@talmolab/sleap-io.js";
import { useTranscodeStore } from "@/stores/transcodeStore";
import { useTranscodePromptStore } from "@/stores/transcodePromptStore";
import { choiceDialog } from "@/stores/choiceStore";
import {
  HDF5_VIDEO_EXTS,
  Hdf5DatasetPickCanceled,
  createHdf5BackendForFile,
  createHdf5BackendForPath,
  hdf5HintsForVideo,
  isHdf5VideoPath,
  releaseHdf5Containers,
  type Hdf5VideoHints,
} from "./hdf5VideoSource";
import { RawHdf5VideoBackend, type Hdf5InputFormat } from "./rawHdf5Video";

/** Extract just the basename from a path or filename. */
export function getBasename(filename: string | string[]): string {
  const f = Array.isArray(filename) ? filename[0] ?? "" : filename;
  const parts = f.split(/[\\/]/);
  return parts[parts.length - 1] ?? f;
}

/** Path separator implied by a path string (Windows backslash vs POSIX slash). */
function pathSep(p: string): string {
  return p.includes("\\") ? "\\" : "/";
}

/**
 * Up to `count` frame indices spread across a sequence of length `n`: the first,
 * the last, and an even spread between. Probing several frames — not just frame
 * 0 — means a sequence whose frame 0 is specifically missing (deleted/renamed)
 * but whose other frames are present is still recognized as resolvable and its
 * subfolder depth is still detectable.
 */
function sampleIndices(n: number, count = 8): number[] {
  if (n <= 0) return [];
  if (n <= count) return Array.from({ length: n }, (_, i) => i);
  const step = (n - 1) / (count - 1);
  const out = new Set<number>();
  for (let i = 0; i < count; i++) out.add(Math.round(i * step));
  return [...out];
}

/**
 * Re-resolve an image-sequence's stored frame paths against a user-picked folder.
 * Returns one `located` path per input frame, IN ORDER (positions preserved so
 * they stay aligned with label frame indices), plus the `missing` original frame
 * paths not found under the folder.
 *
 * The folder need NOT be the exact leaf directory: we detect the subfolder
 * depth by voting across a sample of frames (probing `<folder>/<basename>`,
 * `<folder>/<subdir>/<basename>`, …) and apply the winning depth to every frame.
 * So the user can pick ANY ancestor — the project folder, a parent — instead of
 * opening the leaf image directory, which on a network mount with 10k+ files can
 * freeze the native file dialog. Frames that DON'T match the voted depth (a
 * mixed-depth sequence, e.g. a COCO dataset with images at varying subfolder
 * depths) fall back to per-frame resolution, so no frame is lost to the
 * majority's layout. Pure + decoder-independent (unit-tested here; the decode is
 * covered by E2E).
 */
export async function resolveImageFramesInFolder(
  frames: string[],
  folder: string,
  exists: (path: string) => Promise<boolean>
): Promise<{ located: string[]; missing: string[] }> {
  const sep = pathSep(folder);
  const dir = folder.replace(/[\\/]+$/, "");

  // Detect the subfolder depth by VOTING across a sample of frames, not frame 0
  // alone. For each sampled frame, `tailGraftCandidates` yields `<dir>/<last-k
  // segments>` for k = 1, 2, …; take the closest (smallest k) that exists and
  // vote for it. The most-voted depth wins (tie → shallower). This survives a
  // missing frame 0 (other frames still vote) and a stray same-named copy in an
  // ancestor (one frame votes shallow, the rest vote the true subfolder depth,
  // and the majority wins). Falls back to 1 when nothing resolves.
  const votes = new Map<number, number>();
  for (const idx of sampleIndices(frames.length)) {
    const cands = tailGraftCandidates(frames[idx], dir, { includeFullPath: true });
    for (let i = 0; i < cands.length; i++) {
      if (await exists(cands[i])) {
        votes.set(i + 1, (votes.get(i + 1) ?? 0) + 1);
        break;
      }
    }
  }
  const depth =
    votes.size > 0
      ? [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0]
      : 1;

  const tailOf = (f: string): string => {
    const segs = f.split(/[\\/]/).filter(Boolean);
    return segs.slice(Math.max(0, segs.length - depth)).join(sep);
  };

  const located = frames.map((f) => dir + sep + tailOf(f));
  const missing: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    if (await exists(located[i])) continue;
    // The voted depth is wrong for THIS frame — a mixed-depth sequence (e.g. a
    // COCO dataset with images at varying subfolder depths, some in the root and
    // some under subdirs). Resolve it at its OWN depth: keep its stored path
    // as-is (an already-correct absolute path), else graft progressively longer
    // tails under `dir`, closest-first. Only mismatched frames pay these extra
    // probes; a uniform sequence resolves entirely at the voted depth as before.
    const perFrame = [
      frames[i],
      ...tailGraftCandidates(frames[i], dir, { includeFullPath: true }),
    ];
    let resolved: string | null = null;
    for (const cand of perFrame) {
      if (await exists(cand)) {
        resolved = cand;
        break;
      }
    }
    if (resolved) located[i] = resolved;
    else missing.push(frames[i]);
  }
  return { located, missing };
}

/**
 * Rewrite an image-sequence video to its located absolute frame paths (stashing
 * the original in `backendMetadata.sourceFilename`, positions preserved) and
 * rebuild its `ImageVideoBackend` via the injected image reader. The `.slp`
 * shape is passed through so construction does NOT decode frame 0 (a missing
 * frame just renders blank later). Throws if the backend can't be built. Shared
 * by the manual "Locate folder" flow and load-time auto-locate.
 */
async function applyImageSequenceLocation(
  video: Video,
  located: string[]
): Promise<void> {
  const origFilename = Array.isArray(video.filename)
    ? video.filename[0] ?? ""
    : video.filename;
  const meta = video.backendMetadata as Record<string, unknown>;
  if (meta.sourceFilename === undefined) meta.sourceFilename = origFilename;

  video.filename = located;
  video.backend = await createVideoBackend(video.filename, {
    shape: video.shape ?? undefined,
    ...currentVideoBufferOptions().factory,
  });
}

/**
 * Surgically relocate a resolved ImageVideo's KNOWN-missing frames against a
 * user-picked folder, WITHOUT re-probing the frames that already resolved. Only
 * the `missingIdx` frames are probed (via {@link resolveImageFramesInFolder} on
 * that subset); found frames keep their working paths untouched. Rewrites just
 * the located frames' paths and rebuilds the backend (I/O-free — shape is known).
 *
 * Returns the frame indices actually located plus the winning head-swap (for
 * optional persistence). Companion to the "Frame image not found" placeholder
 * (see VideoPlayer): the user locates one missing frame's folder and the same
 * folder is tried for the OTHER frames they've already found missing — the
 * deliberate opposite of the load-time full-sequence sweep.
 */
export async function relocateMissingImageFrames(
  video: Video,
  missingIdx: number[],
  folder: string,
  exists: (path: string) => Promise<boolean>
): Promise<{
  located: number[];
  swap: { oldPrefix: string; newPrefix: string } | null;
}> {
  const frames = Array.isArray(video.filename)
    ? [...video.filename]
    : [video.filename];
  const subset = missingIdx
    .filter((i) => typeof frames[i] === "string")
    .map((i) => ({ i, stored: frames[i] as string }));
  if (subset.length === 0) return { located: [], swap: null };

  // Probe ONLY the known-missing subset against the picked folder.
  const { located, missing } = await resolveImageFramesInFolder(
    subset.map((e) => e.stored),
    folder,
    exists
  );
  const notFound = new Set(missing);
  const fixedIdx: number[] = [];
  let swap: { oldPrefix: string; newPrefix: string } | null = null;
  for (let k = 0; k < subset.length; k++) {
    const { i, stored } = subset[k];
    if (notFound.has(stored)) continue; // not in this folder either — leave it
    frames[i] = located[k];
    fixedIdx.push(i);
    swap ??= computePrefixSwap(stored, located[k]);
  }
  if (fixedIdx.length === 0) return { located: [], swap: null };

  const meta = video.backendMetadata as Record<string, unknown>;
  if (meta.sourceFilename === undefined) {
    meta.sourceFilename = Array.isArray(video.filename)
      ? video.filename[0] ?? ""
      : video.filename;
  }
  video.filename = frames;
  video.backend = await createVideoBackend(frames, {
    shape: video.shape ?? undefined,
    ...currentVideoBufferOptions().factory,
  });
  return { located: fixedIdx, swap };
}

/**
 * Locate a missing image-sequence (ImageVideo) by pointing it at a user-picked
 * folder. Re-resolves each stored frame under `folder` (positions preserved),
 * rewrites `video.filename`, and rebuilds the backend. Tauri-only — the browser
 * injects no image reader. Returns true if at least one frame resolved AND the
 * backend built.
 */
export async function resolveImageSequenceVideo(
  video: Video,
  folder: string,
  exists: (path: string) => Promise<boolean>
): Promise<boolean> {
  const frames = Array.isArray(video.filename)
    ? video.filename
    : [video.filename];

  const { located, missing } = await resolveImageFramesInFolder(
    frames,
    folder,
    exists
  );

  if (missing.length === frames.length) {
    toast.error("No matching images found in that folder", {
      description: `None of the ${frames.length} image file name(s) were found in ${folder}.`,
    });
    return false;
  }

  try {
    await applyImageSequenceLocation(video, located);
  } catch (err) {
    console.error(`[video] ImageVideo locate failed for "${folder}":`, err);
    toast.error("Could not open the image sequence", {
      description: err instanceof Error ? err.message : String(err),
    });
    return false;
  }

  if (missing.length > 0) {
    toast.warning(
      `${missing.length} of ${frames.length} image${frames.length > 1 ? "s" : ""} not found`,
      { description: "Those frames will be blank." }
    );
  } else {
    toast.success(
      `Located ${frames.length} image${frames.length > 1 ? "s" : ""}`
    );
  }
  return true;
}

/**
 * Auto-locate a missing image-sequence at load time by grafting its (often
 * relative) frame paths onto the project directory AND its ancestors — the
 * image-sequence analogue of the single-file candidate walk in
 * {@link getVideoPathCandidates}.
 *
 * Resolution is driven by the FIRST frame only: a cheap probe locates where
 * frame 0 lands under each candidate directory, then the single head-swap that
 * carried its stored path to its located path is applied to EVERY frame WITHOUT
 * probing each one (mirrors io's `resolveVideoSource` + the single-file
 * candidate walk). A uniform sequence — all frames in one folder, the normal
 * case for a `.slp` ImageVideo — needs no more than this. The previous
 * implementation ran a full per-frame existence pass here, which on a network
 * mount cost one `exists()` round-trip PER FRAME (tens of thousands of probes
 * for a large sequence; the dominant cost of opening such a project).
 *
 * Individual frames that don't follow the head-swap (a genuinely-missing file,
 * or a rare mixed-depth sequence) keep their stored path and surface as a blank
 * placeholder when navigated to — discovered lazily at view time, not by an
 * eager load-time sweep. Silent (no toasts). Tauri-only. Returns true if the
 * backend built. On failure the video is left for the manual "Locate folder"
 * flow.
 */
async function autoLocateImageSequence(
  video: Video,
  projectPath: string,
  exists: (path: string) => Promise<boolean>
): Promise<boolean> {
  const frames = Array.isArray(video.filename)
    ? video.filename
    : [video.filename];
  if (frames.length === 0 || !frames[0]) return false;

  const sep = projectPath.includes("\\") ? "\\" : "/";
  let dir = projectPath.substring(0, projectPath.lastIndexOf(sep));

  for (let i = 0; i <= MAX_ANCESTOR_WALK && dir; i++) {
    // Cheap FIRST-frame probe: find where frame 0 lands under this directory.
    const probe = await resolveImageFramesInFolder([frames[0]], dir, exists);
    if (probe.missing.length === 0) {
      // Derive the head-swap (stored → located for frame 0) and apply it to the
      // whole list — no per-frame probing. A null swap means frame 0 already
      // resolved at its stored path (e.g. a still-valid absolute path); keep the
      // stored paths verbatim. Frames that don't match the swap fall back to
      // their stored path (located lazily at view time, else blank).
      const located0 = probe.located[0] ?? frames[0];
      const swap = computePrefixSwap(frames[0], located0);
      const located = swap
        ? frames.map((f) => applyPrefixSwap(f, swap.oldPrefix, swap.newPrefix) ?? f)
        : frames.slice();
      try {
        await applyImageSequenceLocation(video, located);
        return true;
      } catch (err) {
        console.error(`[video] ImageVideo auto-locate failed under "${dir}":`, err);
        return false;
      }
    }
    const cut = dir.lastIndexOf(sep);
    if (cut <= 0) break;
    dir = dir.substring(0, cut);
  }
  return false;
}

/** Check if a filename looks like a fetchable URL. */
export function isFetchableUrl(filename: string | string[]): boolean {
  const f = Array.isArray(filename) ? filename[0] ?? "" : filename;
  return /^(https?:|blob:|data:)/i.test(f);
}

/**
 * Point a single-file video at a new path, in memory AND in what gets saved.
 * sleap-io.js writes `backendMetadata.filename` (set in every SLEAP-written
 * file) in place of `video.filename` when one exists, so changing only
 * `video.filename` would keep the old path in the saved `.slp`, and sleap-nn
 * (which reads the saved file) would look for the video there.
 */
export function setVideoPath(video: Video, path: string): void {
  video.filename = path;
  const meta = video.backendMetadata as Record<string, unknown> | undefined;
  if (meta && typeof meta.filename === "string") meta.filename = path;
}

/**
 * A video the user relinked by hand: the project now differs from the file, so
 * it needs saving, and crash recovery must rewrite its base (a path is not a
 * per-frame edit).
 */
export function markVideoRelinked(): void {
  const state = useAppStore.getState();
  // Relinking a missing video to view a View-only file must not dirty it.
  if (state.labels?.sourceFormat?.access === "view") return;
  state.markChanged();
  dirtyFrameTracker.markStructural();
}

/** Check if a video is missing its backend (unresolved external file). */
export function isVideoMissing(video: Video): boolean {
  if (video.hasEmbeddedImages) return false;
  // Not open, but it opens on its next use: located and never viewed, or
  // closed while idle. Present, unless its file was gone when last tried.
  if (deferredSource(video) && !isSourceFileGone(video)) return false;
  return video.backend === null && !isFetchableUrl(video.filename);
}

/** The resolved-but-not-yet-opened path for a lazily deferred video, if any. */
function getLazyPath(video: Video): string | undefined {
  const meta = video.backendMetadata as Record<string, unknown> | undefined;
  const p = meta?.lazyPath;
  return typeof p === "string" ? p : undefined;
}

/** Where a video that isn't open now opens from: first view, or closed while idle. */
function deferredSource(video: Video): VideoSource | null {
  const lazyPath = getLazyPath(video);
  return lazyPath ? { kind: "path", path: lazyPath } : videoSource(video);
}

/** True for a video with no open backend that {@link ensureVideoBackend} is expected to open. */
export function isVideoDeferred(video: Video): boolean {
  return !video.backend && deferredSource(video) !== null && !isSourceFileGone(video);
}

/** Opens in progress, so two callers never build two backends for one video. */
const opening = new WeakMap<Video, Promise<boolean>>();

/** True while a closed video is being opened again, and may still turn out not to open. */
export function isVideoReopening(video: Video): boolean {
  return opening.has(video) && videoSource(video) !== null;
}

/**
 * Open a lazily-deferred video's backend on first use, or again after it was
 * closed while idle (see videoBackendPool.ts; it keeps where the video was
 * opened from). When
 * {@link resolveExternalVideos} runs with `lazy`, it records the resolved path
 * in `backendMetadata.lazyPath` without opening the file; this opens the decoder
 * on demand (the LUC3D pattern). No-op if already open or not deferred. Clears
 * `lazyPath` after the attempt (success or failure), so a video that fails to
 * decode falls through to the normal missing/unsupported flow.
 *
 * Opens via {@link assignVideoBackendFromPath} — a byte-range (RangeSource)
 * open, NOT a whole-file read — so deferring a multi-GB external video and then
 * viewing it doesn't pull the entire file into the WebView renderer (which OOMs
 * and crashes it). This mirrors the manual-locate path; only the timing differs.
 * (Before this, the first-view open read the whole file via `readFile`, which
 * re-introduced for the lazy path the exact OOM the range reader (#200) fixed
 * for the eager/locate paths — the lazy feature (#195) landed minutes later and
 * opened the old whole-file way.)
 *
 * A closed video that fails to open again keeps its source and is tried again,
 * but not within {@link REOPEN_RETRY_MS} of the failure unless the user selects
 * it again or `retryNow` is given (a job, which asks once).
 */
export async function ensureVideoBackend(
  video: Video,
  { retryNow = false }: { retryNow?: boolean } = {}
): Promise<boolean> {
  const inProgress = opening.get(video);
  // The backend is on the video before its first read has shown that it works.
  // Opening again may well fail there, so wait for the outcome.
  if (inProgress && isVideoReopening(video)) return inProgress;
  if (video.backend) return true;
  if (inProgress) return inProgress;
  const source = deferredSource(video);
  if (!source || (!retryNow && reopenWaitMs(video) > 0)) return false;
  const reopening = videoSource(video) !== null;
  const open = (async () => {
    try {
      const ok = await openFromSource(video, source, { reopening });
      // It opened before, so a failure now is likely a passing one (a slow or
      // reconnecting mount, a decoder out of memory): a later use tries again.
      // While its file isn't there the video shows as missing.
      if (!ok && reopening) {
        const gone = await isSourceGone(source);
        noteReopenFailed(video, gone);
        if (gone) video.backendError = null; // "not found", not "can't be decoded"
      }
      return ok;
    } finally {
      delete (video.backendMetadata as Record<string, unknown>).lazyPath;
      opening.delete(video);
    }
  })();
  opening.set(video, open);
  return open;
}

/** True only when the file isn't there now; an unreachable URL doesn't count. */
async function isSourceGone(source: VideoSource): Promise<boolean> {
  try {
    if (source.kind === "path") return !(await (await getPlatform()).exists(source.path));
    if (source.kind === "file") await source.file.slice(0, 1).arrayBuffer();
    return false;
  } catch {
    return source.kind === "file"; // the picked file was moved or deleted
  }
}

/**
 * A video that was open before couldn't be opened again, though its file is
 * there. The message is the reason, empty when there is none to give.
 */
export class VideoReopenError extends Error {
  constructor(reason = "") {
    super(reason);
    this.name = "VideoReopenError";
  }
}

function openFromSource(
  video: Video,
  source: VideoSource,
  opts: Pick<AssignBackendOptions, "reopening">
): Promise<boolean> {
  const all = { silent: true, ...opts };
  switch (source.kind) {
    case "path":
      return assignVideoBackendFromPath(video, source.path, all);
    case "file":
      return assignVideoBackend(video, source.file, all);
    case "url":
      return assignVideoBackendFromUrl(video, source.url, { ...all, headers: source.headers });
  }
}

/**
 * Run `fn`, which reads `video`'s frames, with the video kept open until it is
 * done, opened again first if it was closed while idle. Copy a frame inside
 * `fn`: closing a backend frees the frames it returned. A video that was never
 * viewed is not opened for this; `fn` still runs then, and its reads give null.
 */
export async function withOpenVideo<T>(video: Video, fn: () => Promise<T>): Promise<T> {
  const release = holdVideoBackend(video);
  try {
    if (wasVideoOpened(video)) await ensureVideoBackend(video);
    return await fn();
  } finally {
    release();
  }
}

/**
 * Why a video has no usable backend, for actionable messaging:
 * - "unsupported-codec": the file was found and read, but its codec can't be
 *   decoded here (e.g. 10-bit HEVC, which WebCodecs rejects in the browser and
 *   the Linux WebView). The fix is to transcode, not to relocate.
 * - "missing": the file couldn't be located.
 * Returns null when the video is fine (has a backend), is an image sequence
 * awaiting a folder, or is a fetchable URL.
 */
export type VideoIssue = "missing" | "unsupported-codec" | null;
export function videoIssue(video: Video): VideoIssue {
  if (!isVideoMissing(video)) return null;
  const kind = video.backendError?.kind;
  if (kind === "decode" || kind === "unsupported-format") {
    return "unsupported-codec";
  }
  return "missing";
}

/**
 * Classify a thrown backend-open error into a structured {@link VideoBackendError}
 * so the UI can show WHY a video failed rather than a blanket "not found".
 * sleap-io.js throws `UnsupportedVideoFormatError` for whole-container formats it
 * can't read (MPEG program streams — `.avi`/`.wmv` are now demuxed) and
 * "Codec <x> not supported" / decode errors for unplayable codecs (including an
 * AVI/WMV whose payload is Xvid/DivX/WMV3/VC-1). We only call this after a file
 * was located and read, so an
 * open failure here is a codec/decode problem (not a missing file) — hence the
 * default codec kind. Pure + decoder-independent (unit-tested).
 */
export function classifyVideoError(err: unknown): VideoBackendError {
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  if (name === "UnsupportedVideoFormatError" || name === "UnsupportedTiffError") {
    return { kind: "unsupported-format", message };
  }
  return { kind: "decode", message };
}

/** True for a single `.tif`/`.tiff` filename (a TIFF stack video). Pure. */
export function isTiffStackFilename(filename: string | string[]): boolean {
  return typeof filename === "string" && isTiffName(withoutUrlQuery(filename));
}

/** What a saved TIFF stack entry tells {@link TiffVideoBackend.create}. */
export type TiffVideoHints = Pick<TiffVideoOptions, "format" | "shape">;

/**
 * The frame layout a `.slp` saved for a TIFF stack (Python `TiffVideo.format`:
 * `multi_page`, `HWT`, `THW`, `THWC` or `CHWT`), so a reopen or relink reads
 * the frames the labels were made on instead of re-detecting the layout
 * (which can give a different frame count). Only a valid layout is passed,
 * with the saved `shape` when it is a valid `[frames, H, W, C]` (the reader
 * decides which layouts let it trust that frame count as a page count). Pure.
 */
export function tiffHintsForVideo(video: Video): TiffVideoHints {
  const meta = (video.backendMetadata ?? {}) as Record<string, unknown>;
  if (!isTiffLayout(meta.format)) return {};
  const shape = meta.shape;
  const validShape =
    Array.isArray(shape) &&
    shape.length === 4 &&
    shape.every((n) => Number.isInteger(n) && n > 0);
  return validShape
    ? { format: meta.format, shape: shape as [number, number, number, number] }
    : { format: meta.format };
}

/**
 * Clear the loader's "decode" error on a TIFF stack it could not open BY PATH,
 * so the video reads as missing (locate it) instead of "unsupported codec".
 *
 * The signal is structural: the app's browser bundle (the WebView too)
 * registers no path byte source (`canOpenPaths` false), so the loader can't
 * open ANY local TIFF by path and its "decode" error can only mean "not
 * opened". Only where a path byte source exists (Node) does the library's
 * message decide, as a fallback. A TIFF that was found and failed to decode
 * keeps its error (e.g. an `UnsupportedTiffError`, which the loader records as
 * "unsupported-format"), and so does a URL. Returns true if it changed.
 */
export function markUnopenedTiffAsMissing(
  video: Video,
  canOpenPaths: boolean = hasFileByteSourceFactory()
): boolean {
  if (video.backend || !isTiffStackFilename(video.filename)) return false;
  if (isFetchableUrl(video.filename)) return false;
  const err = video.backendError;
  if (err?.kind !== "decode") return false;
  if (canOpenPaths && !/from a path requires|registered byte source/i.test(err.message ?? "")) {
    return false;
  }
  video.backendError = null;
  return true;
}

/**
 * Whether a video is an image-sequence (ImageVideo): a list of image paths, or a
 * single image-extension filename, or one the loader flagged as such. These are
 * decoded by sleap-io.js's ImageVideoBackend via the injected image reader
 * during loadSlp — they must NOT be auto-resolved into a single-file (mp4box)
 * backend, which would hang on a JPEG.
 */
export function isImageSequenceVideo(video: Video): boolean {
  if (video.backendError?.kind === "image-sequence") return true;
  if (Array.isArray(video.filename)) return true;
  // A single `.tif`/`.tiff` is a TIFF STACK (every page a frame — Python
  // sleap-io's `TiffVideo`), opened as one file by path/range like any other
  // video, never as a 1-image sequence. Only PNG/JPEG/BMP singles are images.
  return /\.(png|jpe?g|bmp)$/i.test(video.filename);
}

/**
 * Resolve a video filename to an absolute path given the project file path.
 * Handles absolute paths (returned as-is), relative paths (resolved against
 * the project directory), and basenames.
 */
export function resolveVideoPath(
  video: Video,
  projectPath: string | null
): string {
  const raw = Array.isArray(video.filename)
    ? video.filename[0]
    : video.filename;
  if (!raw) return "";
  // Already absolute (Unix or Windows)
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) return raw;
  // Resolve relative paths against the project file's directory
  if (projectPath) {
    const sep = projectPath.includes("\\") ? "\\" : "/";
    const dir = projectPath.substring(0, projectPath.lastIndexOf(sep));
    return dir + sep + raw.replace(/[\\/]/g, sep);
  }
  return raw;
}

/**
 * How far up the .slp's parent chain we graft a relative video path before
 * giving up (see candidate 2 below). Bounds the worst-case number of `exists`
 * probes per genuinely-missing video; 8 comfortably covers realistic project
 * nesting while staying cheap on slow mounts.
 */
const MAX_ANCESTOR_WALK = 8;

/**
 * Generate candidate absolute paths for a video file, given the project path.
 * Returns paths to try in priority order:
 * 1. The raw filename if it's already absolute, then that path re-rooted
 *    above the labels file (`ancestorGraftCandidates`): wherever the two
 *    trees share a folder name, then near ancestors with short tails.
 * 2. The relative path grafted onto the project directory AND each of its
 *    ancestors, closest-first (see #188).
 * 3. The basename resolved against the project directory (for moved projects).
 */
export function getVideoPathCandidates(
  video: Video,
  projectPath: string
): string[] {
  const raw = Array.isArray(video.filename)
    ? video.filename[0] ?? ""
    : video.filename;
  if (!raw) return [];

  const sep = projectPath.includes("\\") ? "\\" : "/";
  const projectDir = projectPath.substring(0, projectPath.lastIndexOf(sep));
  const baseName = getBasename(raw);
  const isAbsolute =
    raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw);

  const candidates: string[] = [];
  const add = (p: string) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  // 1. If absolute, try as-is, then check shared-directory anchor against the
  //    .slp's dir and its ancestors (handles predictions saved into a child
  //    output folder like `predictions/` or `out/` below the video),
  //    then graft trailing tails onto the project dir — a cross-machine
  //    absolute path (e.g. a Linux `/home/...` path on a Windows/macOS mount).
  if (isAbsolute) {
    add(raw);
    // Re-rooted above the labels file: where the stored path and the labels
    // file's own path share a folder name (predictions written on a cluster
    // and opened from a mounted share), best match first. Reaches sibling
    // subtrees that grafting onto the labels folder alone cannot.
    for (const c of ancestorGraftCandidates(raw, projectDir)) add(c);
    const rawParts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
    const rawDirParts = rawParts.slice(0, -1);
    const dirParts = projectDir.replace(/\\/g, "/").split("/").filter(Boolean);
    const dirIsUnixRoot = projectDir.startsWith("/");
    const dirPrefix = dirIsUnixRoot ? "/" : "";
    // Walk projectDir and its ancestors to find a shared directory anchor
    // (deepest ancestor, longest shared suffix first).
    const maxAnc = Math.min(dirParts.length, MAX_ANCESTOR_WALK + 1);
    for (let anc = 0; anc < maxAnc; anc++) {
      const ldParts = dirParts.slice(0, dirParts.length - anc);
      const maxL = Math.min(ldParts.length, rawDirParts.length);
      let matched = false;
      for (let L = maxL; L >= 1; L--) {
        const suffix = ldParts.slice(ldParts.length - L);
        // Find last contiguous occurrence of `suffix` inside `rawDirParts`
        let end = -1;
        for (let start = rawDirParts.length - L; start >= 0; start--) {
          let ok = true;
          for (let j = 0; j < L; j++) {
            if (rawDirParts[start + j] !== suffix[j]) {
              ok = false;
              break;
            }
          }
          if (ok) {
            end = start + L;
            break;
          }
        }
        if (end >= 0) {
          const remainder = rawDirParts.slice(end);
          add(dirPrefix + [...ldParts, ...remainder, baseName].join(sep));
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
    for (const c of tailGraftCandidates(raw, projectDir, {
      maxDepth: MAX_ANCESTOR_WALK,
    })) {
      add(c);
    }
  } else {
    // 2. Graft the relative path onto the .slp's directory AND each ancestor,
    //    closest-first. SLEAP stores video paths relative to the directory the
    //    project was saved from — often an ANCESTOR of where the .slp ended up
    //    (e.g. the .slp sits in tests/data/slp_hdf5/ but the video path is
    //    tests/data/json_format_v1/clip.mp4, relative to the repo root three
    //    levels up). Grafting only onto the .slp dir — the old behavior, now
    //    the i=0 iteration — produced a doubled, always-missing path; walking
    //    ancestors reaches the real file. Mirrors SLEAP-python's on-load
    //    resolution intent (#188).
    const relative = raw.replace(/[\\/]/g, sep);
    let dir = projectDir;
    for (let i = 0; i <= MAX_ANCESTOR_WALK; i++) {
      add(dir + sep + relative);
      const cut = dir.lastIndexOf(sep);
      if (cut <= 0) break; // reached the filesystem root
      dir = dir.substring(0, cut);
    }
  }

  // 3. Basename only, in the project dir (for moved/reorganized projects).
  add(projectDir + sep + baseName);

  return candidates;
}

/** Options for auto-resolving videos from the filesystem. */
export interface AutoResolveOptions {
  /** Full path to the SLP project file. */
  projectPath: string;
  /** Check if a file exists at the given path. */
  exists: (path: string) => Promise<boolean>;
  /** Read a file from the filesystem. */
  readFile: (path: string) => Promise<Uint8Array>;
  /**
   * Defer opening each external video's backend. When true, resolution only
   * *locates* the file (an `exists()` check) and records the resolved path in
   * `backendMetadata.lazyPath`; the file is NOT read and no decoder is built.
   * The backend is opened on first view via {@link ensureVideoBackend}. This
   * turns load from O(N videos read+decoded) into O(1) — you view one at a time.
   * Dimensions/frame-count come from the `.slp` metadata (`video.shape`), so the
   * Videos panel is unaffected. Default false (open everything eagerly).
   */
  lazy?: boolean;
}

/**
 * After loadSlp() returns, detect videos with no backend (external MP4s that
 * couldn't be resolved) and attempt auto-resolution.
 *
 * In Tauri mode (when options are provided), tries to resolve each single-file
 * video's path relative to the project directory, reads the file via the FS
 * plugin, and creates a backend from the bytes. Falls back to showing a toast
 * for any videos that can't be auto-resolved.
 *
 * Image sequences (ImageVideo) are NOT handled here: the SLP reader resolves and
 * opens them itself via the injected FsResolver (issue #213 / sleap-io.js#216),
 * so a resolvable sequence already carries a working backend and an unresolvable
 * one already carries backend === null + backendError.kind === "image-sequence".
 * This function only skips them (never routes a frame list into the single-file
 * path) and leaves the missing ones for the Locate-folder flow.
 */
export async function resolveExternalVideos(
  labels: Labels,
  options?: AutoResolveOptions
): Promise<void> {
  // Drop the HDF5 containers held for the PREVIOUS project's videos. Every
  // project open reaches here before any container is opened for the new one,
  // making this the one safe release point (see releaseHdf5Containers). Must be
  // before the early return below, so switching to a project with no missing
  // videos still frees the old readers.
  await releaseHdf5Containers();

  // A TIFF stack referenced by path can't be opened by the loader itself here
  // (the browser bundle has no path byte source), which it records as a
  // "decode" failure. That is a file to locate, not an unsupported codec.
  for (const video of labels.videos) markUnopenedTiffAsMissing(video);

  // Validate existing backends: loadSlp may have created URL-fetch backends
  // (e.g. Mp4BoxVideoBackend) with local filesystem paths (which cannot be
  // fetched over HTTP in Tauri — and on Vite dev server even return 200 OK
  // index.html!). On desktop (`options` provided), discard any non-embedded,
  // non-URL, non-image-sequence fetch backend immediately instead of awaiting
  // a bogus HTTP fetch, so auto-resolution locates the file natively and opens
  // it via RangeSource. For real URL backends (or browser mode), await `ready`
  // and null out broken ones.
  await Promise.all(
    labels.videos.map(async (video) => {
      if (!video.backend || !("ready" in video.backend)) return;
      if (
        options &&
        !video.hasEmbeddedImages &&
        !isFetchableUrl(video.filename) &&
        !isImageSequenceVideo(video)
      ) {
        try {
          video.backend.close?.();
        } catch {
          /* ignore */
        }
        video.backend = null;
        return;
      }
      try {
        await (video.backend as { ready: Promise<unknown> }).ready;
      } catch (err) {
        console.log(
          `[video] Backend failed for "${Array.isArray(video.filename) ? video.filename[0] : video.filename}", clearing for re-resolution`
        );
        try {
          video.backend.close?.();
        } catch {
          /* ignore */
        }
        video.backend = null;
        video.backendError = classifyVideoError(err);
      }
    })
  );

  const unresolvedVideos = labels.videos.filter(isVideoMissing);
  if (unresolvedVideos.length === 0) return;

  let resolvedCount = 0;
  // Videos found through a path change saved on this computer earlier, per
  // change: said in the summary, so a project that "just opens" from another
  // machine's paths shows what made it work.
  const byRemembered = new Map<string, { swap: VideoPrefixSwap; count: number }>();

  // Try auto-resolution if we have filesystem access and a project path
  if (options) {
    // Remembered prefix swaps (e.g. /root/vast → /Volumes/talmo) learned from a
    // past manual locate. Reapplying them here reaches SIBLING subtrees that the
    // tail-graft candidates below can't (they only graft onto the .slp's own
    // dir + ancestors). Each swapped path is still gated by exists() in the
    // candidate loop, so a stale/coincidental mapping never adopts a wrong file.
    const savedSwaps = useAppStore.getState().videoPrefixSwaps;
    // Path changes learned from the videos located so far in THIS open: the
    // next video usually moved the same way, so its first probe is a hit.
    const learnedSwaps: { oldPrefix: string; newPrefix: string }[] = [];
    for (const video of unresolvedVideos) {
      // Image sequences (ImageVideo) never go through the single-file (mp4box)
      // path below (it would hang on a JPEG). The SLP reader's FsResolver opens
      // resolvable ones during loadSlp, but it does NOT graft RELATIVE frame
      // paths onto the .slp directory — so a sequence whose frames sit beside
      // the .slp (e.g. `frames/001.png` → `<slp_dir>/frames/001.png`) arrives
      // here missing. Auto-locate those against the project dir + ancestors,
      // the same walk single-file videos get (#215); leave the rest for the
      // manual "Locate folder" flow.
      if (isImageSequenceVideo(video)) {
        if (await autoLocateImageSequence(video, options.projectPath, options.exists)) {
          resolvedCount++;
        }
        continue;
      }
      // Persisted-swap candidates first (they can reach sibling subtrees),
      // then the tail-graft candidates. Dedupe, preserving order.
      const stored = Array.isArray(video.filename)
        ? video.filename[0] ?? ""
        : video.filename;
      const swapCandidates = [...learnedSwaps, ...savedSwaps]
        .map((s) => applyPrefixSwap(stored, s.oldPrefix, s.newPrefix))
        .filter((p): p is string => p !== null);
      const raw = [
        ...swapCandidates,
        ...getVideoPathCandidates(video, options.projectPath),
      ];
      const candidates = raw.filter((p, i) => p !== "" && raw.indexOf(p) === i);
      console.log(
        `[video] Resolving "${Array.isArray(video.filename) ? video.filename[0] : video.filename}", candidates:`,
        candidates
      );
      // Probe every candidate at once (each is a round trip on a network
      // drive; one after another, a video with no match cost dozens of them),
      // then take them in priority order.
      const present = await Promise.all(
        candidates.map((c) => options.exists(c).catch(() => false))
      );
      for (const [i, candidatePath] of candidates.entries()) {
        try {
          const found = present[i];
          if (found) {
            console.log(`[video] Found at: ${candidatePath}`);
            // Remember how the path changed: for the videos after this one,
            // and (kept in Preferences ▸ Files) for other projects from the
            // same place. Only ever adopted where the remapped file exists.
            const swap =
              stored !== candidatePath ? computePrefixSwap(stored, candidatePath) : null;
            const remembered = savedSwaps.find(
              (s) => applyPrefixSwap(stored, s.oldPrefix, s.newPrefix) === candidatePath,
            );
            const noteRemembered = () => {
              if (!remembered || stored === candidatePath) return;
              const key = `${remembered.oldPrefix}\n${remembered.newPrefix}`;
              const entry = byRemembered.get(key) ?? { swap: remembered, count: 0 };
              entry.count++;
              byRemembered.set(key, entry);
              (video.backendMetadata as Record<string, unknown>).resolvedBy = {
                kind: "remembered",
                oldPrefix: remembered.oldPrefix,
                newPrefix: remembered.newPrefix,
              };
            };
            const learn = () => {
              if (!swap) return;
              if (
                !learnedSwaps.some(
                  (s) => s.oldPrefix === swap.oldPrefix && s.newPrefix === swap.newPrefix
                )
              ) {
                learnedSwaps.unshift(swap);
                // A relative stored path has no prefix to swap for other projects.
                if (swap.oldPrefix !== "") useAppStore.getState().addVideoPrefixSwap(swap);
              }
            };
            // Preserve the original SLP path before rewriting video.filename.
            const origFilename = Array.isArray(video.filename)
              ? video.filename[0] ?? ""
              : video.filename;
            const meta = video.backendMetadata as Record<string, unknown>;
            if (options.lazy) {
              // #195 fast-open: file located — record the path and defer the
              // read + decode to first view (ensureVideoBackend). No I/O here.
              if (origFilename !== candidatePath) meta.sourceFilename = origFilename;
              meta.lazyPath = candidatePath;
              setVideoPath(video, candidatePath);
              resolvedCount++;
              noteRemembered();
              learn();
              break;
            }
            // Eager path: byte-range open, no whole-file read (#200).
            const ok = await assignVideoBackendFromPath(video, candidatePath, {
              silent: true,
            });
            if (ok) {
              if (origFilename !== candidatePath) {
                meta.sourceFilename = origFilename;
              }
              setVideoPath(video, candidatePath);
              resolvedCount++;
              noteRemembered();
              learn();
              break;
            }
          }
        } catch (err) {
          console.warn(`[video] Failed to resolve "${candidatePath}":`, err);
        }
      }
    }
  }

  // Summarize remaining unusable videos, split by reason so the message is
  // actionable: files we genuinely couldn't locate vs. files that WERE found but
  // use a codec we can't decode (e.g. 10-bit HEVC). Lumping both as "not found"
  // sent users hunting for files that are actually present.
  const stillMissing = labels.videos.filter(isVideoMissing);
  const unsupported = stillMissing.filter(
    (v) => videoIssue(v) === "unsupported-codec"
  );
  const notFound = stillMissing.filter((v) => videoIssue(v) === "missing");
  if (notFound.length > 0) {
    const n = notFound.length;
    toast.info(
      `${n} video${n > 1 ? "s" : ""} not found. Use the Videos panel to locate them.`,
      {
        description:
          "Annotations will be visible but video frames will be blank.",
      }
    );
  }
  if (unsupported.length > 0) {
    const n = unsupported.length;
    toast.error(`${n} video${n > 1 ? "s" : ""} use an unsupported codec`, {
      description:
        "Can't be decoded here (e.g. 10-bit HEVC). Transcode to H.264: " +
        "ffmpeg -i in.mp4 -c:v libx264 -pix_fmt yuv420p out.mp4",
    });
  }

  if (resolvedCount > 0) {
    toast.success(`Auto-resolved ${resolvedCount} video${resolvedCount > 1 ? "s" : ""}`, {
      description: rememberedSummary([...byRemembered.values()]),
    });
  }
}

/**
 * "2 by a path change remembered on this computer: /mnt/vast → V:", for the
 * auto-resolve summary; `undefined` when no remembered change was used.
 * Exported for unit tests.
 */
export function rememberedSummary(used: { swap: VideoPrefixSwap; count: number }[]): string | undefined {
  if (used.length === 0) return undefined;
  const total = used.reduce((n, u) => n + u.count, 0);
  const shown = used
    .slice(0, 2)
    .map((u) => `${u.swap.oldPrefix || "(relative paths)"} → ${u.swap.newPrefix}`)
    .join("; ");
  const more = used.length > 2 ? `, and ${used.length - 2} more` : "";
  return `${total} by ${used.length === 1 ? "a path change" : "path changes"} remembered on this computer: ${shown}${more}. Preferences ▸ Files lists them.`;
}

/** Minimal filesystem surface needed to relocate-and-verify a sibling video. */
interface FsProbe {
  exists: (path: string) => Promise<boolean>;
  readFile: (path: string) => Promise<Uint8Array>;
}

/**
 * After one missing video is located, relocate the OTHER missing videos by
 * applying the same `oldPrefix` → `newPrefix` head swap, adopting a result only
 * if the file actually exists AND its backend opens. Tauri-only (needs real
 * filesystem access). Returns the number of siblings resolved.
 *
 * Port of SLEAP-python's `filenames_prefix_change` — the existence check is the
 * safety net that keeps a coincidental basename match from adopting a wrong file.
 */
async function propagatePrefixSwap(
  labels: Labels,
  located: Video,
  oldPrefix: string,
  newPrefix: string,
  fs: FsProbe
): Promise<number> {
  let count = 0;
  for (const video of labels.videos) {
    if (video === located) continue;
    if (!isVideoMissing(video)) continue;
    // Image sequences are lists of frames, not a single-file head swap.
    if (isImageSequenceVideo(video)) continue;

    const stored = Array.isArray(video.filename)
      ? video.filename[0] ?? ""
      : video.filename;

    // Boundary-safe head swap (shared with the reapply-on-open path).
    const candidate = applyPrefixSwap(stored, oldPrefix, newPrefix);
    if (!candidate) continue;
    try {
      if (!(await fs.exists(candidate))) continue;
      const ok = await assignVideoBackendFromPath(video, candidate, {
        silent: true,
      });
      if (ok) {
        const orig = Array.isArray(video.filename)
          ? video.filename[0] ?? ""
          : video.filename;
        if (orig !== candidate) {
          (video.backendMetadata as Record<string, unknown>).sourceFilename =
            orig;
        }
        setVideoPath(video, candidate);
        count++;
      }
    } catch (err) {
      console.warn(`[video] prefix-swap relocate failed for "${candidate}":`, err);
    }
  }
  return count;
}

/** A native/browser file-dialog filter entry. */
interface VideoFileFilter {
  name: string;
  extensions: string[];
}

/**
 * Every extension that can back an already-existing Video: the media containers
 * plus the HDF5 containers (`.pkg.slp`/`.h5`), which a `.slp` references
 * whenever the project was predicted or re-saved against a training package.
 *
 * A function, not a module-level const: `SUPPORTED_VIDEO_EXTS` is declared
 * further down this file, so evaluating it up here would hit its TDZ at import.
 */
function relinkableVideoExts(): string[] {
  return [...SUPPORTED_VIDEO_EXTS, ...HDF5_VIDEO_EXTS];
}

/**
 * File-dialog filters for LOCATING or REPLACING an existing video.
 *
 * The legacy Qt GUI derives this filter from the MISSING FILE'S OWN extension
 * — `Missing file type (*.slp)` plus `Any File (*.*)`
 * (`sleap/gui/dialogs/missingfiles.py:105-115`) — precisely so that relinking is
 * never narrowed to formats the project doesn't use. A fixed video-only list
 * does the opposite: it hides the `.pkg.slp` the user has to pick. So put the
 * current source's own extension first and offer every relinkable source after
 * it (switching container is legitimate — a package re-exported to MP4, say).
 *
 * Distinct from the IMPORT filters ({@link pickVideoFiles} without
 * `relinking`), which stay media-only: there, a `.slp` means "open this
 * project", not "import this as a video".
 */
export function locateVideoFilters(
  current?: string | string[] | null
): VideoFileFilter[] {
  const exts = relinkableVideoExts();
  const own = current ? fileExt(getBasename(current)) : "";
  if (!own || !exts.includes(own)) {
    return [{ name: "Video files", extensions: exts }];
  }
  return [
    { name: `${own.toUpperCase()} files`, extensions: [own] },
    { name: "All video sources", extensions: exts },
  ];
}

/** Folder of the video located last, this session: its siblings are often beside it. */
let lastLocatedFolder: string | null = null;

/** Everything before the last separator of `p` ("" when it has none). */
function dirnameOf(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i > 0 ? p.slice(0, i) : "";
}

/**
 * Where a "Locate" dialog for `video` should open, with the wanted file name
 * filled in: the first of these folders that exists.
 *
 * 1. Where the stored path would be after each remembered path change, or as
 *    much of that as exists (the share is mounted, a subfolder was renamed).
 * 2. The folder the last video was located in, this session.
 * 3. Where the stored path lands when re-rooted above the project (see
 *    `ancestorGraftCandidates`), or as much of that as exists, skipping the
 *    project's own folder: auto-resolve already looked there.
 * 4. The project's folder.
 *
 * `undefined` when there is nothing to go on (the dialog opens where the OS
 * last left it). Exported for unit tests.
 */
export async function locateDialogStart(
  video: Video,
  exists: (path: string) => Promise<boolean>,
  projectPath: string | null = useAppStore.getState().projectPath,
  swaps: readonly { oldPrefix: string; newPrefix: string }[] = useAppStore.getState()
    .videoPrefixSwaps,
  lastFolder: string | null = lastLocatedFolder,
): Promise<string | undefined> {
  return (await locateDialogStartInfo(video, exists, projectPath, swaps, lastFolder))?.path;
}

/**
 * {@link locateDialogStart}, with which of its rules chose the folder: the
 * Locate window says so, so that opening on a remembered path change (or on
 * the last folder used) is not a mystery.
 */
export async function locateDialogStartInfo(
  video: Video,
  exists: (path: string) => Promise<boolean>,
  projectPath: string | null = useAppStore.getState().projectPath,
  swaps: readonly { oldPrefix: string; newPrefix: string }[] = useAppStore.getState()
    .videoPrefixSwaps,
  lastFolder: string | null = lastLocatedFolder,
): Promise<{ path: string; reason: StartReason } | undefined> {
  const stored = Array.isArray(video.filename) ? video.filename[0] ?? "" : video.filename;
  const name = getBasename(stored);
  if (!name) return undefined;
  const projectDir = projectPath ? dirnameOf(projectPath) : "";
  const sepOf = (dir: string) => (dir.includes("\\") ? "\\" : "/");
  const here = (dir: string) => dir + (/[\\/]$/.test(dir) ? "" : sepOf(dir)) + name;
  const present = async (dir: string) => !!dir && (await exists(dir).catch(() => false));

  // The deepest folder of `path`'s own chain that exists, at most `maxUp`
  // levels above its folder (so a guess is never just a drive root).
  const deepestExisting = async (path: string, maxUp = 3): Promise<string | null> => {
    let dir = dirnameOf(path);
    for (let up = 0; dir && up <= maxUp; up += 1) {
      if (await present(dir)) return dir;
      dir = dirnameOf(dir);
    }
    return null;
  };

  for (const swap of swaps) {
    const moved = applyPrefixSwap(stored, swap.oldPrefix, swap.newPrefix);
    const dir = moved ? await deepestExisting(moved) : null;
    if (dir) {
      return {
        path: here(dir),
        reason: { kind: "remembered", swap: { oldPrefix: swap.oldPrefix, newPrefix: swap.newPrefix } },
      };
    }
  }
  if (lastFolder && (await present(lastFolder))) {
    return { path: here(lastFolder), reason: { kind: "last-located" } };
  }
  if (projectPath) {
    const folders = candidateFolders(getVideoPathCandidates(video, projectPath)).filter(
      (dir) => dir !== projectDir && dir !== dirnameOf(stored)
    );
    const found = await Promise.all(folders.slice(0, 12).map((dir) => present(dir)));
    const i = found.indexOf(true);
    if (i >= 0) return { path: here(folders[i]), reason: { kind: "near-project" } };
  }
  if (projectDir && (await present(projectDir))) {
    return { path: here(projectDir), reason: { kind: "project" } };
  }
  return undefined;
}

/**
 * Every place the app looks for `video` on its own when a project opens, in
 * the order it looks, with what sent it there: the stored path under each
 * path change saved on this computer, then the stored path itself and its
 * re-rootings on the project's folder and the ones above
 * ({@link getVideoPathCandidates}). For the Locate window's "where the app
 * looked", so a video that wasn't found says where it was expected.
 */
export function explainVideoCandidates(
  video: Video,
  projectPath: string | null = useAppStore.getState().projectPath,
  swaps: readonly VideoPrefixSwap[] = useAppStore.getState().videoPrefixSwaps,
): TriedPlace[] {
  const stored = Array.isArray(video.filename) ? video.filename[0] ?? "" : video.filename;
  if (!stored) return [];
  const out: TriedPlace[] = [];
  const add = (place: TriedPlace) => {
    if (place.path && !out.some((p) => p.path === place.path)) out.push(place);
  };
  for (const swap of swaps) {
    const moved = applyPrefixSwap(stored, swap.oldPrefix, swap.newPrefix);
    if (moved) {
      add({ path: moved, via: "remembered", swap: { oldPrefix: swap.oldPrefix, newPrefix: swap.newPrefix } });
    }
  }
  const absolute = stored.startsWith("/") || /^[A-Za-z]:[\\/]/.test(stored);
  if (projectPath) {
    for (const path of getVideoPathCandidates(video, projectPath)) {
      add({ path, via: path === stored ? "stored" : "near-project" });
    }
  } else if (absolute) {
    add({ path: stored, via: "stored" });
  }
  return out;
}

/** "23,957 frames · 1280 × 1024", from what the project stores of a video. */
function videoDetails(video: Video): string | undefined {
  const shape = video.shape;
  if (!shape) return undefined;
  const [frames, height, width] = shape;
  const parts: string[] = [];
  if (frames > 0) parts.push(`${frames.toLocaleString()} frame${frames === 1 ? "" : "s"}`);
  if (width > 0 && height > 0) parts.push(`${width} × ${height}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * What the app's Locate window is told about a missing video: its name, where
 * the project last saw it, the folder to open on (see
 * {@link locateDialogStart}) and the folders to search for the name as the
 * window opens, nearest first: where the last video was located, the opening
 * folder, then the project's folder and the two above it.
 */
export async function locateRequestFor(
  video: Video,
  exists: (path: string) => Promise<boolean>,
  projectPath: string | null = useAppStore.getState().projectPath,
  /** The project's videos: the other missing ones are told to the window too. */
  videos: readonly Video[] = [],
): Promise<LocateRequest> {
  const stored = Array.isArray(video.filename) ? video.filename[0] ?? "" : video.filename;
  const start = await locateDialogStartInfo(video, exists, projectPath).catch(() => undefined);
  const startFolder = start ? dirnameOf(start.path) : null;
  const shape = video.shape;
  const otherMissing = videos
    .filter((v) => v !== video && isVideoMissing(v) && !isImageSequenceVideo(v))
    .map((v) => (Array.isArray(v.filename) ? v.filename[0] ?? "" : v.filename))
    .filter((p) => p !== "");
  const projectFolder = projectPath ? dirnameOf(projectPath) : null;
  const searchRoots: string[] = [];
  const add = (dir: string | null) => {
    // Not a lone separator or a bare server (`\\nas`), which the folders
    // above a share's come to: neither is a folder to search.
    if (!dir || /^[\\/]+$/.test(dir) || /^(\\\\|\/\/)[^\\/]+$/.test(dir)) return;
    if (!searchRoots.includes(dir)) searchRoots.push(dir);
  };
  add(lastLocatedFolder);
  add(startFolder);
  add(projectFolder);
  const parent = projectFolder ? dirnameOf(projectFolder) : "";
  add(parent || null);
  add(parent ? dirnameOf(parent) || null : null);
  return {
    kind: "file",
    names: [getBasename(stored)],
    storedPath: stored,
    details: videoDetails(video),
    startFolder,
    startReason: start?.reason,
    expected: shape
      ? {
          frames: shape[0] > 0 ? shape[0] : undefined,
          height: shape[1] > 0 ? shape[1] : undefined,
          width: shape[2] > 0 ? shape[2] : undefined,
        }
      : undefined,
    otherMissing,
    tried: explainVideoCandidates(video, projectPath),
    searchRoots,
    projectFolder,
    extensions: relinkableVideoExts().map((ext) => `.${ext}`),
    // A same-named .slp or .h5 beside a video is nearly always its labels or
    // analysis, not the recording: only containers count as another format.
    // Nor does a still image: `clip.png` beside `clip.mp4` is its thumbnail.
    otherFormats: SUPPORTED_VIDEO_EXTS.filter((ext) => backendKindForFilename(`x.${ext}`) !== "image").map(
      (ext) => `.${ext}`,
    ),
  };
}

/**
 * Open a file picker for a single video and assign its backend.
 * Returns true if a video was successfully loaded.
 *
 * When `labels` is provided and we resolve a real path (Tauri), the same path
 * change is propagated to the other missing videos (#188) — locate one moved
 * video and its siblings under the same moved root come back too.
 */
export async function resolveVideoFile(
  video: Video,
  labels?: Labels
): Promise<boolean> {
  const platform = await getPlatform();
  console.log(`[video] Picking video file via ${platform.isTauri ? "Tauri" : "browser"} dialog`);

  const wantedName = getBasename(video.filename);
  const storedPath = Array.isArray(video.filename)
    ? video.filename[0] ?? ""
    : video.filename;

  let result: Awaited<ReturnType<typeof platform.showOpenDialog>> | undefined;
  // What the Locate window decided about the path change (absent: the system
  // dialog was used, and the change is worked out and applied as before).
  let pick: LocatePick | undefined;

  // Desktop: the app's own Locate window, which names the file, shows where
  // the project last saw it and lists files of that name found nearby. The
  // system dialog stays one click away from it.
  if (platform.isTauri && wantedName) {
    const answer = await askLocate(
      await locateRequestFor(video, platform.exists, undefined, labels?.videos ?? []),
    );
    if (answer === null) return false;
    if (answer !== USE_SYSTEM_DIALOG) {
      pick = answer;
      result = answer.path;
    }
  }

  if (result === undefined) {
    // The system dialog (the browser's only one). Its title names the file
    // where the OS shows a title (Windows, Linux); macOS and the browser's
    // picker show none, so the name and where the project last saw the file
    // also stay up in the app.
    const hintId = "locate-video-hint";
    if (wantedName) {
      toast.info(`Locate ${wantedName}`, {
        id: hintId,
        description: storedPath && storedPath !== wantedName ? `Last seen at ${storedPath}` : undefined,
        duration: Infinity,
      });
    }
    // Filter by the missing source's OWN extension first (legacy-GUI parity), so
    // a missing `.pkg.slp` video source is selectable at all.
    try {
      result = await platform.showOpenDialog({
        filters: locateVideoFilters(video.filename),
        title: wantedName ? `Locate ${wantedName}` : "Locate video",
        defaultPath: platform.isTauri
          ? await locateDialogStart(video, platform.exists)
          : undefined,
      });
    } finally {
      toast.dismiss(hintId);
    }
  }

  if (!result) return false;

  if (typeof result === "string") {
    // Tauri: got a file path — open it lazily by byte range (no whole-file read,
    // so a multi-GB video doesn't freeze/crash the WebView).
    console.log(`[video] Loading video from path: ${result}`);
    const oldFilename = Array.isArray(video.filename)
      ? video.filename[0] ?? ""
      : video.filename;
    try {
      const name = getBasename(result);
      const ok = await assignVideoBackendFromPath(video, result, {
        pickHdf5Dataset: chooseHdf5Dataset,
      });
      if (!ok) return false; // assignVideoBackendFromPath already surfaced the reason
      // Update the video's filename to the resolved absolute path
      setVideoPath(video, result);
      markVideoRelinked();
      lastLocatedFolder = dirnameOf(result);
      toast.success(`Loaded video: ${name}`);

      // Propagate the same move to the other missing videos (#188).
      if (labels) {
        // The Locate window shows the path change and lets the user edit it,
        // or keep it to this one video; without it, work it out as before.
        const swap = pick?.swap !== undefined ? pick.swap : computePrefixSwap(oldFilename, result);
        if (swap) {
          // Remember the swap globally so future opens of OTHER projects from
          // the same relocated root auto-resolve without re-locating. Safe: it's
          // only ever adopted when the remapped file exists (superset of PyQt).
          if (pick?.remember !== false) useAppStore.getState().addVideoPrefixSwap(swap);
          const n =
            pick?.applyToOthers === false
              ? 0
              : await propagatePrefixSwap(labels, video, swap.oldPrefix, swap.newPrefix, platform);
          if (n > 0) {
            toast.success(
              `Located ${n} more video${n > 1 ? "s" : ""} by the same path change`
            );
          }
        }
      }
      return true;
    } catch (err) {
      console.error(`[video] Failed to read video file "${result}":`, err);
      return false;
    }
  } else if (result instanceof File) {
    // Browser: got a File object
    console.log(`[video] Loading video from File object: ${result.name} (${result.size} bytes)`);
    const ok = await assignVideoBackend(video, result, {
      pickHdf5Dataset: chooseHdf5Dataset,
    });
    if (!ok) return false;
    toast.success(`Loaded video: ${result.name}`);
    return true;
  }

  return false;
}

/**
 * Open a multi-file picker to batch-resolve multiple missing videos.
 * Matches picked files to videos by basename (case-insensitive).
 * Returns the number of videos successfully resolved.
 */
export async function resolveAllVideoFiles(
  videos: Video[]
): Promise<number> {
  const unresolvedVideos = videos.filter(isVideoMissing);
  if (unresolvedVideos.length === 0) return 0;

  const platform = await getPlatform();
  console.log(`[video] Batch-resolving ${unresolvedVideos.length} video(s) via ${platform.isTauri ? "Tauri" : "browser"} dialog`);
  // One dialog for many missing videos: offer every relinkable source rather
  // than any single video's extension (see locateVideoFilters).
  const videoFilters = locateVideoFilters(null);

  const names = unresolvedVideos.map((v) => getBasename(v.filename)).filter(Boolean);
  const hintId = "locate-video-hint";
  toast.info(
    names.length === 1 ? `Locate ${names[0]}` : `Locate ${names.length} missing videos`,
    {
      id: hintId,
      description:
        names.length > 1
          ? `Select them all at once: ${names.slice(0, 4).join(", ")}${names.length > 4 ? `, and ${names.length - 4} more` : ""}`
          : undefined,
      duration: Infinity,
    }
  );
  let result: Awaited<ReturnType<typeof platform.showOpenDialog>>;
  try {
    result = await platform.showOpenDialog({
      filters: videoFilters,
      multiple: true,
      title:
        names.length === 1 ? `Locate ${names[0]}` : `Locate ${names.length} missing videos`,
      defaultPath: platform.isTauri
        ? await locateDialogStart(unresolvedVideos[0], platform.exists).then((p) =>
            // Several files: open the folder, with no single name filled in.
            p && names.length > 1 ? dirnameOf(p) : p
          )
        : undefined,
    });
  } finally {
    toast.dismiss(hintId);
  }

  if (!result) {
    toast.warning("No video files selected");
    return 0;
  }

  // Normalize to arrays of {name, path?, getFile} for unified matching
  interface PickedVideo {
    name: string;
    path?: string;
    getFile: () => Promise<File>;
  }
  let picked: PickedVideo[];

  if (Array.isArray(result) && result.length > 0 && typeof result[0] === "string") {
    // Tauri: got string[] of file paths
    picked = (result as string[]).map((path) => ({
      name: getBasename(path),
      path,
      getFile: async () => {
        const bytes = await platform.readFile(path);
        return new File([bytes], getBasename(path), { type: "video/mp4" });
      },
    }));
  } else if (Array.isArray(result)) {
    // Browser: got File[]
    picked = (result as File[]).map((f) => ({
      name: f.name,
      getFile: async () => f,
    }));
  } else if (typeof result === "string") {
    // Tauri: single path (shouldn't happen with multiple:true but handle it)
    picked = [{
      name: getBasename(result),
      path: result,
      getFile: async () => {
        const bytes = await platform.readFile(result);
        return new File([bytes], getBasename(result), { type: "video/mp4" });
      },
    }];
  } else if (result instanceof File) {
    picked = [{ name: result.name, getFile: async () => result }];
  } else {
    return 0;
  }

  if (picked.length === 0) {
    toast.warning("No video files selected");
    return 0;
  }

  let matchCount = 0;
  let relinked = false;

  for (const video of unresolvedVideos) {
    const expectedName = getBasename(video.filename).toLowerCase();
    const match = picked.find(
      (p) => p.name.toLowerCase() === expectedName
    );

    if (match) {
      if (match.path) {
        // Tauri: lazy byte-range open by path (no whole-file read).
        await assignVideoBackendFromPath(video, match.path);
        setVideoPath(video, match.path);
        relinked = true;
      } else {
        await assignVideoBackend(video, await match.getFile());
      }
      matchCount++;
    }
  }

  // Special case: 1 unresolved video + 1 picked file -> assign even if names don't match
  if (
    matchCount === 0 &&
    unresolvedVideos.length === 1 &&
    picked.length === 1
  ) {
    const only = picked[0];
    if (only.path) {
      await assignVideoBackendFromPath(unresolvedVideos[0], only.path);
      setVideoPath(unresolvedVideos[0], only.path);
      relinked = true;
    } else {
      await assignVideoBackend(unresolvedVideos[0], await only.getFile());
    }
    matchCount = 1;
  }

  if (relinked) markVideoRelinked();
  if (matchCount > 0) {
    toast.success(`Loaded ${matchCount} video${matchCount > 1 ? "s" : ""}`);
  }

  if (matchCount < unresolvedVideos.length) {
    const remaining = unresolvedVideos.length - matchCount;
    toast.warning(
      `${remaining} video${remaining > 1 ? "s" : ""} could not be matched`,
      {
        description:
          "Annotations will be visible but some video frames will be blank.",
      }
    );
  }

  return matchCount;
}

/** Minimal structural shapes so the folder scan works with real
 *  File System Access handles AND plain mock objects in unit tests. */
interface FsEntryLike {
  kind: string;
}
interface FsDirLike extends FsEntryLike {
  entries(): AsyncIterableIterator<[string, FsEntryLike]>;
}

/** How deep to recurse / how many entries to visit when scanning a picked
 *  folder for missing videos — bounds the cost on a large / network mount. */
const MAX_VIDEO_SCAN_DEPTH = 8;
const MAX_VIDEO_SCAN_ENTRIES = 20000;

/**
 * Recursively scan a picked directory for files whose lowercased basename is in
 * `wantedKeys`, returning the first handle found per key. Bounded by depth and a
 * total-entry budget (network-mount safety) and early-exits once every wanted
 * key is found. Decoupled from the real File System Access API (structural
 * `FsDirLike`) so the walk is unit-testable with a mock tree.
 */
export async function collectHandlesByBasename(
  dir: FsDirLike,
  wantedKeys: Set<string>,
  opts?: { maxDepth?: number; maxEntries?: number }
): Promise<Map<string, FsEntryLike>> {
  const found = new Map<string, FsEntryLike>();
  const maxDepth = opts?.maxDepth ?? MAX_VIDEO_SCAN_DEPTH;
  const maxEntries = opts?.maxEntries ?? MAX_VIDEO_SCAN_ENTRIES;
  let visited = 0;

  const walk = async (d: FsDirLike, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    for await (const [name, handle] of d.entries()) {
      if (found.size >= wantedKeys.size) return; // every key matched — stop
      if (++visited > maxEntries) return; // budget exhausted (mount safety)
      if (handle.kind === "file") {
        const key = name.toLowerCase();
        if (wantedKeys.has(key) && !found.has(key)) found.set(key, handle);
      } else if (handle.kind === "directory") {
        await walk(handle as FsDirLike, depth + 1);
      }
    }
  };

  await walk(dir, 0);
  return found;
}

/** The folder names leading to a file, nearest first, lowercased. */
function folderTail(path: string): string[] {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).slice(0, -1).reverse().map((p) => p.toLowerCase());
}

/**
 * Which found file each missing video gets, for "Locate All Missing" on
 * desktop. `found` is the search's whole-name matches, nearest first. When
 * several files have a video's name (`cam1/video.mp4`, `cam2/video.mp4`), the
 * one whose folders end like the stored path's does; and a file another video
 * of that name already took is the last choice, so two videos are not both
 * pointed at one file while another of that name was found. Returns stored
 * path → found path (native paths), for the videos that got one.
 */
export function pickFolderMatches(
  storedPaths: string[],
  found: { path: string; wanted: string }[],
): Map<string, string> {
  const byName = new Map<string, string[]>();
  for (const m of found) {
    const key = m.wanted.toLowerCase();
    const list = byName.get(key);
    if (list) {
      if (!list.includes(m.path)) list.push(m.path);
    } else byName.set(key, [m.path]);
  }
  const taken = new Set<string>();
  const out = new Map<string, string>();
  for (const stored of storedPaths) {
    if (out.has(stored)) continue;
    const candidates = byName.get(getBasename(stored).toLowerCase());
    if (!candidates) continue;
    const want = folderTail(stored);
    const score = (path: string) => {
      const have = folderTail(path);
      let n = 0;
      while (n < want.length && n < have.length && want[n] === have[n]) n++;
      return n;
    };
    let best: string | null = null;
    let bestKey: [number, number] = [-1, -1];
    for (const c of candidates) {
      const key: [number, number] = [taken.has(c) ? 0 : 1, score(c)];
      if (key[0] > bestKey[0] || (key[0] === bestKey[0] && key[1] > bestKey[1])) {
        best = c;
        bestKey = key;
      }
    }
    if (best) {
      out.set(stored, best);
      taken.add(best);
    }
  }
  return out;
}

/**
 * Desktop "Locate All Missing": choose a folder in the app's Locate window,
 * then search it and its subfolders for each missing video's file name (a
 * native walk, bounded in depth, entries and time). The same thing the
 * browser build does with a picked folder handle. Returns how many were found.
 */
async function locateAllInFolderDesktop(videos: Video[], missing: Video[]): Promise<number> {
  const projectPath = useAppStore.getState().projectPath;
  const projectFolder = projectPath ? dirnameOf(projectPath) : null;
  const names = missing.map((v) => getBasename(v.filename)).filter(Boolean);
  const answer = await askLocate({
    kind: "folder",
    names,
    startFolder: lastLocatedFolder ?? projectFolder,
    // Their stored paths: what a folder finds is matched against these.
    otherMissing: missing.map((v) => (Array.isArray(v.filename) ? v.filename[0] ?? "" : v.filename)),
    searchRoots: [],
    projectFolder,
    extensions: [],
  });
  if (answer === null) return 0;
  if (answer === USE_SYSTEM_DIALOG) return resolveAllVideoFiles(videos);
  const folder = answer.path;

  // The search can take a while on a big or network folder: say so.
  const searchingId = "locate-all-searching";
  toast.loading(`Searching ${getBasename(folder) || folder} for ${names.length} video${names.length === 1 ? "" : "s"}…`, {
    id: searchingId,
  });
  let found: Awaited<ReturnType<typeof findFilesNamed>>;
  try {
    found = await findFilesNamed([toBrowserPath(folder)], names, {
      maxDepth: 10,
      maxEntries: 300_000,
      timeoutMs: 15_000,
    });
  } finally {
    toast.dismiss(searchingId);
  }
  const storedOf = (v: Video) => (Array.isArray(v.filename) ? v.filename[0] ?? "" : v.filename);
  const picks = pickFolderMatches(
    missing.map(storedOf),
    found.matches.filter((m) => m.exact).map((m) => ({ path: toNativePath(m.path), wanted: m.wanted })),
  );

  let count = 0;
  for (const video of missing) {
    const stored = storedOf(video);
    const path = picks.get(stored);
    if (!path) continue;
    if (!(await assignVideoBackendFromPath(video, path, { silent: true }))) continue;
    if (stored !== path) {
      (video.backendMetadata as Record<string, unknown>).sourceFilename = stored;
      // How the path changed, for the next project from the same place.
      const swap = computePrefixSwap(stored, path);
      if (swap && swap.oldPrefix !== "") useAppStore.getState().addVideoPrefixSwap(swap);
    }
    setVideoPath(video, path);
    lastLocatedFolder = dirnameOf(path);
    count++;
  }
  if (count > 0) {
    markVideoRelinked();
    toast.success(`Located ${count} video${count > 1 ? "s" : ""} in the folder`);
  }
  const remaining = missing.length - count;
  if (remaining > 0) {
    toast.warning(`${remaining} video${remaining > 1 ? "s" : ""} not found in that folder`, {
      description: found.truncated
        ? "It is a large folder, and the search stopped before it had looked everywhere. Pick a folder closer to the videos."
        : "Pick a folder that contains the missing video file(s).",
    });
  }
  return count;
}

/**
 * Locate all missing (regular, single-file) videos from ONE user-picked folder:
 * recursively match each missing video by basename under the folder and open its
 * backend. The browser-convenience analogue of the desktop's auto-resolve — pick
 * the folder once instead of each file. Chromium only (needs
 * `showDirectoryPicker`); elsewhere / on Tauri it falls back to the multi-file
 * picker ({@link resolveAllVideoFiles}). Session-only: opens the decoder from the
 * picked File but does NOT rewrite `video.filename` (a browser File exposes no
 * absolute path to persist). An EXPLICIT action only — never auto-run on load
 * (embedded pkg.slp / ImageVideo projects have nothing to locate). Returns the
 * number of videos resolved.
 */
export async function resolveAllVideosFromFolder(
  videos: Video[]
): Promise<number> {
  const missing = videos.filter(
    (v) => isVideoMissing(v) && !isImageSequenceVideo(v)
  );
  if (missing.length === 0) {
    toast.info("No missing videos to locate.");
    return 0;
  }

  const platform = await getPlatform();
  if (platform.isTauri) return locateAllInFolderDesktop(videos, missing);
  if (typeof window === "undefined" || !("showDirectoryPicker" in window)) {
    // No folder picker available — select the files directly instead.
    return resolveAllVideoFiles(videos);
  }

  let dirHandle: FsDirLike;
  try {
    dirHandle = await (
      window as unknown as {
        showDirectoryPicker: (o?: unknown) => Promise<FsDirLike>;
      }
    ).showDirectoryPicker({ id: "sleap-locate-videos", mode: "read" });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return 0;
    throw err;
  }

  // Each missing video's lowercased basename → the video(s) wanting that name.
  const wanted = new Map<string, Video[]>();
  for (const v of missing) {
    const key = getBasename(v.filename).toLowerCase();
    const list = wanted.get(key);
    if (list) list.push(v);
    else wanted.set(key, [v]);
  }

  const found = await collectHandlesByBasename(dirHandle, new Set(wanted.keys()));

  let count = 0;
  for (const [key, vids] of wanted) {
    const handle = found.get(key) as FileSystemFileHandle | undefined;
    if (!handle) continue;
    let file: File;
    try {
      file = await handle.getFile();
    } catch {
      continue;
    }
    for (const v of vids) {
      if (await assignVideoBackend(v, file, { silent: true })) count++;
    }
  }

  if (count > 0) {
    toast.success(
      `Located ${count} video${count > 1 ? "s" : ""} from the folder`
    );
  }
  const remaining = missing.length - count;
  if (remaining > 0) {
    toast.warning(
      `${remaining} video${remaining > 1 ? "s" : ""} not found in that folder`,
      { description: "Pick a folder that contains the missing video file(s)." }
    );
  }
  return count;
}

/**
 * Build the sleap-io.js backend for a user-picked file, dispatching by
 * extension: MP4 → Mp4Box, WebM/MKV/MOV/Ogg/MPEG-TS → MediaBunny, AVI/WMV → the
 * web-demuxer AviVideoBackend, `.seq` → Seq. Unknown / extension-less names fall
 * back to Mp4Box (historical behavior for SLP-referenced external videos with
 * non-standard names).
 *
 * When `grayscale` is given (not `undefined`), the backend is wrapped in a
 * {@link GrayscaleVideoBackend} — `true`/`false` force-collapse/force-preserve
 * channels immediately (no autodetect decode needed), matching the import
 * dialog's checkbox, which always yields a definite boolean, never "autodetect".
 */
export async function createBackendForFile(
  file: File,
  grayscale?: boolean | null,
  hdf5?: Hdf5VideoHints,
  tiff?: TiffVideoHints,
  // Cache and look-ahead sizes: from Preferences (lib/videoBuffers.ts), unless
  // the caller needs the built-in ones (a frame check's private reader).
  buffers: VideoBufferOptions = currentVideoBufferOptions()
): Promise<VideoBackend> {
  // An HDF5 container (`.pkg.slp` / `.h5`) used AS a video: its frames live in
  // an embedded-image dataset, not in a media container, so it never reaches the
  // extension table below (which is the video-import allowlist). See
  // `hdf5VideoSource.ts`.
  if (isHdf5VideoPath(file.name)) {
    return createHdf5BackendForFile(file, hdf5, grayscale);
  }
  const backend = await (async () => {
    switch (backendKindForFilename(file.name)) {
      case "mediabunny":
        return MediaBunnyVideoBackend.fromBlob(file, file.name, buffers.frameCache);
      case "avi":
        return AviVideoBackend.fromBlob(file, file.name, buffers.frameCache);
      case "seq":
        return SeqVideoBackend.create(file);
      case "tiff":
        // TIFF stack: pages decoded lazily by slicing the File (never read
        // whole), in the layout a saved project recorded (relink).
        return TiffVideoBackend.create(file, { ...buffers.tiff, ...tiff, filename: file.name });
      case "image":
        // One image file → a 1-frame video, read from its own bytes.
        return ImageVideoBackend.create({ filename: [file.name], files: [file], ...buffers.image });
      case "mp4box":
      default:
        return new Mp4BoxVideoBackend(file, buffers.mp4);
    }
  })();
  return grayscale === undefined
    ? backend
    : GrayscaleVideoBackend.wrap({ inner: backend, grayscale });
}

/**
 * An image-sequence backend over native image PATHS (desktop): frames are read
 * through the native `read_image_file` command with a reader owned by THIS
 * backend, so two open sequences never share (or clobber) a global reader.
 * Outside Tauri it falls back to the globally injected reader.
 */
export async function createImagePathBackend(
  paths: string[],
  shape?: [number, number, number, number],
  // The shared memory budget (lib/videoBuffers.ts), unless the caller's reader is private.
  buffers: VideoBufferOptions = currentVideoBufferOptions()
): Promise<VideoBackend> {
  const reader = await nativeImageBytesReader();
  return ImageVideoBackend.create({
    filename: paths,
    ...(reader ? { reader } : {}),
    ...(shape ? { shape } : {}),
    ...buffers.image,
  });
}

/**
 * A lazy on-disk byte source for a native video path (desktop/Tauri): reads
 * byte ranges via the native `read_range` command instead of materializing the
 * whole file. The video counterpart of the HDF5 range source the `.slp`
 * streaming reader uses.
 */
export function makeVideoRangeSource(path: string): Promise<RangeSource> {
  return fileSize(path).then((size) => ({
    size,
    readRange: (offset: number, length: number) =>
      readRange(path, offset, length),
  }));
}

/**
 * Injected seams for {@link resolveScrubProxyOpenPath}. Default to the real
 * desktop implementations; unit tests pass fakes (no Tauri/ffmpeg needed).
 */
export interface ScrubProxyDeps {
  /** Whether the user has the scrub-proxy feature enabled. */
  isEnabled: () => boolean;
  /** The transcode deps (used for `stat`, and by the proxy build for ffmpeg). */
  transcodeDeps: () => TranscodeDeps;
  /** The worthiness gate (network + big + decodable). */
  shouldBuild: typeof shouldBuildScrubProxy;
  /** Build/reuse the frame-exact proxy, or fall back to the source. */
  ensureProxy: typeof ensureScrubProxyPath;
}

const defaultScrubProxyDeps: ScrubProxyDeps = {
  isEnabled: () => useAppStore.getState().scrubProxyEnabled,
  transcodeDeps: createTauriTranscodeDeps,
  shouldBuild: shouldBuildScrubProxy,
  ensureProxy: ensureScrubProxyPath,
};

/** The slice of the transcode-store job UI the proxy step drives (start + progress). */
interface ProxyJobUi {
  startJob: (name: string, cancel: () => void) => void;
  setProgress: (percent: number | null, frame: number | null) => void;
}

/**
 * Decide whether to build a local scrub PROXY for an already-decodable external
 * video (desktop only) and, if so, build/reuse it — returning the path to OPEN
 * the backend on and whether that path is the proxy.
 *
 * A proxy is a best-effort optimization for scrubbing a big file on a slow
 * network mount: it NEVER blocks the open. Whenever the feature is off, the file
 * isn't worth proxying, the frame-exact gate fails, or the build errors/cancels,
 * this resolves to the ORIGINAL `path` (`isProxy: false`) so the caller opens the
 * source unchanged. The returned path is used ONLY to construct the video backend
 * — the `.slp`/Video keeps recording the original `path` (this function never
 * touches the Video).
 *
 * It reuses the SAME {@link useTranscodeStore} job UI as the legacy transcode:
 * `onStart` starts the job, `onProgress` updates it. It deliberately does NOT
 * clear the job — the caller's `finally` owns `endJob()`, so the dialog stays up
 * through backend construction and is cleared exactly once (build OR fallback).
 * Progress is indeterminate (no known duration for a decodable source), so only
 * the frame counter advances.
 */
export async function resolveScrubProxyOpenPath(
  path: string,
  name: string,
  store: ProxyJobUi,
  controller: AbortController,
  deps: ScrubProxyDeps = defaultScrubProxyDeps,
  cacheOnly = false
): Promise<ScrubProxyResult> {
  // The original source is the safe default the caller opens on any fallback.
  const original: ScrubProxyResult = { path, isProxy: false };

  const enabled = deps.isEnabled();
  if (!enabled) return original; // off → no stat, no build, open the source

  let sizeBytes: number;
  try {
    ({ size: sizeBytes } = await deps.transcodeDeps().stat(path));
  } catch {
    return original; // can't stat the source → skip the proxy, open the source
  }

  if (
    !deps.shouldBuild({
      enabled,
      isTauri: true, // this helper is only reached from the Tauri open path
      path,
      sizeBytes,
      isExternalDecodableVideo: true, // caller reached this for a decodable file
    })
  ) {
    return original; // not worth it (local / small / non-network) → open the source
  }

  try {
    return await deps.ensureProxy(path, deps.transcodeDeps(), {
      signal: controller.signal, // share the caller's cancel button
      cacheOnly, // Thread C: cache-hit → proxy now; miss → defer build to background
      // A cache-only probe never builds, so it shows no job UI (no dialog).
      onStart: cacheOnly
        ? undefined
        : () => store.startJob(name, () => controller.abort()),
      // No known source duration → indeterminate bar; surface the frame counter.
      onProgress: cacheOnly
        ? undefined
        : (p) => store.setProgress(null, p.frame ?? null),
    });
  } catch (err) {
    // A proxy is an optimization: a failed/canceled build must never fail the
    // video open. Fall back to the ORIGINAL source.
    console.warn(`[video] scrub-proxy build failed for "${name}":`, err);
    return original;
  }
}

/** Injected seams for {@link openViaProxyOrNull}; default to the real desktop impls. */
export interface ProxyOpenDeps {
  /** True only on desktop (a proxy needs the bundled ffmpeg sidecar). */
  isTauri: () => Promise<boolean>;
  /** The transcode-store job UI to start/forward and clear. */
  getStore: () => ProxyJobUi & { endJob: () => void };
  /** The proxy decision/build (see {@link resolveScrubProxyOpenPath}). */
  resolveProxy: typeof resolveScrubProxyOpenPath;
  /** Open an Mp4Box backend on the (local, frame-exact `.mp4`) proxy path. */
  openProxyBackend: (proxyPath: string, name: string) => Promise<VideoBackend>;
}

const defaultProxyOpenDeps: ProxyOpenDeps = {
  isTauri: async () => (await getPlatform()).isTauri,
  getStore: () => useTranscodeStore.getState(),
  resolveProxy: resolveScrubProxyOpenPath,
  openProxyBackend: async (proxyPath, name) =>
    new Mp4BoxVideoBackend(await makeVideoRangeSource(proxyPath), {
      ...currentVideoBufferOptions().mp4,
      filename: name,
    }),
};

/**
 * DRY entry point for the scrub-proxy step, called at the TOP of each decodable
 * external-video open branch (mediabunny, mp4box, and the decodable-AVI
 * fallthrough). On desktop it builds/reuses a local short-GOP scrub proxy for a
 * big file on a network mount and, if one was produced, returns an Mp4Box backend
 * opened on that frame-exact `.mp4`. Returns `null` to mean "no proxy — open the
 * source normally", which is the outcome whenever the feature is off, the file
 * isn't worth proxying, the frame-exact gate fails, the build errors/cancels, or
 * we're not on desktop.
 *
 * It owns the SAME {@link useTranscodeStore} job UI the legacy transcode uses:
 * {@link resolveScrubProxyOpenPath} starts + forwards progress, and this
 * function's `finally` clears it exactly once (build OR fallback) — so mp4/mov
 * opens, which previously showed no job, now show the shared conversion dialog
 * while a proxy builds.
 *
 * INVARIANT: the `.slp`/Video ALWAYS records the ORIGINAL `path`. The proxy path
 * is confined to the returned backend's byte source (and the backend keeps the
 * original `name`); it is never written back to the Video.
 */
export async function openViaProxyOrNull(
  path: string,
  name: string,
  deps: ProxyOpenDeps = defaultProxyOpenDeps,
  cacheOnly = false
): Promise<VideoBackend | null> {
  if (!(await deps.isTauri())) return null; // proxy needs the ffmpeg sidecar
  const store = deps.getStore();
  const controller = new AbortController();
  try {
    const proxy = await deps.resolveProxy(
      path,
      name,
      store,
      controller,
      undefined,
      cacheOnly
    );
    return proxy.isProxy ? await deps.openProxyBackend(proxy.path, name) : null;
  } catch (err) {
    // Best-effort: a proxy must NEVER fail the open — open the source normally.
    console.warn(`[video] scrub-proxy open failed for "${name}":`, err);
    return null;
  } finally {
    store.endJob(); // clear the shared job UI on build OR fallback
  }
}

/**
 * At most one background proxy build at a time. Opening a DIFFERENT video aborts
 * the previous build (the user isn't waiting on it); a repeat schedule for the
 * SAME video (e.g. the backend gets assigned twice on open) is a no-op — it must
 * NOT self-abort the in-flight build, which restarted it and looked like a stray
 * "new" progress toast.
 */
let currentBackgroundProxyBuild: AbortController | null = null;
let currentBackgroundProxyPath: string | null = null;

/**
 * Kick off a NON-BLOCKING scrub-proxy build for a freshly-opened decodable video
 * and hot-swap the backend to the proxy when it's ready (scrub-proxy v2 Thread
 * C). Fire-and-forget: the video already opened on its ORIGINAL backend, so this
 * never delays the open. No-op when not on desktop, the kind can't be proxied,
 * the feature is off, the file isn't worth proxying, or the proxy is already
 * cached (in which case {@link openViaProxyOrNull} already opened it directly).
 * Frame-exact → the swap re-reads the current frame with no visible jump.
 */
export async function scheduleBackgroundProxyBuild(
  video: Video,
  path: string
): Promise<void> {
  const name = getBasename(path);
  const kind = backendKindForFilename(name);
  if (kind !== "mp4box" && kind !== "mediabunny" && kind !== "avi") return;
  if (!useAppStore.getState().scrubProxyEnabled) return;
  if (currentBackgroundProxyPath === path) return; // same video already in flight

  const platform = await getPlatform();
  if (!platform.isTauri) return; // proxy needs the bundled ffmpeg sidecar
  if (currentBackgroundProxyPath === path) return; // re-check after the await

  const td = createTauriTranscodeDeps();
  let sizeBytes: number;
  try {
    ({ size: sizeBytes } = await td.stat(path));
  } catch {
    return; // can't stat the source → skip
  }
  if (
    !shouldBuildScrubProxy({
      enabled: true,
      isTauri: true,
      path,
      sizeBytes,
      isExternalDecodableVideo: true,
    })
  ) {
    return; // local / small / non-network → not worth a proxy
  }
  // Already cached? The open path opened the proxy directly — nothing to swap.
  const cached = await ensureScrubProxyPath(path, td, {
    cacheOnly: true,
  }).catch(() => null);
  if (!cached || cached.isProxy) return;

  // Final dedupe re-check + claim with NO await between, so a concurrent
  // schedule for the SAME video (e.g. the backend assigned twice on open) can't
  // also start a build and self-abort this one.
  if (currentBackgroundProxyPath === path) return;
  // A DIFFERENT video → cancel its in-flight build, then claim this one.
  currentBackgroundProxyBuild?.abort();
  const controller = new AbortController();
  currentBackgroundProxyBuild = controller;
  currentBackgroundProxyPath = path;

  const toastId = `scrub-proxy-${path}`;
  let cancelled = false;
  // The video stays open until the build has swapped its proxy in, or given up.
  const release = holdVideoBackend(video);
  void runBackgroundProxySwap(video, name, controller, {
    ensureProxy: ({ signal }) =>
      ensureScrubProxyPath(path, td, {
        signal,
        // Non-blocking indicator (Kdenlive-style), NOT the modal transcode dialog.
        onStart: () =>
          toast.loading("Building scrub proxy…", {
            id: toastId,
            description: name,
            cancel: {
              label: "Cancel",
              onClick: () => {
                cancelled = true;
                controller.abort();
              },
            },
          }),
        onProgress: (p) => {
          // After Cancel, don't re-create the dismissed toast from buffered
          // progress lines (which made a stray "new" ticking toast reappear).
          if (cancelled) return;
          toast.loading(
            p.frame != null
              ? `Building scrub proxy… (${p.frame} frames)`
              : "Building scrub proxy…",
            { id: toastId, description: name }
          );
        },
      }),
    openProxyBackend: async (proxyPath, n) =>
      new Mp4BoxVideoBackend(await makeVideoRangeSource(proxyPath), {
        ...currentVideoBufferOptions().mp4,
        filename: n,
      }),
    isStillActive: () => useAppStore.getState().video === video,
    triggerReread: () => useAppStore.getState().bumpBackendSwapNonce(),
    onBuildEnd: () => {
      toast.dismiss(toastId);
      if (currentBackgroundProxyBuild === controller) {
        currentBackgroundProxyBuild = null;
        currentBackgroundProxyPath = null;
      }
    },
    onSwapped: () =>
      toast.success("Faster scrubbing ready", { description: name }),
  }).then((outcome) => {
    if (outcome === "aborted" && cancelled) {
      // One-shot confirmation (a fresh toast, not the dismissed build id).
      toast("Scrub proxy build cancelled", { description: name });
      console.info(`[scrub-proxy] build cancelled for "${name}"`);
    }
  }).finally(release);
}

/**
 * Upgrade a freshly-opened MP4's on-main backend to io's off-main
 * {@link WorkerMp4BoxBackend} (decode in a Web Worker) so seeks never freeze the
 * GUI (off-main-thread decode, scrub-proxy v2 follow-up). Fire-and-forget: the
 * video already opened on its on-main backend, so this never delays the open, and
 * any failure / unsupported environment simply keeps that backend (a pure
 * optimization). Guards against clobbering a Thread-C proxy that swaps in — the
 * upgrade only applies if the video still has the exact backend it started from.
 * Desktop-only for now (the byte source is the Tauri IPC `read_range`); browser
 * wiring is a follow-up (the worker is the ONLY main-thread unblock there — no
 * proxies in the browser).
 */
export async function scheduleWorkerDecodeUpgrade(
  video: Video,
  path: string,
  isStillActive: () => boolean = () => useAppStore.getState().video === video
): Promise<WorkerUpgradeOutcome> {
  if (!isWorkerDecodeAvailable()) return "skipped";
  const name = getBasename(path);
  if (backendKindForFilename(name) !== "mp4box") return "skipped";
  const platform = await getPlatform();
  if (!platform.isTauri) return "skipped"; // desktop wiring; browser is a follow-up
  const original = video.backend;
  if (!original) return "skipped";
  const release = holdVideoBackend(video);
  return runWorkerDecodeUpgrade(original, path, name, {
    isAvailable: isWorkerDecodeAvailable,
    buildDescriptor: buildTauriByteSourceDescriptor,
    createWorkerBackend: (params) =>
      WorkerMp4BoxBackend.create({ ...params, ...currentVideoBufferOptions().mp4 }),
    isStillActive,
    currentBackend: () => video.backend,
    swap: (backend) => {
      video.backend = backend;
    },
    triggerReread: () => {
      if (useAppStore.getState().video === video) {
        useAppStore.getState().bumpBackendSwapNonce();
      }
    },
    onUpgraded: () =>
      console.info(`[offmain] worker decode active for "${name}"`),
  }).finally(release);
}

/**
 * Get `videos` ready for a long run of frame reads (Export Labels Package's
 * embedding): open any still-lazy backend, then upgrade each desktop MP4 to the
 * off-main worker decoder. The open-time upgrade only covers the video on
 * screen, and an export reads every video, so without this the reads of the
 * others decode on the UI thread and freeze the window for the whole export.
 * Awaited, unlike the open-time upgrade, so the export starts on the worker.
 * Each upgrade is best-effort: a video that can't upgrade keeps its backend.
 *
 * Every video is kept open until the returned function is called. Call it when
 * the reads are done (in a `finally`), or they all stay open for good.
 */
export async function prepareVideosForFrameReads(
  videos: readonly Video[]
): Promise<() => void> {
  const stillOpen = (video: Video) => () =>
    useAppStore.getState().labels?.videos.includes(video) ?? false;
  const holds = videos.map((video) => holdVideoBackend(video));
  const release = () => holds.forEach((releaseOne) => releaseOne());
  try {
    for (const video of videos) {
      if (!(await ensureVideoBackend(video, { retryNow: true }))) continue;
      const path = Array.isArray(video.filename) ? null : video.filename;
      if (path) await scheduleWorkerDecodeUpgrade(video, path, stillOpen(video));
    }
  } catch (err) {
    release();
    throw err;
  }
  return release;
}

/** Open readers, for debugging (`window.sleap.videoBackends()`). */
export interface VideoBackendStats {
  /** Videos with an open reader. */
  open: number;
  /** Of those, how many decode in a worker of their own. */
  workers: number;
  /** Of those, how many are held by a read, an export, ... right now. */
  held: number;
}

export function videoBackendStats(): VideoBackendStats {
  const videos = openVideos();
  const reader = ({ backend }: Video) =>
    backend instanceof GrayscaleVideoBackend ? backend.inner : backend;
  return {
    open: videos.length,
    workers: videos.filter((v) => reader(v) instanceof WorkerMp4BoxBackend).length,
    held: videos.filter(isVideoHeld).length,
  };
}

/**
 * Browser counterpart of {@link scheduleWorkerDecodeUpgrade}: upgrade a
 * freshly-opened MP4's on-main backend to the off-main {@link WorkerMp4BoxBackend}.
 * In a browser there are NO proxies, so the worker is the ONLY way to keep the UI
 * responsive during decode. The worker's byte source is the `Blob` (sliced
 * directly) or a ranged-URL fetch — no Tauri invoke key needed. No-ops on desktop
 * (handled by the path-based scheduler) and on non-mp4/unsupported environments.
 * Fire-and-forget; any failure keeps the on-main backend.
 */
export async function scheduleWorkerDecodeUpgradeBrowser(
  video: Video,
  source: Blob | string,
  name: string,
  headers?: Record<string, string>
): Promise<void> {
  if (!isWorkerDecodeAvailable()) return;
  if (backendKindForFilename(name) !== "mp4box") return;
  const platform = await getPlatform();
  if (platform.isTauri) return; // desktop uses the path-based upgrade
  const release = holdVideoBackend(video);
  try {
    await upgradeBrowserVideo(video, source, name, headers);
  } finally {
    release();
  }
}

/** The work of {@link scheduleWorkerDecodeUpgradeBrowser}, with the video held open. */
async function upgradeBrowserVideo(
  video: Video,
  source: Blob | string,
  name: string,
  headers?: Record<string, string>
): Promise<void> {
  const original = video.backend;
  if (!original) return;

  let byteSource: ByteSourceDescriptor | null = null;
  if (typeof Blob !== "undefined" && source instanceof Blob) {
    byteSource = buildBlobByteSourceDescriptor(source);
  } else if (typeof source === "string") {
    // Remote URL: the size comes from the backend's range-probe/parse so the
    // worker's ranged reads never run past EOF (and the size-guard matches).
    try {
      const parse = await (
        original as { getParseResult?: () => Promise<{ fileSize: number }> }
      ).getParseResult?.();
      if (!parse) return;
      byteSource = buildUrlByteSourceDescriptor(
        source,
        headers ?? {},
        parse.fileSize
      );
    } catch {
      return;
    }
  }
  if (!byteSource) return;
  const descriptor = byteSource;

  await runWorkerDecodeUpgrade(original, name, name, {
    isAvailable: isWorkerDecodeAvailable,
    buildDescriptor: async () => descriptor,
    createWorkerBackend: (params) =>
      WorkerMp4BoxBackend.create({ ...params, ...currentVideoBufferOptions().mp4 }),
    isStillActive: () => useAppStore.getState().video === video,
    currentBackend: () => video.backend,
    swap: (backend) => {
      video.backend = backend;
    },
    triggerReread: () => useAppStore.getState().bumpBackendSwapNonce(),
    onUpgraded: () =>
      console.info(`[offmain] worker decode active (browser) for "${name}"`),
  });
}

/**
 * Open a native video path with the reader the viewer uses, but none of the
 * open path's side work: no scrub proxy, no background swaps, no transcode
 * prompt. For a frame check, which needs a private reader. A legacy-codec video
 * the app shows from its converted copy is read from that copy (it never starts
 * a conversion); otherwise it gets the reader's unsupported-codec error.
 */
export async function createPlainBackendForPath(path: string): Promise<VideoBackend> {
  const name = getBasename(path);
  switch (backendKindForFilename(name)) {
    case "mediabunny":
      return MediaBunnyVideoBackend.fromRangeSource(await makeVideoRangeSource(path), name);
    case "avi": {
      const decodable = await ensureDecodablePath(path, createTauriTranscodeDeps(), {
        confirmTranscode: async () => false,
      });
      if (decodable.transcoded) {
        return new Mp4BoxVideoBackend(await makeVideoRangeSource(decodable.path), {
          filename: name,
        });
      }
      return AviVideoBackend.fromRangeSource(await makeVideoRangeSource(path), name);
    }
    case "seq": {
      const platform = await getPlatform();
      return SeqVideoBackend.create(new File([await platform.readFile(path)], name));
    }
    case "tiff":
      return TiffVideoBackend.create(await makeVideoRangeSource(path), { filename: path });
    case "image":
      return createImagePathBackend([path], undefined, DEFAULT_VIDEO_BUFFERS);
    default:
      return new Mp4BoxVideoBackend(await makeVideoRangeSource(path), { filename: name });
  }
}

/**
 * Build a backend that reads a native video path lazily by byte range, so a
 * multi-GB external video is never read whole into memory (the desktop
 * freeze/crash). MP4 → Mp4Box, the MediaBunny formats → MediaBunny, both via a
 * {@link RangeSource}. `.seq` has no range backend and its files are small, so
 * it falls back to a full read. AVI/WMV also read whole for now — web-demuxer
 * 4.x can't stream from a lazy source, so {@link AviVideoBackend.fromRangeSource}
 * materializes the bytes (true AVI byte-range streaming is a follow-up).
 *
 * DECODABLE external videos (mediabunny, mp4box, and decodable AVI/WMV) first go
 * through {@link openViaProxyOrNull}: on desktop a big network-mounted file gets a
 * local scrub proxy for fast seeking. The proxy path is used ONLY to open the
 * backend — the Video keeps recording the ORIGINAL `path`.
 */
async function createBackendForPath(
  path: string,
  grayscale?: boolean | null,
  hdf5?: Hdf5VideoHints,
  tiff?: TiffVideoHints
): Promise<VideoBackend> {
  const name = getBasename(path);
  // An HDF5 container (`.pkg.slp` / `.h5`) used AS a video. Handled before the
  // extension table because it isn't in it: `backendKindForFilename` returns
  // null for `.slp`, which would fall through to the historical Mp4Box default
  // at the bottom of this function and hand HDF5 bytes to an MP4 demuxer. The
  // proxy / transcode machinery below is all media-container work that does not
  // apply. See `hdf5VideoSource.ts`.
  if (isHdf5VideoPath(name)) {
    return createHdf5BackendForPath(path, hdf5, grayscale);
  }
  const kind = backendKindForFilename(name);
  // Cache and look-ahead sizes from Preferences (lib/videoBuffers.ts).
  const buffers = currentVideoBufferOptions();
  const backend = await (async () => {
    if (kind === "mediabunny") {
      // Decodable external video (MOV/MKV/WebM/Ogg/TS): on desktop, proxy a big
      // network-mounted file for fast scrubbing, else open the source normally.
      const proxied = await openViaProxyOrNull(path, name, undefined, true);
      if (proxied) return proxied;
      return MediaBunnyVideoBackend.fromRangeSource(
        await makeVideoRangeSource(path),
        name,
        buffers.frameCache
      );
    }
    if (kind === "avi") {
      // Desktop legacy-codec fallback: probe the codec natively (ffprobe sidecar);
      // if WebCodecs can't decode it (Xvid/DivX, WMV3/VC-1, MPEG-1/2, 10-bit HEVC)
      // transcode it to a cached, frame-exact H.264 MP4 once and open THAT via the
      // hardware Mp4Box path — fast seeking, no software-decode lag, and the source
      // bytes never enter the WebView (native disk→disk). Decodable AVI/WMV
      // (H.264/MJPEG) probe cheaply and fall through to AviVideoBackend unchanged.
      // Requires the bundled ffmpeg/ffprobe sidecars (see src-tauri/binaries/); on
      // ANY failure (no sidecar, undecodable-and-unencodable) we fall back to
      // AviVideoBackend, which surfaces the graceful "transcode to H.264" message —
      // the same behavior as the browser. The `.slp` keeps the ORIGINAL path.
      const platform = await getPlatform();
      if (platform.isTauri) {
        const store = useTranscodeStore.getState();
        const controller = new AbortController();
        let durationMs: number | undefined;
        let converting = false;
        try {
          const result = await ensureDecodablePath(
            path,
            createTauriTranscodeDeps(),
            {
              signal: controller.signal,
              // Opt-in: ask before converting a legacy codec (only on a cache
              // miss — an already-converted video reopens silently). Declining
              // falls through to AviVideoBackend's unsupported-codec message.
              confirmTranscode: (info) =>
                useTranscodePromptStore
                  .getState()
                  .confirm(path, name, info.codec),
              onTranscodeStart: (info) => {
                converting = true;
                durationMs = info.durationMs;
                store.startJob(name, () => controller.abort());
              },
              onProgress: (p) => {
                const percent =
                  durationMs && durationMs > 0 && p.outTimeMs !== undefined
                    ? Math.min(100, (p.outTimeMs / durationMs) * 100)
                    : null;
                store.setProgress(percent, p.frame ?? null);
              },
            }
          );
          if (result.transcoded) {
            // Not when the converted copy was already there (the video reopened).
            if (converting) toast.success(`Converted ${name}`);
            return new Mp4BoxVideoBackend(
              await makeVideoRangeSource(result.path),
              { ...buffers.mp4, filename: name }
            );
          }
          // Decodable original (H.264/MJPEG in an AVI/WMV container): only a
          // legacy transcode above produced a local copy; this file did not, so
          // try a local scrub proxy for fast network scrubbing (own job
          // lifecycle). On any fallback, open the decodable original via
          // AviVideoBackend below. The `.slp` keeps the ORIGINAL path.
          const proxied = await openViaProxyOrNull(path, name, undefined, true);
          if (proxied) return proxied;
        } catch (err) {
          if (controller.signal.aborted) {
            // User canceled: don't silently fall back (that re-attempts the whole
            // undecodable open) — surface a clean cancellation so the video is
            // simply not added.
            throw new Error(`Conversion canceled for ${name}`);
          }
          console.warn(
            `[video] transcode fallback failed for "${name}":`,
            err
          );
          // fall through to AviVideoBackend (graceful unsupported-codec message)
        } finally {
          store.endJob();
        }
      }
      return AviVideoBackend.fromRangeSource(
        await makeVideoRangeSource(path),
        name,
        buffers.frameCache
      );
    }
    if (kind === "seq") {
      const platform = await getPlatform();
      return SeqVideoBackend.create(
        new File([await platform.readFile(path)], name)
      );
    }
    if (kind === "tiff") {
      // TIFF stack: lazy byte-range reads through the native `read_range`
      // command, so a multi-GB stack is never materialized. No scrub proxy,
      // transcode or worker upgrade: those are media-container work. A saved
      // project's layout is used rather than re-detected (tiffHintsForVideo).
      return TiffVideoBackend.create(await makeVideoRangeSource(path), {
        ...buffers.tiff,
        ...tiff,
        filename: path,
      });
    }
    if (kind === "image") {
      // A single image file: a 1-frame image-sequence video.
      return createImagePathBackend([path]);
    }
    // mp4box + unknown/extension-less names (historical mp4box default).
    if (kind === "mp4box") {
      // Decodable `.mp4`: on desktop, proxy a big network-mounted file for fast
      // scrubbing (this is the primary target case), else open normally. Unknown
      // / extension-less names skip the proxy — we can't assume they're decodable.
      const proxied = await openViaProxyOrNull(path, name, undefined, true);
      if (proxied) return proxied;
    }
    return new Mp4BoxVideoBackend(await makeVideoRangeSource(path), {
      ...buffers.mp4,
      filename: name,
    });
  })();
  return grayscale === undefined
    ? backend
    : GrayscaleVideoBackend.wrap({ inner: backend, grayscale });
}

/**
 * Copy the dataset the freshly-built HDF5 backend settled on back onto
 * `backendMetadata.dataset`, so a save records WHICH video in the package this
 * is. Needed when the dataset was auto-detected (Replace Video with a picked
 * `.pkg.slp`, or an older `.slp` that stored no dataset) — without it the next
 * load would have to guess again and could pick a different video from a
 * multi-video package.
 */
function persistHdf5Dataset(video: Video): void {
  const dataset = (video.backend as { dataset?: string | null } | null)?.dataset;
  if (typeof dataset === "string" && dataset !== "") {
    (video.backendMetadata as Record<string, unknown>).dataset = dataset;
  }
  // A raw rank-4 movie also records its pixel layout (PyQt's `input_format`),
  // so Python SLEAP and the next open read the array the same way.
  const backend = video.backend;
  const inner =
    backend instanceof GrayscaleVideoBackend ? backend.inner : backend;
  if (inner instanceof RawHdf5VideoBackend) {
    (video.backendMetadata as Record<string, unknown>).input_format =
      inner.inputFormat;
  }
}

/** Shared options for {@link assignVideoBackend} / {@link assignVideoBackendFromPath}. */
export interface AssignBackendOptions {
  silent?: boolean;
  /** The video was open before: a failure keeps where it opens from, to try again. */
  reopening?: boolean;
  /**
   * Extra HTTP headers (e.g. `{ Authorization: "Bearer …" }`) applied when
   * streaming a remote video URL (e.g. private SLEAP Share companion videos).
   */
  headers?: Record<string, string>;
  /**
   * Force (`true`/`false`) grayscale on the newly-built backend, or leave it
   * unset (`undefined`) to inherit whatever `video.backendMetadata.grayscale`
   * already records (the round-trip case: reopening/relinking a video that
   * was already flagged at add time). Passing an explicit value here always
   * wins over — and re-persists into — `backendMetadata.grayscale`.
   */
  grayscale?: boolean | null;
  /**
   * Chooser used when the target is an HDF5 container (`.pkg.slp`/`.h5`) that
   * holds SEVERAL videos and nothing recorded which one is wanted. Only the
   * INTERACTIVE paths pass one (the user just picked the file, so a prompt is
   * expected); auto-resolution on project load deliberately does not — those
   * videos already carry a stored `dataset`, and a modal mid-load would stall
   * the open. See {@link Hdf5VideoHints.pickDataset}.
   */
  pickHdf5Dataset?: (datasets: string[]) => Promise<string | null>;
}

/**
 * Prompt for which video in a multi-video SLEAP package to read. Beyond
 * {@link MAX_DATASET_CHOICES} the dialog would be a wall of buttons, so the
 * first video is taken and the choice is stated instead of asked.
 */
export async function chooseHdf5Dataset(
  datasets: string[]
): Promise<string | null> {
  const first = datasets[0] ?? null;
  if (datasets.length > MAX_DATASET_CHOICES) {
    toast.info(`Using ${groupLabel(first ?? "")} of this package`, {
      description: `It holds ${datasets.length} videos; the first one was used.`,
    });
    return first;
  }
  return choiceDialog({
    title: "Which video?",
    message:
      `This package holds ${datasets.length} videos. ` +
      `Choose the one to read frames from.`,
    options: datasets.map((d, i) => ({
      key: d,
      label: groupLabel(d),
      primary: i === 0,
    })),
  });
}

/** How many videos in a package we are willing to render as choice buttons. */
const MAX_DATASET_CHOICES = 8;

/** `"video3/video"` -> `"video3"`, for display. */
function groupLabel(dataset: string): string {
  return dataset.replace(/\/video$/, "") || dataset;
}

/**
 * The frame index to validate a freshly-built backend with. Frame 0 for a
 * continuous video — but an HDF5 package normally embeds only the LABELED
 * frames, so its first stored image can be at source frame 47,000 and
 * `getFrame(0)` legitimately returns null. Probing 0 there would reject a
 * perfectly good backend as undecodable, so probe the first frame the backend
 * actually stores (its `frameNumbers`, populated by the deferred metadata read).
 */
async function firstProbeIndex(backend: VideoBackend): Promise<number> {
  const b = backend as {
    ensureLoaded?: () => Promise<void>;
    frameNumbers?: number[];
  };
  if (typeof b.ensureLoaded !== "function") return 0;
  try {
    await b.ensureLoaded();
  } catch {
    return 0;
  }
  return b.frameNumbers?.[0] ?? 0;
}

/**
 * Title of the toast for a video that failed to open. A TIFF the reader can't
 * decode (JPEG-compressed, an exotic bit depth, ...) says so plainly; the
 * library's message, shown as the description, names the feature and how to
 * re-save the file. Everything else keeps the generic title. Pure.
 */
export function probeFailureTitle(err: unknown, name: string): string {
  const errName = err instanceof Error ? err.name : "";
  if (errName === "UnsupportedTiffError") return `Can't open ${name}: unsupported TIFF`;
  if (errName === "TiffFormatError") return `Can't open ${name}: not a readable TIFF`;
  return `Failed to load video: ${name}`;
}

/**
 * What the viewer says about a frame of an open video that can't be read. A
 * TIFF page that is truncated or corrupt gives the reader's own reason (there
 * is no image file to look for); anything else reads as a missing image. Pure.
 */
export function frameReadFailure(err: unknown): { title: string; detail: string } {
  const name = err instanceof Error ? err.name : "";
  if (name === "TiffFormatError" || name === "UnsupportedTiffError") {
    return { title: "This frame can't be read", detail: (err as Error).message };
  }
  if (name === "VideoReopenError") {
    const reason = (err as Error).message.replace(/[.\s]*$/, "");
    return {
      title: "This video couldn't be opened again",
      detail: `${reason && `${reason.charAt(0).toUpperCase()}${reason.slice(1)}. `}Go to another frame to try again.`,
    };
  }
  return {
    title: "Frame image not found",
    detail: "This frame's image file couldn't be read. Other frames are unaffected.",
  };
}

/**
 * What the viewer says about a frame whose read gave no image and no error,
 * even after its re-reads (a decoder that produced nothing for it), when it
 * has no earlier frame of the same video on screen to keep, washed out, in its
 * place: the view is blank, and this explains why.
 */
export const EMPTY_FRAME_READ: { title: string; detail: string } = {
  title: "No image for this frame",
  detail:
    "The video returned no image for this frame, so the view is blank.",
};

/**
 * Attach a freshly-built backend to a Video, probing a frame to validate decode
 * and capture shape/fps (see {@link firstProbeIndex} for which frame). Shared by
 * the File and native-path entry points.
 *
 * The frame-0 probe also guards SeqVideoBackend, which sets `shape` from the
 * header at create(): without a decode check a `.seq` with an undecodable codec
 * (e.g. Bayer) would pass buildStandaloneVideo's `!video.shape` guard as a
 * black, error-free video. A failed probe nulls the backend and records WHY (so
 * the UI shows "unsupported codec" vs "not found") rather than leaving a
 * half-open backend that isVideoMissing would miscount as resolved.
 *
 * When `opts.grayscale` is given, it's persisted into `video.backendMetadata`
 * on success — BEFORE `video.shape` is captured from the (already
 * grayscale-wrapped) backend, so the frozen `video.shape` override reflects the
 * forced channel count from the start (setting grayscale via a later
 * `Video.grayscale` setter call would NOT correct an already-frozen shape).
 *
 * The probe read is `pinned`. `video.backend` is visible before the probe
 * settles, so the viewer can read the same backend meanwhile, and the mp4/AVI
 * backends keep only the newest unpinned read: an unpinned probe would come
 * back null the moment the viewer asked for a frame, and a working video would
 * fail to open as "could not decode the first video frame".
 *
 * The video is held open while it is probed, and counted among the open ones
 * from then on (videoBackendPool.ts): `opts.source` is where it can be opened
 * from again, so a video given none is never closed while idle.
 *
 * Exported for tests.
 */
export async function probeAndAssignBackend(
  video: Video,
  create: () => Promise<VideoBackend>,
  name: string,
  opts?: AssignBackendOptions & { source?: VideoSource | null }
): Promise<boolean> {
  const release = holdVideoBackend(video);
  const previous = video.backend; // set when an open video is relinked
  let backend: VideoBackend | null = null;
  try {
    backend = await create();
    video.backend = backend;
    const probeIdx = await firstProbeIndex(backend);
    const frame = await backend.getFrame(probeIdx, { pinned: true });
    if (!frame) {
      throw new Error(
        probeIdx === 0
          ? "could not decode the first video frame"
          : `could not decode frame ${probeIdx}`
      );
    }
    if (opts?.grayscale !== undefined) {
      (video.backendMetadata as Record<string, unknown>).grayscale =
        opts.grayscale;
    }
    if (backend.shape) video.shape = backend.shape;
    if (backend.fps) video.fps = backend.fps;
    video.backendError = null;
    if (previous !== backend) closeQuietly(previous);
    noteVideoOpened(video, opts?.source ?? null);
    console.log(
      `[video] Backend ready: ${video.shape?.[1]}x${video.shape?.[2]} @ ${video.fps}fps, ${video.shape?.[0]} frames`
    );
    return true;
  } catch (err) {
    console.error(`Failed to load video backend for ${name}:`, err);
    closeQuietly(backend);
    if (previous !== backend) closeQuietly(previous);
    video.backend = null;
    if (!opts?.reopening) forgetVideoSource(video);
    video.backendError = classifyVideoError(err);
    // Backing out of the "which video in this package?" prompt is a choice, not
    // a failure — leave the video as it was and say nothing.
    if (!opts?.silent && !(err instanceof Hdf5DatasetPickCanceled)) {
      toast.error(probeFailureTitle(err, name), {
        description: err instanceof Error ? err.message : String(err),
      });
    }
    return false;
  } finally {
    release();
  }
}

/**
 * `source` for a video whose reader may be closed while idle and opened again,
 * or null for one that stays open:
 * - HDF5 containers: their videos share one open file (hdf5VideoSource.ts), so
 *   closing one frees nothing.
 * - TIFF stacks and images: no decoder or worker to free, and saving a TIFF
 *   writes the page layout its open reader knows.
 */
function reopenableSource(name: string, source: VideoSource): VideoSource | null {
  if (isHdf5VideoPath(name)) return null;
  const kind = backendKindForFilename(name);
  return kind === "tiff" || kind === "image" ? null : source;
}

/**
 * Build the backend for a user-picked File and assign it (probing shape/fps).
 * Dispatches by extension (see {@link createBackendForFile}). Browser Files are
 * disk-backed, so slicing reads lazily — no whole-file copy needed here.
 *
 * `opts.grayscale`, when omitted, defaults to this video's already-persisted
 * `backendMetadata.grayscale` (round-trip: reopening/relinking a video that was
 * flagged grayscale at add time keeps behaving the same way).
 */
export async function assignVideoBackend(
  video: Video,
  file: File,
  opts?: AssignBackendOptions
): Promise<boolean> {
  const grayscale =
    opts?.grayscale !== undefined
      ? opts.grayscale
      : (video.backendMetadata.grayscale as boolean | null | undefined);
  const hdf5 = isHdf5VideoPath(file.name)
    ? { ...hdf5HintsForVideo(video), pickDataset: opts?.pickHdf5Dataset }
    : undefined;
  const tiff = isTiffStackFilename(file.name) ? tiffHintsForVideo(video) : undefined;
  const ok = await probeAndAssignBackend(
    video,
    () => createBackendForFile(file, grayscale, hdf5, tiff),
    file.name,
    { ...opts, grayscale, source: reopenableSource(file.name, { kind: "file", file }) }
  );
  if (ok && hdf5) {
    persistHdf5Dataset(video);
    return ok; // HDF5 containers have no MP4 stream to hand the decode worker
  }
  if (ok) browserVideoFiles.set(video, file);
  // Browser: upgrade to off-main worker decode (the worker slices this Blob
  // directly). No-ops on desktop / non-mp4. Fire-and-forget.
  if (ok) void scheduleWorkerDecodeUpgradeBrowser(video, file, file.name);
  return ok;
}

/**
 * The File each browser video was last opened from. The viewer's backend keeps
 * its source private, and a frame check needs to open a reader of its own.
 */
const browserVideoFiles = new WeakMap<Video, File>();

/** The File a browser video was opened from, if it was opened from one here. */
export function browserVideoFile(video: Video): File | null {
  return browserVideoFiles.get(video) ?? null;
}

/**
 * Desktop counterpart of {@link assignVideoBackend}: build the backend from a
 * native file PATH via a lazy {@link RangeSource}, so opening a large external
 * video reads only the container index + the viewed frames instead of the whole
 * file. Use this on every Tauri path where the alternative is `readFile(path)`.
 *
 * `opts.grayscale` defaults the same way as {@link assignVideoBackend}.
 */
export async function assignVideoBackendFromPath(
  video: Video,
  path: string,
  opts?: AssignBackendOptions
): Promise<boolean> {
  const grayscale =
    opts?.grayscale !== undefined
      ? opts.grayscale
      : (video.backendMetadata.grayscale as boolean | null | undefined);
  const hdf5 = isHdf5VideoPath(path)
    ? { ...hdf5HintsForVideo(video), pickDataset: opts?.pickHdf5Dataset }
    : undefined;
  const tiff = isTiffStackFilename(path) ? tiffHintsForVideo(video) : undefined;
  const ok = await probeAndAssignBackend(
    video,
    () => createBackendForPath(path, grayscale, hdf5, tiff),
    getBasename(path),
    { ...opts, grayscale, source: reopenableSource(getBasename(path), { kind: "path", path }) }
  );
  if (ok && hdf5) {
    persistHdf5Dataset(video);
    // Everything below is media-container work — a scrub proxy, an off-main MP4
    // decode worker, the transcode cache — none of which applies to embedded
    // images read straight out of HDF5.
    return ok;
  }
  // The video is open on its original (or cached-proxy) backend; if a first-build
  // proxy is warranted, build it in the background and hot-swap when ready — never
  // blocks the open (scrub-proxy v2 Thread C). Fire-and-forget.
  if (ok) {
    void scheduleBackgroundProxyBuild(video, path);
    // Also upgrade the ON-MAIN backend to off-main worker decode so seeks never
    // freeze the GUI. Guarded (matches the exact backend + file size) so it never
    // fights the proxy swap or corrupts a cached-proxy backend. Fire-and-forget.
    void scheduleWorkerDecodeUpgrade(video, path);
    // Keep the on-disk transcode/proxy cache under its hard cap (evicting old,
    // never-in-use entries). Fire-and-forget; runs after every desktop open.
    void enforceVideoCacheCap();
  }
  return ok;
}

/**
 * URL counterpart of {@link assignVideoBackendFromPath}: build the backend from
 * an http(s) URL via io's {@link createVideoBackend}, which lazily HTTP-Range-
 * streams the remote file (MP4 via Mp4Box, others via MediaBunny.fromUrl) — so
 * adding a remote video never downloads it whole. The URL is the canonical
 * filename, so a public/presigned URL re-streams on project reload.
 */
export async function assignVideoBackendFromUrl(
  video: Video,
  url: string,
  opts?: AssignBackendOptions
): Promise<boolean> {
  const grayscale =
    opts?.grayscale !== undefined
      ? opts.grayscale
      : (video.backendMetadata.grayscale as boolean | null | undefined);
  const headers = opts?.headers;
  // A TIFF stack opens in the layout the project saved, as by path and by File.
  const tiff = isTiffStackFilename(url) ? tiffHintsForVideo(video) : {};
  const ok = await probeAndAssignBackend(
    video,
    () =>
      createVideoBackend(url, {
        grayscale,
        // Cache sizes and the shared memory budget (lib/videoBuffers.ts).
        ...currentVideoBufferOptions().factory,
        ...(headers ? { headers } : {}),
        ...(tiff.format ? { tiffFormat: tiff.format } : {}),
        ...(tiff.shape ? { shape: tiff.shape } : {}),
      }),
    getBasename(url),
    {
      ...opts,
      grayscale,
      source: reopenableSource(withoutUrlQuery(url), { kind: "url", url, headers }),
    }
  );
  // Browser: upgrade to off-main worker decode (the worker does ranged fetches
  // against this URL). No-ops on desktop / non-mp4. Fire-and-forget.
  if (ok) {
    void scheduleWorkerDecodeUpgradeBrowser(video, url, getBasename(url), headers);
  }
  return ok;
}

/**
 * Standalone-video file extensions we can decode, mapped to the sleap-io.js
 * backend that handles each. MP4 → Mp4Box; WebM/MKV/MOV/Ogg/MPEG-TS →
 * MediaBunny; AVI/WMV → AviVideoBackend (web-demuxer + WebCodecs/ImageDecoder);
 * Norpix `.seq` → SeqVideoBackend. `.avi`/`.wmv` decode container-first: their
 * H.264/MJPEG payloads play, while a codec WebCodecs can't handle (Xvid/DivX,
 * WMV3/VC-1) surfaces the AviVideoBackend's "transcode to H.264" error later.
 */
const BACKEND_BY_EXT = {
  mp4: "mp4box",
  // `.m4v` is the same ISO-BMFF container as `.mp4` (Apple's name for it).
  m4v: "mp4box",
  webm: "mediabunny",
  mkv: "mediabunny",
  mov: "mediabunny",
  ogg: "mediabunny",
  ogv: "mediabunny",
  ts: "mediabunny",
  avi: "avi",
  wmv: "avi",
  // MPEG program streams: demuxed by the same web-demuxer backend. Their
  // MPEG-1/2 payload isn't WebCodecs-decodable, so in the browser they surface
  // the graceful "transcode to H.264" message; on desktop the transcode
  // fallback (createBackendForPath) converts + plays them.
  mpeg: "avi",
  mpg: "avi",
  seq: "seq",
  // TIFF stacks: every page a frame; ImageJ/OME hyperstacks open flattened.
  tif: "tiff",
  tiff: "tiff",
  // A single still image opens as a 1-frame video; several images picked or
  // dropped together become ONE image-sequence video (see imageSequence.ts).
  png: "image",
  jpg: "image",
  jpeg: "image",
  bmp: "image",
} as const satisfies Record<
  string,
  "mp4box" | "mediabunny" | "avi" | "seq" | "tiff" | "image"
>;

type StandaloneBackendKind = (typeof BACKEND_BY_EXT)[keyof typeof BACKEND_BY_EXT];

/** Extensions accepted by the standalone-video add flow and the file pickers. */
export const SUPPORTED_VIDEO_EXTS: readonly string[] =
  Object.keys(BACKEND_BY_EXT);

/** Lowercased extension of a filename, or "" if none. */
function fileExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

/**
 * Which backend (if any) decodes a given filename, by extension. Returns null
 * for unsupported / extension-less names. Pure + decoder-independent — the unit
 * tests assert the full extension→backend table here; real decoding is covered
 * by manual E2E (WebCodecs/Mp4Box do not run under the bun test runner).
 */
export function backendKindForFilename(
  name: string
): StandaloneBackendKind | null {
  return (
    (BACKEND_BY_EXT as Record<string, StandaloneBackendKind>)[fileExt(name)] ??
    null
  );
}

/**
 * True when `url` is a fetchable http(s)/blob/data URL pointing at a supported
 * video format. Strips `?query`/`#hash` first so presigned links
 * (`…/clip.mp4?X-Amz-Signature=…`) resolve by their real extension. Used to gate
 * the "Add video from URL" flow. Pure.
 */
export function isSupportedVideoUrl(url: string): boolean {
  if (!isFetchableUrl(url)) return false;
  const path = url.split(/[?#]/)[0];
  const kind = backendKindForFilename(path);
  // Still images are not streamable videos (no URL image reader is wired up).
  return kind !== null && kind !== "image";
}

/**
 * Build a new standalone Video from a user-picked file, dispatching by
 * extension (probing shape/fps). Supports every {@link SUPPORTED_VIDEO_EXTS}
 * format; unsupported formats are rejected with a toast and return null.
 *
 * On desktop pass `absPath` (the file's absolute path): the backend is opened
 * BY PATH via {@link assignVideoBackendFromPath} — a lazy byte-range read plus
 * the native codec probe + transcode fallback for legacy codecs
 * ({@link createBackendForPath}). So a large legacy `.avi`/`.wmv`/`.mpeg` is
 * never read whole into memory, and Xvid/WMV/MPEG-1/2 convert-and-play instead
 * of failing. In the browser (no `absPath`) the picked File is opened directly.
 * Returns null on decode failure too (the assign helpers surface the error).
 *
 * `grayscale`, when given, forces (`true`) or preserves (`false`) channels on
 * this new video and persists the choice into `backendMetadata.grayscale` —
 * the import dialog's per-file/bulk checkbox (mirroring the legacy Qt GUI's
 * "Import Videos" dialog). Omit it to add the video unflagged (today's
 * behavior, unchanged).
 */
export async function buildStandaloneVideo(
  file: File,
  absPath?: string | null,
  grayscale?: boolean | null,
  hdf5?: Hdf5ImportOptions
): Promise<Video | null> {
  // `.pkg.slp`/`.h5` are video sources too (their frames are embedded-image
  // datasets, not a media stream), so they pass the gate even though they are
  // deliberately absent from the media-import extension table.
  if (!backendKindForFilename(file.name) && !isHdf5VideoPath(file.name)) {
    const ext = fileExt(file.name);
    toast.error(`${ext ? `.${ext} files are` : "This file is"} not supported`, {
      description:
        "Supported video formats: MP4/M4V, WebM, MKV, MOV, Ogg, MPEG-TS, AVI, WMV, " +
        "MPEG, Norpix .seq, TIFF stacks (.tif/.tiff), images (PNG/JPEG/BMP), " +
        "and SLEAP packages (.pkg.slp) / HDF5 (.h5).",
    });
    return null;
  }
  // Desktop opens by path (canonical filename = the path, so it resolves on
  // reload); browser opens from the File (filename = the bare name).
  const video = new Video({ filename: absPath ?? file.name, openBackend: false });
  if (hdf5) {
    // The Import Videos dialog's dataset + channels choice for a raw HDF5
    // movie; the assign helpers read it back via hdf5HintsForVideo.
    const meta = video.backendMetadata as Record<string, unknown>;
    meta.dataset = hdf5.dataset;
    meta.input_format = hdf5.inputFormat;
  }
  const opts = { grayscale, pickHdf5Dataset: chooseHdf5Dataset };
  if (absPath) {
    await assignVideoBackendFromPath(video, absPath, opts);
  } else {
    await assignVideoBackend(video, file, opts);
  }
  // The assign helpers set shape only on a successful frame probe (and toast on
  // failure); a missing shape means the backend never initialized.
  if (!video.shape) return null;
  return video;
}

/**
 * Build ONE standalone Video from several still images (an image sequence,
 * Python sleap-io's `ImageVideo`), frame i = `items[i]`. Callers pass the
 * images already in frame order (see `imageSequence.ts`, which sorts them
 * naturally). Desktop opens them BY PATH with a reader owned by this backend
 * (the canonical filename is the list of absolute paths, so a saved project
 * finds the frames again); the browser reads the picked Files directly (no
 * global image reader), with the bare names as the filename. Frame 0 is
 * probed like any other video; returns null on failure (already toasted).
 */
export async function buildImageSequenceVideo(
  items: readonly PickedVideoFile[],
  grayscale?: boolean | null
): Promise<Video | null> {
  if (items.length === 0) return null;
  const paths = items.map((p) => p.absPath);
  const byPath = paths.every((p): p is string => !!p);
  const names = items.map((p) => p.absPath ?? p.file.name);
  const video = new Video({ filename: names, openBackend: false });
  const first = getBasename(names[0] ?? "");
  const label = items.length > 1 ? `${first} + ${items.length - 1} ${items.length > 2 ? "images" : "image"}` : first;
  const create = async (): Promise<VideoBackend> => {
    const backend = byPath
      ? await createImagePathBackend(paths as string[])
      : await ImageVideoBackend.create({
          filename: names,
          files: items.map((p) => p.file),
          ...currentVideoBufferOptions().image,
        });
    return grayscale === undefined
      ? backend
      : GrayscaleVideoBackend.wrap({ inner: backend, grayscale });
  };
  await probeAndAssignBackend(video, create, label, { grayscale });
  if (!video.shape) return null;
  return video;
}

/**
 * PyQt's HDF5 import parameters (`importvideos.py:140-157`): which rank-4
 * dataset holds the movie, and whether it is stored channels-first or -last.
 */
export interface Hdf5ImportOptions {
  dataset: string;
  inputFormat: Hdf5InputFormat;
}

/**
 * Raw HDF5 movie extensions the "Add Videos" picker offers (PyQt's "HDF5"
 * filter). Not `.slp`: picking one from the import dialog still opens it as a
 * project, and a SLEAP package holds no rank-4 movie for PyQt's dataset menu.
 */
export const HDF5_MOVIE_IMPORT_EXTS: readonly string[] = ["h5", "hdf5"];

/** Options for {@link pickVideoFiles}. */
export interface PickVideoFilesOptions {
  /**
   * The filename of the video being RELINKED (Replace Video / locate), which
   * widens the dialog filter to every relinkable source and puts that video's
   * own extension first — see {@link locateVideoFilters}. Omit for a plain
   * import.
   */
  relinking?: string | string[] | null;
}

/** A picked video file plus its absolute path (Tauri) or null (browser). */
export interface PickedVideoFile {
  file: File;
  /** Absolute path on Tauri (used as the canonical filename); null in browser. */
  absPath: string | null;
}

/**
 * Open a multi-select video file picker and return normalized File objects.
 * Browser yields File(s) directly; Tauri yields path(s), read into File via
 * platform.readFile. Accepts every format in {@link SUPPORTED_VIDEO_EXTS}
 * (MP4/WebM/MKV/MOV/Ogg/MPEG-TS/AVI/WMV/.seq), plus — when `opts.relinking`
 * names the video being replaced — the HDF5 containers a `.slp` can point at
 * ({@link locateVideoFilters}).
 * Returns [] if the user cancels. Shared by the Videos panel
 * ({@link pickAndAddVideos}) and the New Project dialog (#138).
 */
export async function pickVideoFiles(
  opts?: PickVideoFilesOptions
): Promise<PickedVideoFile[]> {
  const platform = await getPlatform();
  const result = await platform.showOpenDialog({
    multiple: true,
    // Relinking an existing video (Replace Video) also offers the HDF5
    // containers a `.slp` can reference; a plain import adds only raw HDF5
    // movies (`.h5`/`.hdf5`, PyQt's "HDF5" filter) so a picked `.slp` keeps
    // meaning "open this project".
    filters: opts?.relinking
      ? locateVideoFilters(opts.relinking)
      : [
          {
            name: "Videos, TIFF stacks & images",
            extensions: [...SUPPORTED_VIDEO_EXTS, ...HDF5_MOVIE_IMPORT_EXTS],
          },
        ],
  });
  if (!result) return []; // cancelled

  const picked = Array.isArray(result) ? result : [result];
  const files: PickedVideoFile[] = [];
  for (const item of picked) {
    if (typeof item === "string") {
      // Tauri: DON'T read the bytes here — the backend opens by PATH (lazy
      // byte-range + transcode fallback via buildStandaloneVideo/absPath), so a
      // multi-GB legacy video is never materialized into memory. Carry just the
      // name (for the format gate) + the absolute path.
      files.push({
        file: new File([], getBasename(item), { type: "video/mp4" }),
        absPath: item,
      });
    } else {
      files.push({ file: item, absPath: null });
    }
  }
  return files;
}

/**
 * True for a raw HDF5 movie name (`.h5`/`.hdf5`, {@link HDF5_MOVIE_IMPORT_EXTS}).
 * A SLEAP Analysis export (`*.analysis.h5`) is excluded: it holds tracks, not
 * pixels, and has its own importer (File ▸ Import ▸ Analysis HDF5). Pure.
 */
export function isHdf5MovieName(name: string): boolean {
  const base = getBasename(name).toLowerCase();
  if (base.endsWith(".analysis.h5")) return false;
  return HDF5_MOVIE_IMPORT_EXTS.includes(fileExt(base));
}

/**
 * True when `name` is a media file the app can open or import as a video: any
 * {@link SUPPORTED_VIDEO_EXTS} format, or a raw HDF5 movie
 * ({@link isHdf5MovieName}). The one predicate behind the drop filters
 * ({@link pickedFromFiles} / {@link pickedFromPaths}) and the open-media
 * routing (`openMedia.ts`), so they agree with the Add Videos picker. `.slp` is
 * never media here — it keeps meaning "open this project". Pure.
 */
export function isImportableMediaName(name: string): boolean {
  return backendKindForFilename(getBasename(name)) !== null || isHdf5MovieName(name);
}

/**
 * Filter dropped browser `File`s down to importable media
 * ({@link isImportableMediaName}), as PickedVideoFiles (browser path: no
 * absPath). Used by the drag-and-drop dropzones and window drop; `.slp` and
 * other non-video files are dropped. Pure — the extension table is unit-tested.
 */
export function pickedFromFiles(files: File[]): PickedVideoFile[] {
  return files
    .filter((f) => isImportableMediaName(f.name))
    .map((f) => ({ file: f, absPath: null }));
}

/**
 * Filter dropped desktop file PATHS down to importable media, as by-path
 * PickedVideoFiles (Tauri opens by path — no bytes read here). Non-video paths
 * (e.g. a dropped `.slp`, handled separately by the welcome-screen opener) are
 * dropped. Pure.
 */
export function pickedFromPaths(paths: string[]): PickedVideoFile[] {
  return paths
    .filter((p) => isImportableMediaName(p))
    .map((p) => ({
      file: new File([], getBasename(p), { type: "video/mp4" }),
      absPath: p,
    }));
}

/**
 * Build a standalone Video from a picked file and append it to labels (NO
 * reindex — callers batch a single labels.reindex() after adding all videos).
 * On Tauri, the absolute path becomes the canonical filename so the video
 * resolves on reload. Returns the Video, or null if unsupported/decode failed
 * (already toasted). Used by both the Videos panel and the New Project dialog.
 *
 * `grayscale` is forwarded to {@link buildStandaloneVideo} — see its doc.
 */
export async function addVideoFileToLabels(
  labels: Labels,
  picked: PickedVideoFile,
  grayscale?: boolean | null,
  hdf5?: Hdf5ImportOptions
): Promise<Video | null> {
  const video = await buildStandaloneVideo(
    picked.file,
    picked.absPath,
    grayscale,
    hdf5
  );
  if (!video) return null;
  labels.addVideo(video);
  return video;
}

/**
 * Build a standalone Video that streams from an http(s) URL (public or
 * presigned). Rejects (with a toast) a non-URL or unsupported-format URL via
 * {@link isSupportedVideoUrl}; returns null on decode failure too (already
 * toasted). The URL is stored as the Video's canonical filename, so the
 * reference is portable — the project re-streams it on reload with no path
 * repointing (for authenticated providers, re-auth-on-open is a later phase).
 */
export async function buildStandaloneVideoFromUrl(
  url: string,
  grayscale?: boolean
): Promise<Video | null> {
  if (!isSupportedVideoUrl(url)) {
    toast.error("Unsupported or invalid video URL", {
      description:
        "Enter an http(s) URL ending in a supported video file (MP4/M4V, WebM, MKV, MOV, Ogg, MPEG-TS, AVI, WMV, MPEG, TIFF). A presigned URL with a ?query is fine.",
    });
    return null;
  }
  const video = new Video({ filename: url, openBackend: false });
  await assignVideoBackendFromUrl(video, url, { grayscale });
  // probeAndAssignBackend sets shape only on a successful frame-0 probe.
  if (!video.shape) return null;
  return video;
}

/**
 * Build a URL-backed standalone Video and append it to labels (NO reindex —
 * callers batch a single labels.reindex()). Returns the Video, or null if the
 * URL is unsupported / failed to open (already toasted).
 */
export async function addVideoUrlToLabels(
  labels: Labels,
  url: string,
  grayscale?: boolean
): Promise<Video | null> {
  const video = await buildStandaloneVideoFromUrl(url, grayscale);
  if (!video) return null;
  labels.addVideo(video);
  return video;
}

/**
 * Open a file picker and add the chosen standalone video file(s) to the
 * project's labels. Returns the videos actually added (callers select the
 * first and refresh the UI). Unsupported/failed files are skipped (each
 * surfaces its own toast).
 *
 * NOTE: reindexes via labels.reindex() — the sleap-io.js .d.ts declares
 * Labels.update() but the shipped JS only implements reindex(), so update()
 * throws at runtime.
 */
export async function pickAndAddVideos(labels: Labels): Promise<Video[]> {
  const picked = await pickVideoFiles();
  const added: Video[] = [];
  for (const p of picked) {
    const video = await addVideoFileToLabels(labels, p);
    if (video) added.push(video);
  }
  if (added.length > 0) labels.reindex();
  return added;
}

/**
 * Desktop-only: size of the on-disk legacy-codec transcode cache
 * ({@link getTranscodeCacheInfo}). `{ count: 0, bytes: 0 }` when empty/absent.
 */
export function videoTranscodeCacheInfo() {
  return getTranscodeCacheInfo(createTauriTranscodeDeps());
}

/**
 * Desktop-only: delete every cached transcode (regenerable from the originals);
 * returns what was freed. Powers the "Clear video transcode cache" menu action.
 */
export function clearVideoTranscodeCache() {
  return clearTranscodeCache(createTauriTranscodeDeps());
}

/**
 * Cache keys of the currently-open videos, so cap-enforcement never evicts a
 * transcode/proxy an open video is decoding from. A video's cache files are all
 * named `<key>…`, so passing keys (not full paths) covers both its transcode
 * (`<key>.mp4`) and its proxy (`<key>-proxy-g<gop>.mp4`) regardless of GOP.
 */
async function openVideoCacheKeys(deps: TranscodeDeps): Promise<Set<string>> {
  const keys = new Set<string>();
  const videos = useAppStore.getState().labels?.videos ?? [];
  for (const v of videos) {
    const name = Array.isArray(v.filename) ? v.filename[0] ?? "" : v.filename;
    if (!name) continue;
    try {
      const { size, mtimeMs } = await deps.stat(name);
      keys.add(computeCacheKey(name, size, mtimeMs));
    } catch {
      /* unresolved/remote path — no local cache file to protect */
    }
  }
  return keys;
}

/**
 * Desktop-only, best-effort: bound the on-disk video cache (transcodes + scrub
 * proxies) to {@link DEFAULT_VIDEO_CACHE_CAP_BYTES}, auto-evicting the
 * least-recently-built entries — but never one an open video is using. Called
 * fire-and-forget after a video opens, so the cache stays bounded across sessions
 * without the user ever having to hit "Clear video transcode cache".
 */
export async function enforceVideoCacheCap(): Promise<void> {
  const platform = await getPlatform();
  if (!platform.isTauri) return; // no on-disk cache in the browser
  const deps = createTauriTranscodeDeps();
  try {
    const protectedKeys = await openVideoCacheKeys(deps);
    await enforceCacheCap(deps, DEFAULT_VIDEO_CACHE_CAP_BYTES, protectedKeys);
  } catch {
    /* cache maintenance is best-effort — never surface to the user */
  }
}
