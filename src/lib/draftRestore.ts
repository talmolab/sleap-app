/**
 * Restore a recoverable labels draft (resume-after-close).
 *
 * The draft holds the edited labels but no images. To resume WITH images we
 * re-open the ORIGINAL file (lazily — the range reader reads image datasets on
 * demand, no multi-GB copy) and graft its per-video backends onto the draft's
 * videos by index. `Video.backend` is a plain assignable field, so this needs no
 * io change and no image copy: the restored project renders frames on demand
 * straight from the original, exactly like a normal open. The user keeps editing
 * (⌘S / auto-save update the same draft) and Exports to disk when ready.
 */
import { type Labels } from "@talmolab/sleap-io.js";
import { loadSlp } from "@/lib/slpRead";
import { useAppStore } from "@/stores/appStore";
import { reportParseProgress } from "@/lib/loadProject";
import { resolveExternalVideos } from "@/lib/resolveVideos";
import { expectEditListCheck, runEditListCheck } from "@/lib/editListCheck";
import { removeLabelsDraft, makeOpfsJournalStore } from "@/lib/labelsDraft";
import { replayJournal, baseBakPath } from "@/lib/incrementalAutosave";
import { deleteDraftEntry, type DraftManifestEntry } from "@/lib/draftManifest";
import { videoSignature, buildBackendGraftPlan } from "@/lib/videoGraft";
import { isDraftStaleVsDisk, isSourceChanged } from "@/lib/draftStaleness";
import { toast } from "@/lib/notify";
import { toastLoadError } from "@/lib/slpAccess";
import { restoreSourceFormat } from "@/lib/slpFormat";

const H5WASM_URL =
  typeof location !== "undefined"
    ? `${location.origin}/h5wasm/h5wasm.js`
    : undefined;

/** File System Access permission API (not in the standard DOM lib types). */
interface PermissionedHandle {
  queryPermission?: (o: { mode: string }) => Promise<PermissionState>;
  requestPermission?: (o: { mode: string }) => Promise<PermissionState>;
}

async function readOpfsFile(opfsPath: string): Promise<File> {
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle(opfsPath, { create: false });
  return fh.getFile();
}

/** Prompt the user to re-select the original file (drag-drop opens have no
 *  durable handle, or a saved handle's permission was revoked). */
async function pickOriginal(): Promise<FileSystemFileHandle | null> {
  if (!("showOpenFilePicker" in window)) return null;
  try {
    const [handle] = await (
      window as unknown as {
        showOpenFilePicker: (o: unknown) => Promise<FileSystemFileHandle[]>;
      }
    ).showOpenFilePicker({
      types: [
        {
          description: "SLEAP Labels",
          accept: { "application/octet-stream": [".slp"] },
        },
      ],
    });
    return handle ?? null;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return null;
    throw err;
  }
}

/** Ensure read access to the original: use the saved handle if its permission
 *  is (or can be re-)granted, else ask the user to re-select the file. Must be
 *  called from a user gesture (the Restore click). */
async function resolveSourceHandle(
  entry: DraftManifestEntry,
): Promise<FileSystemFileHandle | null> {
  const handle = entry.sourceHandle as (FileSystemFileHandle & PermissionedHandle) | null;
  if (handle?.requestPermission) {
    const state =
      (await handle.queryPermission?.({ mode: "read" })) ?? "prompt";
    if (state === "granted") return handle;
    const asked = await handle.requestPermission({ mode: "read" });
    if (asked === "granted") return handle;
  } else if (handle) {
    // Handle without the permission API (older engines) — try to read directly.
    return handle;
  }
  // No usable handle → re-select.
  return pickOriginal();
}

/**
 * For a REGULAR restore, decide whether it's safe to re-link the original .slp's
 * write handle so a later ⌘S overwrites it IN PLACE. If the on-disk file changed
 * since this draft was saved (another session edited + saved it), the draft is
 * stale relative to disk — return null to force Save-As, so ⌘S can't silently
 * clobber the newer file (the draft's own edits are still restored either way).
 * Also returns null when freshness can't be verified (no handle / read
 * permission denied / read error): the safe default is Save-As, never a silent
 * in-place overwrite. Must run in a user gesture (the Restore click) so the read
 * permission prompt is allowed.
 */
