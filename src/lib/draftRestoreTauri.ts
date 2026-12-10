/**
 * Desktop (Tauri) crash-recovery: restore a lingering labels draft on launch.
 *
 * The desktop draft ({@link import("@/lib/tauriDraft")}) is imageless — it holds
 * the edited labels + video REFS, no pixels. Because a successful ⌘S / discard
 * clears the draft, ANY draft still on disk at launch means work was unsaved when
 * the app last stopped (a crash, or an unsaved quit). On startup we offer to
 * recover the newest such draft; on accept we re-open its labels and re-attach the
 * ORIGINAL project file's images (desktop paths are durable, so this reuses the
 * same resolver / streaming machinery as {@link import("@/lib/loadProject")}):
 *
 *  - Regular / external-video / image-sequence projects: the draft already carries
 *    the full labels + real on-disk video refs, so we just resolve those videos by
 *    path (installTauriFsResolver + installTauriImageReader + resolveExternalVideos).
 *  - Embedded pkg.slp projects: the draft has no pixels, so we re-open the ORIGINAL
 *    pkg (lazily — the range reader reads image datasets on demand) and graft its
 *    per-video backends onto the draft's videos BY SIGNATURE (identity), never by
 *    position, so a diverged/reordered video set can't silently attach the wrong
 *    footage.
 *
 * The recovered project is re-linked to the original's disk path so a later ⌘S
 * overwrites it in place — UNLESS the on-disk file diverged since the draft was
 * saved (another process wrote it), in which case we still restore the labels but
 * force Save-As so ⌘S can't clobber the newer file. The project stays DIRTY vs
 * disk after restore (the draft is only a net; the disk file is still stale until
 * the user ⌘S-es).
 *
 * The prompt + real filesystem reads are Tauri-only, so this is manual/tauri-pilot-
 * verified (happy-dom has no Tauri fs), like the browser {@link
 * import("@/lib/draftRestore")}.
 */
import type { Format3Access, Labels } from "@talmolab/sleap-io.js";
import { loadSlp, readSlpStreaming } from "@/lib/slpRead";
import { useAppStore } from "@/stores/appStore";
import { toast } from "@/lib/notify";
import { toastLoadError } from "@/lib/slpAccess";
import { restoreSourceFormat } from "@/lib/slpFormat";
import {
  reportParseProgress,
  installTauriImageReader,
} from "@/lib/loadProject";
import { resolveExternalVideos } from "@/lib/resolveVideos";
import { expectEditListCheck, runEditListCheck } from "@/lib/editListCheck";
import { installTauriFsResolver } from "@/lib/fsResolver";
import { fileSize, readRange } from "@/lib/nativeRange";
import { videoSignature, buildBackendGraftPlan } from "@/lib/videoGraft";
import { isSourceChanged } from "@/lib/draftStaleness";
import { makeTauriJournalStore } from "@/lib/tauriDraft";
import { replayJournal, baseBakPath } from "@/lib/incrementalAutosave";
import type { TauriDraftManifestEntry } from "@/lib/tauriDraftManifest";
import { nativePathExists, regrantTrustedProject } from "@/lib/fsGrants";
import {
  hasDiskRangeBackedVideos,
  markDiskRangeBackedLabels,
} from "@/lib/rangeReadGuard";

// Same threshold + h5wasm URL as loadProject.ts: files over ~1 GB open via the
// native range reader (lazy, on-disk) instead of being read whole into WASM.
const RANGE_READER_THRESHOLD = 1_000_000_000;
const LAZY_VIDEO_METADATA = true;
const H5WASM_URL =
  typeof location !== "undefined"
    ? `${location.origin}/h5wasm/h5wasm.js`
    : undefined;

/**
 * Read a `.slp` from a disk `path`, size-adaptively: stream large files via the
 * native range reader (never materialized in WASM), read small ones eagerly.
 * Mirrors loadProject.ts's adaptive read; kept self-contained here so the
 * critical project-open path stays untouched.
 */
async function readLabelsFromPath(
  path: string,
  readFile: (p: string) => Promise<Uint8Array>,
  // Used to re-open an original only for its video backends (never edited or
  // written back), so an SLP format 3.0 file opens View only by default.
  opts?: { lazyVideoMetadata?: boolean; format3?: Format3Access },
): Promise<Labels> {
  const lazyMeta = opts?.lazyVideoMetadata ?? LAZY_VIDEO_METADATA;
  let bytes = 0;
  try {
    bytes = await fileSize(path);
  } catch {
    bytes = 0;
  }
  if (bytes > RANGE_READER_THRESHOLD) {
    const streamed = await readSlpStreaming(
      { size: bytes, readRange: (o: number, l: number) => readRange(path, o, l) },
      {
        openVideos: !lazyMeta,
        lazyVideoMetadata: lazyMeta,
        filenameHint: path,
        h5wasmUrl: H5WASM_URL,
        onProgress: reportParseProgress,
        format3: opts?.format3 ?? "view",
        fileName: path,
      },
    );
    markDiskRangeBackedLabels(streamed, path);
    return streamed;
  }
  const raw = await readFile(path);
  return loadSlp(raw, {
    openVideos: true,
    h5: { filenameHint: path, h5wasmUrl: H5WASM_URL },
    onProgress: reportParseProgress,
    format3: opts?.format3 ?? "view",
    fileName: path,
  });
}

