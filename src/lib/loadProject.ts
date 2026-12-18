/**
 * Consolidated project loading helper.
 *
 * Single entry point for loading SLP files from any source:
 * - File picker (OpenProjectCommand)
 * - Drag-and-drop (AppShell, WelcomeScreen)
 * - Platform API
 *
 * Handles loading state, toast notifications, and unsaved changes confirmation.
 */

import {
  setImageBytesReader,
  loadAnalysisH5,
  loadNwb,
  readCoco,
  isCocoData,
  RemoteIOError,
  redactUrl,
  redactedCauseSummary,
  type CocoJson,
  type ReadCocoOptions,
  type Labels,
  type DlcFileSystem,
} from "@talmolab/sleap-io.js";
import { loadSlp, readSlpStreaming } from "@/lib/slpRead";
import { recordOnDiskBaseline } from "@/lib/inPlaceSaveGuard";
import { useAppStore } from "../stores/appStore";
import { useEnvironmentStore } from "../stores/environmentStore";
import {
  buildDlcLabels,
  dlcProjectPathHint,
  enumerateBrowserDlcDir,
  enumerateTauriDlcDir,
  joinPosix,
} from "./dlcFileSystem";
import { consumeLastBrowserFileHandle, isTauri } from "../platform/index";
import { isRecordableRecentPath } from "./recentProjects";
import { toast } from "@/lib/notify";
import { askDiscardUnsavedWork, confirmDiscardUnsavedWork } from "./unsavedGuard";
import { resolveExternalVideos } from "./resolveVideos";
import { expectEditListCheck, runEditListCheck } from "./editListCheck";
import { installTauriFsResolver } from "./fsResolver";
import { fileSize, readRange } from "./nativeRange";
import { sleapCmd } from "./sleapPlugin";
import {
  basenameFromUrl,
  confirmExternalRemoteUrl,
  isSafeRemoteUrl,
} from "./urlOpen";
import { applyHashState } from "./urlState";
import { isReportedSlpError, toastLoadError, type Format3Policy } from "./slpAccess";
import { isStreamingIncompleteError } from "./slpFormat";
import { markDiskRangeBackedLabels } from "./rangeReadGuard";
import { followPointsLoading } from "./pointsLoading";
import { openSlpRangeSource } from "./slpRangeSource";
import {
  detectSleapShareUrl,
  fetchShareMembers,
  fetchShareMetadata,
  redeemHandoffTicket,
  resolveShareCompanionVideos,
} from "./sleapShare/openFromShare";
import {
  isCredentialOriginAllowedForTarget,
  isLoopbackHost,
  isSameShareOrigin,
} from "./sleapShare/config";
import { createAuthenticatedHttpRangeSource } from "./sleapShare/httpRangeSource";
import { useSleapShareStore } from "@/stores/sleapShareStore";

// Files larger than this open via the B-seam native range reader (lazy, on-disk)
// instead of reading the whole file into WASM memory. Below it, eager is simpler
// and avoids per-chunk IPC overhead. Reading a whole file first is what a
// network drive makes slow (a 490 MB predictions file took 8 s to arrive
// before anything was parsed), so the cut-off is low: above it only the bytes
// the reader asks for cross the wire.
const RANGE_READER_THRESHOLD = 64_000_000; // 64 MB

// A `.pkg.slp` keeps the cut-off it has always had. A package opened through
// the range reader keeps reading its embedded frames from the file on disk,
// which changes how it is saved afterwards (see rangeReadGuard.ts): that path
// is the one large packages have always taken, and smaller ones stay on
// theirs until it has been run on them.
const PACKAGE_RANGE_READER_THRESHOLD = 1_000_000_000; // 1 GB

/** The size past which the file at `path` opens through the range reader. */
export function rangeReaderThreshold(path: string): number {
  return /\.pkg\.slp$/i.test(path)
    ? PACKAGE_RANGE_READER_THRESHOLD
    : RANGE_READER_THRESHOLD;
}

// Files larger than this are never read whole: the WebView cannot hold them
// (a 2.4 GB read ends the app with an out-of-memory exit), so a file the range
// reader can't open is refused with a message instead.
const WHOLE_FILE_READ_LIMIT = 1_500_000_000; // 1.5 GB

// Open large format 3.0 predictions files from their small tables and read
// the poses in the background (sleap-io.js `deferPoints`, see pointsLoading.ts).
const DEFER_POINTS = true;

// Defer opening external video decoders until a video is first viewed (open one,
// not all N): resolveExternalVideos records the located path and
// ensureVideoBackend opens the decoder on first view.
const LAZY_VIDEO_BACKENDS = true;

// Open large embedded pkg.slp fast: build videos from videos_json alone and defer
// every per-video HDF5 read to a backend that reads them on first view
// (sleap-io.js `lazyVideoMetadata`). Cuts a many-video open from ~30s to ~3s by
// skipping the ~13 serial reads/video for videos never opened. Set false for the
// eager path (reads all per-video metadata up front).
const LAZY_VIDEO_METADATA = true;

// Serve h5wasm same-origin so the streaming Worker can load it under cross-origin
// isolation (COOP/COEP) — COEP blocks the default cross-origin CDN importScripts.
// public/h5wasm/h5wasm.js ships with the app (dev: Vite; prod: Tauri asset protocol).
const H5WASM_URL =
  typeof location !== "undefined"
    ? `${location.origin}/h5wasm/h5wasm.js`
    : undefined;

/**
 * Bridge sleap-io.js load progress into the loading overlay.
 * The library reports (completed, total, stage) where `stage` names the step
 * about to run — "Reading frames", "Opening videos (3/27)", … — ending with
 * (total, total, "Finalizing"). Stage granularity varies by reader path.
 */
export function formatLoadProgress(
  current: number,
  total: number,
  message?: string
): string {
  const pct = total > 0 ? Math.round((current / total) * 100) : 0;
  return `${message ?? "Parsing"}... (${pct}%)`;
}

export function reportParseProgress(
  current: number,
  total: number,
  message?: string
): void {
  const pct = total > 0 ? Math.round((current / total) * 100) : 0;
  useAppStore
    .getState()
    .setLoading(true, formatLoadProgress(current, total, message), pct);
}