async function safeRestoreWriteHandle(
  entry: DraftManifestEntry,
): Promise<FileSystemFileHandle | null> {
  const handle = entry.sourceHandle as
    | (FileSystemFileHandle & PermissionedHandle)
    | null;
  if (!handle) return null; // drag-drop / bare-File open: no in-place handle anyway
  try {
    if (handle.requestPermission && handle.queryPermission) {
      const state = await handle.queryPermission({ mode: "read" });
      if (
        state !== "granted" &&
        (await handle.requestPermission({ mode: "read" })) !== "granted"
      ) {
        return null; // can't read to verify freshness → don't risk a silent clobber
      }
    }
    const current = await handle.getFile();
    // Prefer the exact size+mtime identity snapshot (recorded at draft-save); if
    // it's absent (a draft written before the snapshot existed), fall back to the
    // coarser mtime-vs-savedAt check.
    const changed =
      entry.sourceLastModified != null
        ? isSourceChanged(
            { size: entry.sourceSize, lastModified: entry.sourceLastModified },
            current,
          )
        : isDraftStaleVsDisk(entry.savedAt, current.lastModified);
    if (changed) {
      toast.warning("The file on disk has changed since this draft", {
        description:
          "Restored your unsaved edits, but the file changed since — use Save As to avoid overwriting the other version.",
      });
      return null; // force Save-As rather than overwrite the diverged disk file
    }
    return handle;
  } catch {
    return null; // unverifiable → safe fallback (Save-As on the next save)
  }
}

/** Graft each original video's (lazy) backend onto the draft's video at the same
 *  index, so the restored labels render frames from the original on demand. */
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
      // Same video (by signature) — attach its on-demand backend.
      draft.videos[i].backend = original.videos[origIdx].backend;
      matched++;
    }
    // else: no matching original video → leave backend null (blank frames),
    // NEVER graft a mismatched video's images.
  });
  return { matched, total: draft.videos.length };
}

/**
 * Restore `entry` as the active project. Returns true on success, false if the
 * user cancelled (e.g. dismissed the file re-picker). Throws surface as a toast.
 */