/** Graft each original video's (lazy) backend onto the draft's video with the
 *  same SIGNATURE so recovered labels render frames from the original on demand.
 *  Unmatched draft videos keep a null backend (blank frames) — never a wrong one. */
function graftBackends(
  draft: Labels,
  original: Labels,
  draftSigs: string[],
): { matched: number; total: number } {
  const originalSigs = original.videos.map((v) =>
    videoSignature({
      filename: v.filename,
      shape: v.shape,
      embeddedFrameIndices: v.embeddedFrameIndices,
      sourceName: v.originalVideo?.filename,
    }),
  );
  const plan = buildBackendGraftPlan(draftSigs, originalSigs);
  let matched = 0;
  plan.forEach((origIdx, i) => {
    if (origIdx != null) {
      draft.videos[i].backend = original.videos[origIdx].backend;
      matched++;
    }
  });
  return { matched, total: draft.videos.length };
}

/**
 * Decide whether it's safe to re-link the original's disk path so a later ⌘S
 * overwrites it IN PLACE. If the on-disk file changed since the draft was saved
 * (size or mtime), or we can't verify (no snapshot / stat failed), return null so
 * the caller forces Save-As rather than risk clobbering a newer file. On desktop
 * a stat is cheap and paths are durable, so a clean stat is the norm.
 */
async function safeRestoreProjectPath(
  entry: TauriDraftManifestEntry,
): Promise<string | null> {
  if (!entry.projectPath) return null;
  if (entry.sourceSize == null && entry.sourceLastModified == null) {
    // No snapshot recorded — can't verify; assume unchanged on desktop (durable
    // single-user paths) and re-link in place.
    return entry.projectPath;
  }
  try {
    const { stat } = await import("@tauri-apps/plugin-fs");
    const info = await stat(entry.projectPath);
    const current = {
      size: info.size ?? 0,
      lastModified: info.mtime ? new Date(info.mtime).getTime() : 0,
    };
    const changed = isSourceChanged(
      { size: entry.sourceSize, lastModified: entry.sourceLastModified },
      current,
    );
    if (changed) {
      toast.warning("The project file changed since this draft", {
        description:
          "Recovered your unsaved edits, but the file on disk changed since — use Save As to avoid overwriting the other version.",
      });
      return null;
    }
    return entry.projectPath;
  } catch {
    return null; // unverifiable → safe fallback (Save-As on the next save)
  }
}

/**
 * Restore `entry` as the active project. Returns true on success, false on a
 * handled failure (the draft file vanished / the original couldn't be matched).
 * Errors surface as a toast.
 */