/**
 * After a project loads, open on its first labeled frame instead of frame 0.
 * Embedded pkg.slp videos store frames at their ORIGINAL source indices — often
 * far from 0 (e.g. 76978+) — so frame 0 is usually an empty/black non-embedded
 * position, making a fully-loaded project look blank on open. Selects that
 * frame's video too (multi-video packages). No-op when there are no labeled
 * frames.
 *
 * For a deferred (lazyVideoMetadata) backend we pre-open it here so video.shape[0]
 * is the true source frame count BEFORE setFrameIdx runs — otherwise setFrameIdx
 * would clamp the first labeled frame (a large source index) down into the
 * JSON-seeded range and the opening view would land off-target/blank.
 */
async function openFirstLabeledFrame(labels: Labels): Promise<void> {
  const firstLF = labels.labeledFrames[0];
  if (!firstLF) return;
  const store = useAppStore.getState();
  const video = firstLF.video;
  if (video) {
    store.setVideo(video);
    const backend = video.backend as unknown as {
      ensureLoaded?: () => Promise<void>;
    } | null;
    if (backend?.ensureLoaded) {
      try {
        await backend.ensureLoaded();
        store.markVideoUpdated();
      } catch {
        /* non-deferred backend or a read failure — keep the seeded shape */
      }
    }
  }
  store.setFrameIdx(firstLF.frameIdx);
}

/**
 * Route sleap-io.js's ImageVideo frame reads through a native Rust command
 * (`std::fs::read`) instead of the Tauri fs plugin, whose per-call path-scope
 * validation adds ~4 s/frame on SMB mounts (vs ~32 ms native) — pathological
 * for ImageVideo (one read per displayed frame). Paths arrive already resolved,
 * so the reader reads each one directly (no candidate generation). Call once,
 * before opening a project whose videos may be image sequences (SLP with
 * ImageVideo, or a COCO dataset). No-op outside a Tauri runtime: the dynamic
 * `@tauri-apps/api/core` import fails there (e.g. under the unit-test runner)
 * and is swallowed, leaving whatever image reader the browser build uses.
 */
export async function installTauriImageReader(): Promise<void> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const nativeReadImage = async (p: string): Promise<Uint8Array> => {
      const buf = await invoke<ArrayBuffer>(sleapCmd("read_image_file"), {
        path: p,
      });
      return new Uint8Array(buf);
    };
    setImageBytesReader(nativeReadImage);
  } catch {
    /* not a Tauri runtime — keep the default reader */
  }
}

/**
 * Load an SLP project from a File object.
 * Shows loading indicator, handles errors, and sends toast notifications.
 */