export async function restoreDraft(entry: DraftManifestEntry): Promise<boolean> {
  const store = useAppStore.getState();
  store.setLoading(true, "Restoring unsaved work...");
  try {
    // Load the draft base, falling back to the retained previous base (.bak) if
    // the primary is torn/unreadable (Safeguard B). The journal is truncated
    // only after a successful base write, so a torn base + intact journal
    // reconstruct the state on replay.
    const loadDraftBase = async (
      opts: Parameters<typeof loadSlp>[1],
    ): Promise<Labels> => {
      // The app writes drafts itself (preserving format 3.0 natively), so no
      // format 3.0 choice prompt applies; `"keep"` keeps a restored format 3.0
      // draft editable in native format 3.0.
      opts = { ...opts, format3: "keep" };
      try {
        return await loadSlp(await readOpfsFile(entry.draftPath), opts);
      } catch (primaryErr) {
        try {
          const bakFile = await readOpfsFile(baseBakPath(entry.draftPath));
          console.warn(
            "[autosave] primary draft base unreadable — falling back to .bak:",
            primaryErr,
          );
          return await loadSlp(bakFile, opts);
        } catch {
          throw primaryErr;
        }
      }
    };

    if (entry.embedded) {
      // LARGE embedded pkg: the draft is imageless, so re-attach the ORIGINAL's
      // images. Re-permission the source (or re-pick), load the draft + original
      // (lazy), and graft backends by SIGNATURE (identity, not position) so a
      // removed/reordered video — or a wrong re-picked file — never silently
      // grafts the wrong images.
      const sourceHandle = await resolveSourceHandle(entry);
      if (!sourceHandle) return false; // cancelled the re-picker
      const draftLabels = await loadDraftBase({
        openVideos: false,
        h5: { h5wasmUrl: H5WASM_URL },
      });
      // Replay any incremental delta journal appended after this base (imageless
      // frame deltas). No-op if none exists / the write path was off.
      await replayJournal(makeOpfsJournalStore(entry.draftPath), draftLabels);
      store.setLoading(true, "Re-opening the original for images...");
      const originalFile = await sourceHandle.getFile();
      const originalLabels = await loadSlp(originalFile, {
        openVideos: true,
        h5: { h5wasmUrl: H5WASM_URL },
        onProgress: reportParseProgress,
        // Read only to lend its video backends to the draft; never edited or
        // written back, so an SLP format 3.0 original opens View only.
        format3: "view",
      });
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
      if (matched === 0 && total > 0) {
        // No video lined up — almost certainly the wrong file was selected.
        toast.error("That file doesn't match the saved draft", {
          description:
            "None of the draft's videos were found in the selected file. Restore cancelled — choose the original project file.",
        });
        return false;
      }
      if (matched < total) {
        toast.warning("Some videos couldn't be matched", {
          description: `${total - matched} of ${total} video(s) weren't found in the original; those frames will be blank.`,
        });
      }
      await resolveExternalVideos(draftLabels);
      restoreSourceFormat(draftLabels, entry.sourceFormat, entry.displayName);
      expectEditListCheck(draftLabels); // #274: ask before stamping the frame-index marker
      store.setLabels(
        draftLabels,
        entry.displayName,
        undefined,
        originalFile,
        sourceHandle,
      );
      void runEditListCheck(draftLabels);
    } else {
      // Regular/small project: the draft already holds the full labels + external
      // video references. Load it and resolve those videos by path (may prompt).
      // Re-link the original .slp handle (if any) so a later ⌘S can write back in
      // place — permission is (re-)requested on that first write, not here.
      const draftLabels = await loadDraftBase({
        openVideos: true,
        h5: { h5wasmUrl: H5WASM_URL },
        onProgress: reportParseProgress,
      });
      // Replay any incremental delta journal appended after this base (imageless
      // frame deltas). No-op if none exists / the write path was off.
      await replayJournal(makeOpfsJournalStore(entry.draftPath), draftLabels);
      store.setLoading(true, "Locating videos...");
      await resolveExternalVideos(draftLabels);
      // Re-link the original .slp handle so a later ⌘S can write back in place —
      // but only when the on-disk file hasn't diverged from this draft (else force
      // Save-As so we never silently overwrite newer on-disk edits).
      const writeHandle = await safeRestoreWriteHandle(entry);
      // The original may still be in format 3.0 on disk: say so again.
      restoreSourceFormat(draftLabels, entry.sourceFormat, entry.displayName);
      expectEditListCheck(draftLabels); // #274: ask before stamping the frame-index marker
      store.setLabels(
        draftLabels,
        entry.displayName,
        undefined,
        undefined,
        writeHandle,
      );
      void runEditListCheck(draftLabels);
    }

    store.set("labelsDraftPath", entry.draftPath);
    store.set("pendingExport", true);
    toast.success("Restored unsaved work", {
      description: `${entry.displayName} — ${entry.embedded ? "export" : "save"} to disk when ready`,
    });
    return true;
  } catch (err) {
    if (err instanceof DOMException && err.name === "NotFoundError") {
      // The draft's OPFS file is gone (discarded elsewhere / evicted). Prune the
      // stale manifest entry so it stops reappearing as a phantom restore card.
      void deleteDraftEntry(entry.draftPath);
      toast.error("That unsaved draft is no longer available", {
        description: "It was removed or evicted; the entry has been cleared.",
      });
      return false;
    }
    toastLoadError("Couldn't restore unsaved work", err);
    console.error("[restoreDraft] failed:", err);
    return false;
  } finally {
    store.setLoading(false);
  }
}

/** Discard a recoverable draft: remove its OPFS file + manifest entry. */
export async function discardDraft(entry: DraftManifestEntry): Promise<void> {
  await removeLabelsDraft(entry.draftPath);
  await deleteDraftEntry(entry.draftPath);
}