export async function restoreTauriDraft(
  entry: TauriDraftManifestEntry,
): Promise<boolean> {
  const store = useAppStore.getState();

  // Dedup: if the original project this draft belongs to is already open in
  // another window, focus that window instead of restoring a second copy — two
  // windows editing the same file on disk would race on save.
  if (entry.projectPath) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const { resolveOpen, focusWindow } = await import("./windowRouting");
    const r = await resolveOpen(entry.projectPath, getCurrentWindow().label);
    if (r.action === "focus" && r.label) {
      await focusWindow(r.label);
      toast.info("Already open", {
        description: `${entry.displayName} is open in another window.`,
      });
      return false;
    }
  }

  // Runtime fs-scope grants don't survive the restart that usually precedes a
  // recovery: re-grant the original project (Rust only honours paths it recorded
  // at a trusted open) so the stat below, the embedded original's re-open and a
  // later in-place ⌘S can reach it again.
  if (entry.projectPath) await regrantTrustedProject(entry.projectPath);

  store.setLoading(true, "Recovering unsaved work...");
  try {
    const { readFile } = await import("@tauri-apps/plugin-fs");
    // Native probe: plugin-fs `exists` throws for out-of-scope paths (videos
    // stored outside the project folder), which would abort video resolution.
    const exists = nativePathExists;
    // Resolve external / image-sequence sources against disk (same as an open).
    installTauriFsResolver(exists);
    await installTauriImageReader();

    // The draft itself is always imageless (small) → an eager read is fine.
    // Load the base, falling back to the retained previous base (.bak) if the
    // primary is torn/unreadable (Safeguard B). Since the journal is only
    // truncated AFTER a successful base write, a torn base leaves the .bak plus
    // an intact journal, which together reconstruct the current state on replay.
    const loadBase = (bytes: Uint8Array): Promise<Labels> =>
      loadSlp(bytes, {
        // The app writes drafts itself (preserving format 3.0 natively), so no
        // format 3.0 question applies; `"keep"` keeps a restored format 3.0
        // draft editable in native format 3.0.
        format3: "keep",
        // Embedded pkg: skip opening (imageless) — we graft the original's backends.
        openVideos: !entry.embedded,
        h5: {
          filenameHint: entry.projectPath ?? entry.draftPath,
          h5wasmUrl: H5WASM_URL,
        },
      });
    let draftLabels: Labels;
    try {
      draftLabels = await loadBase(await readFile(entry.draftPath));
    } catch (primaryErr) {
      const bak = baseBakPath(entry.draftPath);
      if (!(await exists(bak))) throw primaryErr;
      console.warn(
        "[autosave] primary draft base unreadable — falling back to .bak:",
        primaryErr,
      );
      draftLabels = await loadBase(await readFile(bak));
    }
    // Replay any incremental delta journal appended after this base was written
    // (imageless frame deltas). No-op if none exists / the write path was off.
    await replayJournal(makeTauriJournalStore(entry.draftPath), draftLabels);

    if (entry.embedded) {
      // An embedded (pkg.slp) draft is imageless — its frames live ONLY in the
      // original pkg. Re-open the original (lazily) and graft its image backends
      // by signature so the recovered labels render frames. If the original is
      // unavailable, we WARN rather than silently show blank frames (below).
      const origPath = entry.projectPath;
      const reachable = !!origPath && (await exists(origPath));
      if (origPath && reachable) {
        store.setLoading(true, "Re-opening the original for images...");
        const originalLabels = await readLabelsFromPath(origPath, readFile);
        const draftSigs =
          entry.videoSignatures?.length === draftLabels.videos.length
            ? entry.videoSignatures
            : draftLabels.videos.map((v) =>
                videoSignature({
                  filename: v.filename,
                  shape: v.shape,
                  embeddedFrameIndices: v.embeddedFrameIndices,
                  sourceName: v.originalVideo?.filename,
                }),
              );
        const { matched, total } = graftBackends(
          draftLabels,
          originalLabels,
          draftSigs,
        );
        if (matched > 0 && hasDiskRangeBackedVideos(originalLabels)) {
          markDiskRangeBackedLabels(draftLabels, origPath);
        }
        if (matched === 0 && total > 0) {
          toast.warning("Couldn't attach video frames", {
            description:
              "The recovered labels didn't match the original — locate the original .pkg.slp to view images.",
          });
        } else if (matched < total) {
          toast.warning("Some videos couldn't be matched", {
            description: `${total - matched} of ${total} video(s) weren't found in the original; those frames will be blank.`,
          });
        }
      } else {
        // Original pkg not available (never had a path, moved, or its volume
        // isn't mounted). The draft has no pixels of its own, so frames stay
        // blank — surface it instead of a silent black screen. Your labels are
        // safe; the path is retained in the draft, so recovering images is just
        // a matter of making the original reachable and resuming again.
        toast.warning("Couldn't attach video frames", {
          description:
            "The original .pkg.slp isn't available — locate the original to view images.",
        });
      }
    }

    store.setLoading(true, "Locating videos...");
    if (entry.embedded) {
      // Embedded pkg: images come from the grafted backends above; there are no
      // external video files to relocate (resolveExternalVideos only touches
      // videos still MISSING, so it leaves the grafted ones intact).
      await resolveExternalVideos(draftLabels);
    } else if (entry.projectPath) {
      // External videos / image sequences: resolve them against disk relative to
      // the original project's directory, exactly like loadProjectFromPath.
      await resolveExternalVideos(draftLabels, {
        projectPath: entry.projectPath,
        exists,
        readFile,
        lazy: true,
      });
    } else {
      await resolveExternalVideos(draftLabels);
    }

    // Re-link the original's disk path so a later ⌘S overwrites it in place —
    // unless it diverged on disk (then force Save-As so we never clobber it).
    const projectPath = await safeRestoreProjectPath(entry);
    const filename =
      (entry.projectPath ?? entry.displayName).split(/[\\/]/).pop() ??
      entry.displayName;
    // The original may still be in SLP format 3.0 on disk (opened for
    // editing, never saved): say so again, so the in-place save and local
    // jobs don't patch or read it as it is.
    restoreSourceFormat(draftLabels, entry.sourceFormat, projectPath ?? entry.displayName);
    expectEditListCheck(draftLabels); // #274: ask before stamping the frame-index marker
    store.setLabels(draftLabels, filename, projectPath ?? undefined);
    void runEditListCheck(draftLabels);

    // The desktop draft is only a net — the recovered project is still DIRTY vs
    // disk until the user ⌘S-es. Mark it changed and keep editing on the SAME
    // draft (a subsequent ⌘S clears it).
    store.markChanged();
    store.set("labelsDraftPath", entry.draftPath);
    toast.success("Recovered unsaved work", {
      description: `${entry.displayName} — save to disk when ready`,
    });
    return true;
  } catch (err) {
    toastLoadError("Couldn't recover unsaved work", err);
    console.error("[draftRestoreTauri] restore failed:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}