export async function loadProjectFromFile(file: File): Promise<boolean> {
  const store = useAppStore.getState();

  // Take the picker's handle (if this open came from the file picker) first,
  // so an open that stops early (the discard prompt cancelled) or a read that
  // fails (a refused or broken file) can't leave it in the slot for a later
  // drag-drop of a file with the same name to adopt as its Save target.
  const picked = consumeLastBrowserFileHandle();

  // Confirm discarding unsaved work (in-memory edits OR a not-yet-exported OPFS
  // working copy) before replacing the current project.
  // Its draft is removed only once the new project is in: a failed load
  // leaves the old project open, with its draft.
  const removeDiscardedDraft = await askDiscardUnsavedWork("Opening a new project");
  if (!removeDiscardedDraft) return false;

  store.setLoading(true, `Reading ${file.name}...`);

  try {
    const labels = await loadSlp(file, {
      openVideos: true,
      h5: { h5wasmUrl: H5WASM_URL },
      onProgress: reportParseProgress,
      // The worker reads a File in place: a large predictions file opens
      // from its small tables here too, its poses read in the background.
      deferPoints: DEFER_POINTS,
    });
    store.setLoading(true, "Locating videos...");
    await resolveExternalVideos(labels);
    // Retain the source File AND, when this open came from the file picker, its
    // durable FileSystemFileHandle, so a plain Save can write back to the opened
    // file in place (#234) AND a large embedded-pkg re-save/export can re-read
    // its images fresh via the OPFS writer (see saveProjectAsSlp /
    // saveEmbeddedPkgOpfs). The handle is preferred because a File snapshot goes
    // stale after a dialog / elapsed time / on a network volume. Name-match
    // guards against a stale handle from a prior pick (a later drag-drop sets none).
    const handle = picked && picked.name === file.name ? picked : null;
    expectEditListCheck(labels); // #274: ask before stamping the frame-index marker
    store.setLabels(labels, file.name, undefined, file, handle);
    removeDiscardedDraft();
    await openFirstLabeledFrame(labels);
    followPointsLoading(labels);
    // Labels made before frames were numbered like ffmpeg? Ask (never silent).
    void runEditListCheck(labels);
    toast.success(`Loaded ${file.name}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    // Fire-and-forget: best-effort, no-ops on browser, must not add latency.
    // (sleap-app's own update is surfaced via the Environment badge instead
    // of a toast now — see App.tsx's stable-channel check.)
    useEnvironmentStore.getState().checkSleapNnUpdateAndNotify();
    return true;
  } catch (err) {
    // A refused file or a cancelled format 3.0 choice was already shown in
    // its own dialog (slpRead.ts).
    toastLoadError("Failed to load project", err);
    if (!isReportedSlpError(err)) console.error("Failed to load project:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

/**
 * Load an SLP project from a remote http(s) URL (browser "Open in SLEAP" deep
 * link, issue #217). Streams the `.slp` over HTTP range requests via
 * sleap-io.js — only the needed bytes are fetched, and the URL path needs no
 * SharedArrayBuffer / cross-origin isolation. A token in the URL query suffix
 * keeps the efficient header-free range stream (a token in a *header* would force
 * a full buffered download). The remotely-opened project has no local path/handle,
 * so it is Save-As only.
 */
export interface LoadProjectFromUrlOptions {
  /** Friendly display name (e.g. from `?name=` or SLEAP Share metadata). */
  displayName?: string;
  /** Single-use private handoff ticket (`ds_tkt_*`) minted by `slp.sh`. */
  ticket?: string;
  /** Optional explicit Bearer token (e.g. user's SLEAP Share API token). */
  token?: string;
  /** Optional initial view state to restore after load (overrides first-labeled-frame). */
  viewState?: { videoIdx?: number; frameIdx?: number };
  /**
   * When true (external deep links: `sleap://open` and web `?open=`), prompt
   * the user before fetching any remote URL outside recognized SLEAP Share origins.
   */
  confirmExternalOrigin?: boolean;
  /** Override dev-mode loopback allowance (primarily for unit tests). */
  allowLocalhost?: boolean;
}

/**
 * Load an SLP project from a remote http(s) URL (browser `?open=`, desktop
 * `sleap://open?url=`, or `File ▸ Open from SLEAP Share / URL…`, issue #217).
 *
 * - Public URLs stream directly via sleap-io.js's worker-native HTTP Range
 *   reader (no full download needed).
 * - Private SLEAP Share datasets redeem their 1-time `#ticket=` (or reuse the
 *   user's signed-in SLEAP Share Bearer token) and stream lazily through an
 *   authenticated `HttpRangeSource` (never putting account tokens in URLs).
 * - For SLEAP Share multi-file datasets, companion video members are matched
 *   and attached as streaming URL video backends automatically.
 * - Restores `#v=&f=` (or explicit `viewState`) when supplied.
 */
export async function loadProjectFromUrl(
  url: string,
  opts?: LoadProjectFromUrlOptions
): Promise<boolean> {
  const store = useAppStore.getState();

  const urlCheckOpts =
    opts?.allowLocalhost !== undefined ? { allowLocalhost: opts.allowLocalhost } : undefined;
  if (!isSafeRemoteUrl(url, urlCheckOpts)) {
    toast.error("Blocked unsafe remote URL", {
      description:
        "Local, link-local, and private network URLs cannot be opened remotely.",
    });
    return false;
  }

  if (opts?.confirmExternalOrigin) {
    const confirmed = await confirmExternalRemoteUrl(url, undefined, urlCheckOpts);
    if (!confirmed) return false;
  }

  if (!(await confirmDiscardUnsavedWork("Opening a new project"))) return false;

  const urlBasename = basenameFromUrl(url);
  let displayName = opts?.displayName?.trim() || urlBasename;
  const shareInfo = detectSleapShareUrl(url);

  store.setLoading(true, `Streaming ${displayName}...`);

  try {
    // 1. Resolve Bearer auth if private ticket was supplied OR if the user is
    //    signed in to this SLEAP Share origin (never leak tokens over plaintext
    //    non-loopback HTTP or across environments).
    let bearerToken: string | undefined;
    if (opts?.token) {
      const targetParsed = new URL(url);
      if (
        targetParsed.protocol === "https:" ||
        (targetParsed.protocol === "http:" && isLoopbackHost(targetParsed.hostname))
      ) {
        bearerToken = opts.token;
      }
    }
    if (!bearerToken && opts?.ticket && shareInfo) {
      store.setLoading(true, "Authorizing private dataset...");
      const redeemed = await redeemHandoffTicket(
        shareInfo.origin,
        shareInfo.shortcode,
        opts.ticket
      );
      bearerToken = redeemed.token;
    } else if (!bearerToken && shareInfo) {
      const shareState = useSleapShareStore.getState();
      if (!shareState.authChecked) {
        await shareState.hydrateAuth().catch(() => {});
      }
      const creds = useSleapShareStore.getState().credentials;
      if (
        creds &&
        isSameShareOrigin(creds.baseUrl, shareInfo.origin) &&
        isCredentialOriginAllowedForTarget(creds.baseUrl, url)
      ) {
        bearerToken = creds.token;
      }
    }

    const authHeaders = bearerToken
      ? { Authorization: `Bearer ${bearerToken}` }
      : undefined;

    // 2. For recognized SLEAP Share URLs, fetch members & metadata in parallel
    //    (best-effort; never blocks opening a plain URL). Always fetch metadata
    //    so we know whether the dataset is public vs private before deciding
    //    whether to keep Authorization in `activeRemoteHeaders`.
    const shareExtrasPromise = shareInfo
      ? Promise.all([
          fetchShareMembers(shareInfo.origin, shareInfo.shortcode, bearerToken),
          fetchShareMetadata(shareInfo.origin, shareInfo.shortcode, bearerToken),
        ])
      : null;

    // 3. Stream the .slp (worker-native URL for public, authenticated
    //    HttpRangeSource for private/authenticated so large files stay lazy).
    store.setLoading(true, `Streaming ${displayName}...`);
    let labels: Labels;
    let httpRangeSource: Awaited<
      ReturnType<typeof createAuthenticatedHttpRangeSource>
    > | null = null;
    try {
      const streamSource = authHeaders
        ? (httpRangeSource = await createAuthenticatedHttpRangeSource(url, {
            headers: authHeaders,
          }))
        : url;

      labels = await readSlpStreaming(streamSource, {
        openVideos: !LAZY_VIDEO_METADATA,
        lazyVideoMetadata: LAZY_VIDEO_METADATA,
        // Must be a bare basename, NOT the URL: io's streaming worker uses
        // filenameHint as the in-FS (Emscripten) filename, and a value with
        // "://" and "/" builds an invalid FS path → ENOENT before any range read.
        filenameHint: urlBasename,
        h5wasmUrl: H5WASM_URL,
        onProgress: reportParseProgress,
        // The URL can carry an access token: dialogs name the file only.
        fileName: displayName,
        // Format 3.0 files holding non-pose tables (ROIs, masks, label images,
        // session links) fall back to the full reader below so those tables are
        // never silently dropped.
        failIfIncomplete: true,
        // Over HTTP the poses are most of the download: open without them and
        // fetch them in the background, the frames on screen first.
        deferPoints: DEFER_POINTS,
      });
    } catch (streamErr) {
      if (httpRangeSource?.lastError && !isStreamingIncompleteError(streamErr)) {
        throw httpRangeSource.lastError;
      }
      if (!isStreamingIncompleteError(streamErr)) throw streamErr;
      store.setLoading(true, `Downloading ${displayName}...`);
      labels = await loadSlp(url, {
        openVideos: true,
        h5: {
          stream: "download",
          filenameHint: urlBasename,
          h5wasmUrl: H5WASM_URL,
          ...(authHeaders ? { headers: authHeaders } : {}),
        },
        onProgress: reportParseProgress,
        fileName: displayName,
      });
    }

    // 4. Resolve friendly dataset name + companion videos from SLEAP Share.
    let shareIsPrivate: boolean | undefined;
    if (shareExtrasPromise) {
      const [membersResp, metaResp] = await shareExtrasPromise;
      if (metaResp) {
        shareIsPrivate = metaResp.isPrivate;
        if (!opts?.displayName) {
          displayName = metaResp.name || metaResp.originalFilename || displayName;
        }
      }
      if (membersResp && membersResp.members.length > 1) {
        store.setLoading(true, "Connecting companion videos...");
        await resolveShareCompanionVideos(
          labels,
          url,
          membersResp.members,
          authHeaders
        );
      }
    }

    store.setLoading(true, "Locating videos...");
    await resolveExternalVideos(labels);
    // No projectPath/handle → plain Save is disabled; user must Save As.
    expectEditListCheck(labels); // #274: ask before stamping the frame-index marker
    store.setLabels(labels, displayName);
    const shareStore = useSleapShareStore.getState();
    shareStore.setActiveRemoteUrl(url);
    // Do NOT retain Authorization headers for public SLEAP Share datasets —
    // signed-in users opening public `slp.sh` links don't need auth headers
    // persisted in store state or ever attached to downstream requests.
    const effectiveRemoteHeaders =
      shareInfo && shareIsPrivate === false ? null : (authHeaders ?? null);
    shareStore.setActiveRemoteHeaders(effectiveRemoteHeaders);
    shareStore.setActiveShareSource(
      shareInfo
        ? {
            origin: shareInfo.origin,
            shortcode: shareInfo.shortcode,
            member: shareInfo.member,
            displayName,
            isPrivate: shareIsPrivate,
          }
        : null
    );

    await openFirstLabeledFrame(labels);
    followPointsLoading(labels);

    // Restore explicit viewState (from sleap:// or #v=&f= handoff) if provided.
    if (opts?.viewState) {
      const st = useAppStore.getState();
      if (opts.viewState.videoIdx !== undefined) {
        const targetVideo = labels.videos[opts.viewState.videoIdx];
        if (targetVideo) st.setVideo(targetVideo);
      }
      if (opts.viewState.frameIdx !== undefined) {
        useAppStore.getState().setFrameIdx(opts.viewState.frameIdx);
      }
    } else if (typeof location !== "undefined" && location.hash) {
      applyHashState();
    }

    // Labels made before frames were numbered like ffmpeg? Ask (never silent).
    void runEditListCheck(labels);

    toast.success(`Loaded ${displayName}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    return true;
  } catch (err) {
    // A RemoteIOError's message is already human-readable AND URL/token-redacted
    // (expired/invalid token, 404, network/CORS). For any other failure (e.g. a
    // corrupt/non-SLP file, an h5wasm parse error) fall back to io's
    // redactedCauseSummary — an accurate, credential-scrubbed one-liner —
    // rather than mislabelling everything "network/CORS". Never log the raw URL
    // or raw error: both can carry the access token, so redact on the way out.
    const msg =
      err instanceof RemoteIOError
        ? err.message
        : redactedCauseSummary(err);
    const isLikelyPrivateShare =
      !!shareInfo &&
      !opts?.ticket &&
      !useSleapShareStore.getState().credentials &&
      err instanceof RemoteIOError &&
      (err.status === 404 || err.status === 401 || err.status === 403);
    if (isLikelyPrivateShare) {
      toast.error("Dataset not found or private", {
        description:
          "If this is a private SLEAP Share dataset, sign in via File ▸ Open from SLEAP Share / URL… or open it from slp.sh.",
      });
    } else {
      toastLoadError("Failed to open dataset", err, msg);
    }
    if (!isReportedSlpError(err)) {
      console.error(
        "Failed to open dataset from URL:",
        redactUrl(url),
        redactedCauseSummary(err),
      );
    }
    return false;
  } finally {
    store.setLoading(false);
  }
}

/**
 * Load an SLP project from a file path (Tauri only).
 * Reads the file bytes first, then loads. Attempts to auto-resolve
 * external video paths relative to the SLP file's directory.
 */
export async function loadProjectFromPath(
  path: string,
  readFile: (path: string) => Promise<Uint8Array>,
  exists?: (path: string) => Promise<boolean>
): Promise<boolean> {
  const store = useAppStore.getState();

  // Confirm discarding unsaved work (in-memory edits OR a not-yet-exported OPFS
  // working copy) before replacing the current project.
  // Its draft is removed only once the new project is in: a failed load
  // leaves the old project open, with its draft.
  const removeDiscardedDraft = await askDiscardUnsavedWork("Opening a new project");
  if (!removeDiscardedDraft) return false;

  const filename = path.split(/[\\/]/).pop() ?? path;
  store.setLoading(true, `Reading ${filename}...`);

  try {
    if (exists) {
      // Register the FS resolver BEFORE loadSlp so sleap-io.js resolves external
      // and ImageVideo source paths against the labels dir itself (issue #213):
      // it builds a working backend when the media resolves and withholds an
      // unreadable image sequence as backendError.kind === "image-sequence". Uses
      // the plugin-fs `exists` (path resolution is a handful of probes per video,
      // not the per-frame hot path).
      installTauriFsResolver(exists);
      // Inject the native ImageVideo byte reader (see installTauriImageReader).
      await installTauriImageReader();
    }

    // Adaptive load: stream large files lazily via native range reads (B-seam)
    // so the whole file is never materialized in WASM memory; small files load
    // eagerly (simpler, no per-chunk IPC). Falls back to eager if the size probe
    // fails (e.g. non-Tauri).
    let fileBytes = 0;
    try {
      fileBytes = await fileSize(path);
    } catch {
      fileBytes = 0;
    }

    const loadEager = async (): Promise<Labels> => {
      if (fileBytes > WHOLE_FILE_READ_LIMIT) throw new WholeFileTooLargeError(fileBytes);
      const bytes = await readFile(path);
      store.setLoading(true, `Parsing ${filename}...`);
      return loadSlp(bytes, {
        openVideos: true,
        h5: { filenameHint: path, h5wasmUrl: H5WASM_URL },
        onProgress: reportParseProgress,
        fileName: path,
      });
    };

    let labels: Labels;
    if (fileBytes > rangeReaderThreshold(path)) {
      store.setLoading(true, `Opening ${filename}...`);
      const rangeSource = openSlpRangeSource(path, fileBytes);
      try {
        labels = await readSlpStreaming(rangeSource, {
          fileName: path,
          // Embedded (pkg.slp) videos: build from videos_json and open each video's
          // backend on first view (LAZY_VIDEO_METADATA) so a many-video package
          // opens fast. Eager path (openVideos) reads all per-video metadata now.
          openVideos: !LAZY_VIDEO_METADATA,
          lazyVideoMetadata: LAZY_VIDEO_METADATA,
          filenameHint: path,
          h5wasmUrl: H5WASM_URL,
          onProgress: reportParseProgress,
          failIfIncomplete: true,
          deferPoints: DEFER_POINTS,
        });
        markDiskRangeBackedLabels(labels, path);
      } catch (streamErr) {
        if (!isStreamingIncompleteError(streamErr)) throw streamErr;
        store.setLoading(true, `Reading ${filename}...`);
        labels = await loadEager();
      }
    } else {
      labels = await loadEager();
    }

    // Record what the file holds outside the label tables now, before anything
    // can edit it, so the fast in-place save knows when it may skip rewriting
    // annotations (see inPlaceSaveGuard.ts). Embedded projects only.
    recordOnDiskBaseline(labels, path);

    store.setLoading(true, "Locating videos...");
    // Try auto-resolving video paths if we have filesystem access
    if (exists) {
      await resolveExternalVideos(labels, {
        projectPath: path,
        exists,
        readFile,
        lazy: LAZY_VIDEO_BACKENDS,
      });
    } else {
      await resolveExternalVideos(labels);
    }

    expectEditListCheck(labels); // #274: ask before stamping the frame-index marker
    store.setLabels(labels, filename, path);
    removeDiscardedDraft();
    await openFirstLabeledFrame(labels);
    // Poses still being read in the background (deferPoints): read the frames
    // around the playhead first, and repaint as they arrive.
    followPointsLoading(labels);
    if (isTauri && isRecordableRecentPath(path)) {
      useAppStore.getState().addRecentProject(path);
    }
    // Labels made before frames were numbered like ffmpeg? Ask (never silent).
    void runEditListCheck(labels);

    toast.success(`Loaded ${filename}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    // Fire-and-forget: best-effort, no-ops on browser, must not add latency.
    // (sleap-app's own update is surfaced via the Environment badge instead
    // of a toast now — see App.tsx's stable-channel check.)
    useEnvironmentStore.getState().checkSleapNnUpdateAndNotify();

    // Missing / unsupported-codec videos are summarized (codec-aware) by
    // resolveExternalVideos above — no separate toast here (avoids a duplicate).
    return true;
  } catch (err) {
    if (err instanceof WholeFileTooLargeError) {
      toast.error(`${filename} is too large to open`, {
        description: err.message,
        duration: 20000,
      });
      return false;
    }
    // A refused file or a cancelled format 3.0 choice was already shown in
    // its own dialog (slpRead.ts).
    toastLoadError("Failed to load project", err);
    if (!isReportedSlpError(err)) console.error("Failed to load project:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

/**
 * A file the range reader can't open (it holds tables only the in-memory
 * reader reads: ROIs, masks, label images) and that is too large to read
 * whole. Reading it anyway ends the app with an out-of-memory exit.
 */
class WholeFileTooLargeError extends Error {
  constructor(bytes: number) {
    super(
      `It is ${(bytes / 1e9).toFixed(1)} GB and holds ROIs, masks or label images, ` +
        "which have to be read into memory all at once. Files like that open up to " +
        `${(WHOLE_FILE_READ_LIMIT / 1e9).toFixed(1)} GB.`,
    );
    this.name = "WholeFileTooLargeError";
  }
}

export interface ReloadProjectViewState {
  videoIdx: number;
  frameIdx: number;
  skeletonIdx: number;
}

export interface ReloadProjectFromPathOptions {
  /** View state to restore cleanly after reloading from disk. */
  preserveView?: ReloadProjectViewState;
  /** Platform file reader (used when the rewritten file fits below the range threshold). */
  readFile?: (path: string) => Promise<Uint8Array>;
  /** Platform path existence probe for resolving any external videos. */
  exists?: (path: string) => Promise<boolean>;
}

/**
 * Quietly reload an already-saved desktop `.slp` / `.pkg.slp` from disk and
 * activate it in `appStore`, preserving the user's current video, frame index,
 * and skeleton without prompting to discard unsaved work or showing a "Loaded"
 * toast.
 *
 * Called by `saveProjectAsSlp` immediately after a full atomic rewrite replaces
 * a disk-range-backed `.pkg.slp` so every live video backend points at the new
 * file's HDF5 offsets (and `CommandContext` clears stale undo snapshots).
 * Throws on any read failure so the caller can retire stale range handles and
 * block further reads/saves instead of silently keeping corrupted offsets.
 */
export async function reloadProjectFromPath(
  path: string,
  opts: ReloadProjectFromPathOptions = {},
): Promise<Labels> {
  const store = useAppStore.getState();
  const filename = path.split(/[\\/]/).pop() ?? path;

  if (opts.exists) {
    installTauriFsResolver(opts.exists);
    await installTauriImageReader();
  }

  const fileBytes = await fileSize(path);

  const loadEager = async (): Promise<Labels> => {
    const bytes = opts.readFile
      ? await opts.readFile(path)
      : await readRange(path, 0, fileBytes);
    return loadSlp(bytes, {
      openVideos: true,
      h5: { filenameHint: path, h5wasmUrl: H5WASM_URL },
      onProgress: reportParseProgress,
      fileName: path,
      format3: "keep",
      refusal: "throw",
    });
  };

  let labels: Labels;
  if (fileBytes > rangeReaderThreshold(path)) {
    const rangeSource = openSlpRangeSource(path, fileBytes);
    try {
      labels = await readSlpStreaming(rangeSource, {
        fileName: path,
        openVideos: !LAZY_VIDEO_METADATA,
        lazyVideoMetadata: LAZY_VIDEO_METADATA,
        filenameHint: path,
        h5wasmUrl: H5WASM_URL,
        onProgress: reportParseProgress,
        failIfIncomplete: true,
        deferPoints: DEFER_POINTS,
        format3: "keep",
        refusal: "throw",
      });
      markDiskRangeBackedLabels(labels, path);
    } catch (streamErr) {
      if (!isStreamingIncompleteError(streamErr)) throw streamErr;
      labels = await loadEager();
    }
  } else {
    labels = await loadEager();
  }

  // Record what the reloaded file holds outside the label tables so a
  // subsequent pose-only save can take the fast in-place path instead of
  // falling back to a full rewrite for lack of a baseline.
  recordOnDiskBaseline(labels, path);

  if (opts.exists && opts.readFile) {
    await resolveExternalVideos(labels, {
      projectPath: path,
      exists: opts.exists,
      readFile: opts.readFile,
      lazy: LAZY_VIDEO_BACKENDS,
    });
  } else {
    await resolveExternalVideos(labels);
  }

  expectEditListCheck(labels); // #274: keep reloaded videos marked as file-sourced
  store.setLabels(labels, filename, path);

  const preserve = opts.preserveView;
  if (preserve) {
    const targetVideo =
      preserve.videoIdx >= 0 && preserve.videoIdx < labels.videos.length
        ? labels.videos[preserve.videoIdx]
        : (labels.videos[0] ?? null);
    if (targetVideo) {
      store.setVideo(targetVideo);
      const backend = targetVideo.backend as unknown as {
        ensureLoaded?: () => Promise<void>;
      } | null;
      if (backend?.ensureLoaded) {
        try {
          await backend.ensureLoaded();
          store.markVideoUpdated();
        } catch {
          /* keep seeded shape */
        }
      }
      store.setFrameIdx(preserve.frameIdx);
    } else {
      store.set("video", null);
      store.setFrameIdx(0);
    }
    if (
      preserve.skeletonIdx >= 0 &&
      preserve.skeletonIdx < labels.skeletons.length
    ) {
      store.set("skeleton", labels.skeletons[preserve.skeletonIdx]);
    }
  } else {
    await openFirstLabeledFrame(labels);
  }

  store.markVideoUpdated();
  store.bumpBackendSwapNonce();
  followPointsLoading(labels);
  return labels;
}

// ---------------------------------------------------------------------------
// Load-to-Labels (no activate) — used by Merge into Project
// ---------------------------------------------------------------------------

/**
 * Load a `.slp` into a `Labels` object WITHOUT activating it in the store.
 *
 * Used by Merge into Project: the picked "donor" file is merged into the current
 * project, not opened as a new one. This is a DELIBERATELY lightweight load —
 * annotations + video metadata only:
 *   - it does NOT drive the global loading overlay (no `onProgress:
 *     reportParseProgress` — that flips `setLoading(true)`, and only the
 *     activate-a-project loaders clear it in their `finally`; a donor load would
 *     otherwise leave the overlay stuck on "Finalizing…"), and
 *   - it does NOT open or resolve video backends (`openVideos: false`, no
 *     `resolveExternalVideos`). The merge matches videos by BASENAME, which needs
 *     only the stored filename; a matched donor video is discarded in favor of the
 *     project's, and a new one is appended unresolved (locate it later like any
 *     external video). This avoids hanging on an unreachable external video.
 * The dialog shows its own "Reading & matching…" indicator during this.
 */
export async function loadLabelsFromSlpFile(
  file: File,
  format3: Format3Policy = "merge"
): Promise<Labels> {
  return await loadSlp(file, {
    openVideos: false,
    h5: { h5wasmUrl: H5WASM_URL },
    format3,
  });
}

/**
 * Tauri path variant of {@link loadLabelsFromSlpFile} (load-to-Labels, no activate).
 *
 * `format3` says how to read an SLP format 3.0 file: `"merge"` (default) asks
 * whether to merge it, showing what the project's 2.x save drops; a caller
 * that only reads it (never merges or writes it) passes `"view"`.
 */
export async function loadLabelsFromSlpPath(
  path: string,
  readFile: (path: string) => Promise<Uint8Array>,
  format3: Format3Policy = "merge"
): Promise<Labels> {
  const bytes = await readFile(path);
  return await loadSlp(bytes, {
    openVideos: false,
    h5: { filenameHint: path, h5wasmUrl: H5WASM_URL },
    format3,
    fileName: path,
  });
}

// ---------------------------------------------------------------------------
// SLEAP Analysis HDF5 import
// ---------------------------------------------------------------------------

/**
 * `loadAnalysisH5` types its source as `string`, but the underlying `openH5File`
 * accepts bytes (Uint8Array / ArrayBuffer) at runtime — that's how the browser
 * reads an HDF5 file it never has a path for. The public 0.5.3 signature hasn't
 * been widened yet, so we pass bytes through a single localized cast here.
 * Follow-up: widen `loadAnalysisH5`'s signature upstream and drop this shim.
 */
type AnalysisSource = string | ArrayBuffer | Uint8Array;
function readAnalysisLabels(source: AnalysisSource): Promise<Labels> {
  return loadAnalysisH5(source as string);
}

/**
 * Import a SLEAP Analysis HDF5 (`.analysis.h5`) file into a new project.
 *
 * Analysis files are small (per-frame point arrays, no embedded media), so this
 * skips the SLP loaders' range-reader / image-reader machinery. The reader
 * auto-builds a {@link Video} from the file's stored `video_path`; that video is
 * then resolved like any external video (auto-located next to the file on
 * desktop, or shown as missing — user can Replace Videos — in the browser).
 */
export async function loadAnalysisProjectFromFile(file: File): Promise<boolean> {
  const store = useAppStore.getState();

  if (!(await confirmDiscardUnsavedWork("Importing a file"))) return false;

  store.setLoading(true, `Reading ${file.name}...`);

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    store.setLoading(true, `Parsing ${file.name}...`);
    const labels = await readAnalysisLabels(bytes);
    store.setLoading(true, "Locating videos...");
    await resolveExternalVideos(labels);
    store.setLabels(labels, file.name);
    openFirstLabeledFrame(labels);
    toast.success(`Imported ${file.name}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast.error("Failed to import Analysis HDF5", { description: msg });
    console.error("Failed to import Analysis HDF5:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

/**
 * Import a SLEAP Analysis HDF5 file from a path (Tauri only).
 * Reads the bytes via the platform, then imports like
 * {@link loadAnalysisProjectFromFile}, resolving the stored video path relative
 * to the analysis file's directory when filesystem access is available.
 */
export async function loadAnalysisProjectFromPath(
  path: string,
  readFile: (path: string) => Promise<Uint8Array>,
  exists?: (path: string) => Promise<boolean>
): Promise<boolean> {
  const store = useAppStore.getState();

  if (!(await confirmDiscardUnsavedWork("Importing a file"))) return false;

  const filename = path.split(/[\\/]/).pop() ?? path;
  store.setLoading(true, `Reading ${filename}...`);

  try {
    const bytes = await readFile(path);
    store.setLoading(true, `Parsing ${filename}...`);
    const labels = await readAnalysisLabels(bytes);

    store.setLoading(true, "Locating videos...");
    if (exists) {
      await resolveExternalVideos(labels, { projectPath: path, exists, readFile });
    } else {
      await resolveExternalVideos(labels);
    }

    store.setLabels(labels, filename, path);
    openFirstLabeledFrame(labels);
    toast.success(`Imported ${filename}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast.error("Failed to import Analysis HDF5", { description: msg });
    console.error("Failed to import Analysis HDF5:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

// ---------------------------------------------------------------------------
// NWB (ndx-pose) predictions import
// ---------------------------------------------------------------------------

/**
 * `loadNwb` types its source as `string`, but the underlying `openH5File`
 * accepts bytes (Uint8Array / ArrayBuffer) at runtime — that's how the browser
 * reads an HDF5 file it has no path for. Mirrors {@link readAnalysisLabels}.
 * Follow-up: widen `loadNwb`'s upstream signature and drop this cast.
 */
function readNwbLabels(source: AnalysisSource): Promise<Labels> {
  return loadNwb(source as string);
}

/**
 * Import an NWB (ndx-pose) predictions file (`.nwb`) into a new project.
 *
 * NWB predictions files are pose-data-only (no embedded pixels); the reader
 * builds a {@link Video} from the file's stored `original_videos` path, which is
 * then resolved like any external video (auto-located next to the file on
 * desktop, or shown as missing — user can Replace Videos — in the browser).
 */
export async function loadNwbProjectFromFile(file: File): Promise<boolean> {
  const store = useAppStore.getState();

  if (!(await confirmDiscardUnsavedWork("Importing a file"))) return false;

  store.setLoading(true, `Reading ${file.name}...`);

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    store.setLoading(true, `Parsing ${file.name}...`);
    const labels = await readNwbLabels(bytes);
    store.setLoading(true, "Locating videos...");
    await resolveExternalVideos(labels);
    store.setLabels(labels, file.name);
    openFirstLabeledFrame(labels);
    toast.success(`Imported ${file.name}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast.error("Failed to import NWB", { description: msg });
    console.error("Failed to import NWB:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

/**
 * Import an NWB predictions file from a path (Tauri only). Reads the bytes via
 * the platform, then imports like {@link loadNwbProjectFromFile}, resolving the
 * stored video path relative to the NWB file's directory when filesystem access
 * is available.
 */
export async function loadNwbProjectFromPath(
  path: string,
  readFile: (path: string) => Promise<Uint8Array>,
  exists?: (path: string) => Promise<boolean>
): Promise<boolean> {
  const store = useAppStore.getState();

  if (!(await confirmDiscardUnsavedWork("Importing a file"))) return false;

  const filename = path.split(/[\\/]/).pop() ?? path;
  store.setLoading(true, `Reading ${filename}...`);

  try {
    const bytes = await readFile(path);
    store.setLoading(true, `Parsing ${filename}...`);
    const labels = await readNwbLabels(bytes);

    store.setLoading(true, "Locating videos...");
    if (exists) {
      await resolveExternalVideos(labels, { projectPath: path, exists, readFile });
    } else {
      await resolveExternalVideos(labels);
    }

    store.setLabels(labels, filename, path);
    openFirstLabeledFrame(labels);
    toast.success(`Imported ${filename}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast.error("Failed to import NWB", { description: msg });
    console.error("Failed to import NWB:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

// ---------------------------------------------------------------------------
// COCO keypoint-dataset import
// ---------------------------------------------------------------------------

/**
 * Parse a COCO annotations JSON string into {@link Labels} via sleap-io.js
 * `readCoco`. We `JSON.parse` + validate up front (rather than handing the raw
 * string to `readCoco`) so a wrong file yields a clear, user-facing error —
 * "not valid JSON" vs "not a COCO dataset" — instead of a cryptic downstream
 * throw. `readCoco` builds ONE image-sequence {@link Video} (its frames are the
 * dataset images) plus one LabeledFrame per annotated image; keypoint names
 * become the skeleton nodes. Image paths are resolved via `options.resolveImage`
 * (see callers); the reader itself never touches the filesystem, which is what
 * makes it browser-safe.
 */
function readCocoLabels(text: string, options?: ReadCocoOptions): Labels {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("File is not valid JSON.");
  }
  if (!isCocoData(parsed)) {
    throw new Error(
      "File is not a COCO annotations dataset (needs top-level images, annotations, and categories arrays)."
    );
  }
  return readCoco(parsed as CocoJson, options);
}

/**
 * Resolve a COCO image `file_name` relative to the dataset root (the JSON file's
 * directory) on desktop. Already-absolute paths (POSIX `/…` or Windows
 * `C:\…`/`C:/…`) are kept as-is; relative ones are joined under the root. This
 * callback is synchronous (io calls it inline while building videos), so the
 * root is derived from the JSON path string by the caller rather than via an
 * async Tauri path API.
 */
function resolveCocoImageUnderRoot(
  fileName: string,
  datasetRoot: string | undefined
): string {
  if (!datasetRoot) return fileName;
  if (/^(\/|[A-Za-z]:[\\/])/.test(fileName)) return fileName;
  return `${datasetRoot}/${fileName}`;
}

/**
 * Import a COCO keypoints dataset from a File object (browser).
 *
 * The browser has no by-path filesystem read, so external image files can't be
 * located: we fall back to io's default identity resolver (datasetRoot omitted →
 * `file_name` kept verbatim). Import still succeeds — the skeleton, keypoints,
 * and per-image labeled frames all load; the image-sequence video simply shows
 * as missing until the user relocates it via the Videos panel.
 */
export async function loadCocoProjectFromFile(file: File): Promise<boolean> {
  const store = useAppStore.getState();

  if (!(await confirmDiscardUnsavedWork("Importing a file"))) return false;

  store.setLoading(true, `Reading ${file.name}...`);

  try {
    const text = await file.text();
    store.setLoading(true, `Parsing ${file.name}...`);
    const labels = readCocoLabels(text);
    store.setLoading(true, "Locating videos...");
    await resolveExternalVideos(labels);
    store.setLabels(labels, file.name);
    await openFirstLabeledFrame(labels);
    toast.success(`Imported ${file.name}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast.error("Failed to import COCO dataset", { description: msg });
    console.error("Failed to import COCO dataset:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

/**
 * Import a COCO keypoints dataset from a file path (Tauri only).
 *
 * Resolves each image `file_name` relative to the JSON file's directory (the
 * dataset root), then — like opening an SLP whose video is an image sequence —
 * installs the desktop FS resolver + native image reader and runs
 * {@link resolveExternalVideos} so the located frames render on first view.
 */
export async function loadCocoProjectFromPath(
  path: string,
  readFile: (path: string) => Promise<Uint8Array>,
  exists?: (path: string) => Promise<boolean>
): Promise<boolean> {
  const store = useAppStore.getState();

  if (!(await confirmDiscardUnsavedWork("Importing a file"))) return false;

  const filename = path.split(/[\\/]/).pop() ?? path;
  store.setLoading(true, `Reading ${filename}...`);

  try {
    const bytes = await readFile(path);
    store.setLoading(true, `Parsing ${filename}...`);
    // Dataset root = the JSON file's directory (string dirname; the resolveImage
    // callback is synchronous, so we can't await a Tauri path API here). Passed
    // as datasetRoot AND to resolveImage, which additionally leaves any
    // already-absolute file_names untouched.
    const datasetRoot = path
      .slice(0, path.length - filename.length)
      .replace(/[\\/]$/, "");
    const text = new TextDecoder().decode(bytes);
    const labels = readCocoLabels(text, {
      datasetRoot,
      resolveImage: resolveCocoImageUnderRoot,
    });

    store.setLoading(true, "Locating videos...");
    if (exists) {
      // Desktop: build the ImageVideo backend via the native byte reader and
      // resolve the (now absolute) image-sequence paths against the dataset dir,
      // exactly like opening an SLP that references an image sequence.
      installTauriFsResolver(exists);
      await installTauriImageReader();
      await resolveExternalVideos(labels, { projectPath: path, exists, readFile });
    } else {
      await resolveExternalVideos(labels);
    }

    store.setLabels(labels, filename, path);
    await openFirstLabeledFrame(labels);
    toast.success(`Imported ${filename}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast.error("Failed to import COCO dataset", { description: msg });
    console.error("Failed to import COCO dataset:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

/** Optional image/video resolution wiring for a DLC import (per runtime). */
interface DlcResolve {
  exists?: (path: string) => Promise<boolean>;
  readFile?: (path: string) => Promise<Uint8Array>;
  /** Installs the runtime's image-bytes reader before video resolution. */
  installImageReader?: () => Promise<void> | void;
}

/**
 * Core DLC import: build `Labels` from an already-enumerated {@link DlcFileSystem}
 * tree, resolve the image-sequence video(s), and install into the store like
 * opening a project. `mode` picks single-dataset vs merge-every-subdir-folder;
 * `resolve` supplies the runtime's `exists`/`readFile`/image reader (omit for
 * the annotations-only path exercised under the unit-test runner).
 */
export async function loadDlcFromFileSystem(
  fs: DlcFileSystem,
  root: string,
  mode: "single" | "folder",
  displayName: string,
  resolve?: DlcResolve,
  opts?: { entryFile?: string }
): Promise<boolean> {
  const store = useAppStore.getState();

  if (!(await confirmDiscardUnsavedWork("Importing a file"))) return false;

  store.setLoading(true, `Reading ${displayName}...`);

  try {
    store.setLoading(true, `Parsing ${displayName}...`);
    const labels = await buildDlcLabels(fs, root, mode, opts?.entryFile);

    store.setLoading(true, "Locating videos...");
    if (resolve?.installImageReader) await resolve.installImageReader();
    if (resolve?.exists) {
      await resolveExternalVideos(labels, {
        projectPath: dlcProjectPathHint(fs, root),
        exists: resolve.exists,
        readFile:
          resolve.readFile ??
          (async () => {
            throw new Error("readFile not available");
          }),
      });
    } else {
      await resolveExternalVideos(labels);
    }

    store.setLabels(labels, displayName);
    await openFirstLabeledFrame(labels);
    toast.success(`Imported ${displayName}`, {
      description: `${labels.videos.length} video(s), ${labels.labeledFrames.length} labeled frames`,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast.error("Failed to import DeepLabCut dataset", { description: msg });
    console.error("Failed to import DeepLabCut dataset:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

/**
 * Import DLC from a browser directory handle (File System Access API). Enumerates
 * the picked folder, installs an image reader backed by the retained `File`
 * handles (so frames render), and resolves the image-sequence video against the
 * in-memory tree.
 */
export async function loadDlcFromBrowserDir(
  dirHandle: unknown,
  mode: "single" | "folder"
): Promise<boolean> {
  const tree = await enumerateBrowserDlcDir(
    dirHandle as Parameters<typeof enumerateBrowserDlcDir>[0]
  );
  const { fileByPath } = tree;
  return loadDlcFromFileSystem(tree.fs, tree.root, mode, tree.root, {
    exists: async (p) => tree.fs.exists(p),
    readFile: async (p) => {
      const file = fileByPath.get(p);
      if (!file) throw new Error(`Not found: ${p}`);
      return new Uint8Array(await file.arrayBuffer());
    },
    installImageReader: () => {
      setImageBytesReader(async (p: string) => {
        const file = fileByPath.get(p);
        if (!file) throw new Error(`Image not found: ${p}`);
        return new Uint8Array(await file.arrayBuffer());
      });
    },
  });
}

/**
 * Import DLC from a directory path on disk (Tauri). Enumerates via the fs plugin,
 * installs the native image reader, and resolves image-sequence frames against
 * the real filesystem — exactly like opening an SLP whose video is an image
 * sequence.
 */
export async function loadDlcFromTauriDir(
  rootDir: string,
  mode: "single" | "folder",
  readFile: (path: string) => Promise<Uint8Array>,
  exists: (path: string) => Promise<boolean>,
  entryFile?: string
): Promise<boolean> {
  const tree = await enumerateTauriDlcDir(rootDir);
  const displayName = (entryFile ?? rootDir).split(/[\\/]/).pop() || rootDir;
  installTauriFsResolver(exists);
  return loadDlcFromFileSystem(
    tree.fs,
    tree.root,
    mode,
    displayName,
    { exists, readFile, installImageReader: installTauriImageReader },
    // Normalize the picked path to the same POSIX form the enumerator keys the
    // in-memory tree by (matters on Windows, where the native path uses `\`).
    { entryFile: entryFile ? joinPosix(entryFile) : undefined }
  );
}
