/**
 * Browser folder input for opening images as a sequence: a folder dropped on
 * the window (`DataTransferItem.webkitGetAsEntry`) or picked with the File
 * System Access API (`showDirectoryPicker`, Chromium). Each yields the image
 * Files directly inside the folder, naturally sorted. Light on imports so the
 * drop handlers can call it synchronously.
 */

import { isHiddenName, isImageFrameName, naturalSort } from "./mediaNames";

/**
 * Which listed folder each File came from (a unique id per listing, so two
 * dropped folders with the same name stay apart). The grouping step reads it
 * (`droppedFolderOf`) so images from different folders never become one
 * sequence; a File from a plain drop or picker has none.
 */
const folderOfFile = new WeakMap<File, string>();
let nextFolderId = 0;

/** The listed folder a File came from (see {@link folderOfFile}), if any. */
export function droppedFolderOf(file: File): string | undefined {
  return folderOfFile.get(file);
}

/** Tag `files` as one folder's, naturally sorted. */
function asFolder(name: string, files: File[]): File[] {
  const id = `${++nextFolderId}:${name}`;
  for (const f of files) folderOfFile.set(f, id);
  return naturalSort(files, (f) => f.name);
}

/** A file a folder opens as a frame: an image, not a hidden file (`._x.png`). */
function isFrameEntry(name: string): boolean {
  return isImageFrameName(name) && !isHiddenName(name);
}

/** The subset of a `FileSystemDirectoryHandle` used to list a dropped folder. */
interface DirHandleLike {
  kind: "directory";
  name: string;
  values(): AsyncIterable<{ kind: string; name: string; getFile?: () => Promise<File> }>;
}

/** The subset of a `FileSystemDirectoryEntry` (webkitGetAsEntry) used here. */
interface DirEntryLike {
  isDirectory: true;
  name: string;
  createReader(): {
    readEntries(ok: (e: FsEntryLike[]) => void, err?: (e: unknown) => void): void;
  };
}
interface FsEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (ok: (f: File) => void, err?: (e: unknown) => void) => void;
}

/** Browser: the image Files directly inside a dropped folder entry. */
async function filesFromDirEntry(dir: DirEntryLike): Promise<File[]> {
  const reader = dir.createReader();
  const entries: FsEntryLike[] = [];
  // readEntries returns batches (Chromium: 100 at a time) until empty.
  for (;;) {
    const batch = await new Promise<FsEntryLike[]>((ok, err) => reader.readEntries(ok, err));
    if (batch.length === 0) break;
    entries.push(...batch);
  }
  const files: File[] = [];
  for (const e of entries) {
    if (!e.isFile || !e.file || !isFrameEntry(e.name)) continue;
    files.push(await new Promise<File>((ok, err) => e.file!(ok, err)));
  }
  return asFolder(dir.name, files);
}

/** Browser: the image Files directly inside a folder handle. */
async function filesFromDirHandle(dir: DirHandleLike): Promise<File[]> {
  const files: File[] = [];
  for await (const entry of dir.values()) {
    if (entry.kind !== "file" || !entry.getFile || !isFrameEntry(entry.name)) continue;
    files.push(await entry.getFile());
  }
  return asFolder(dir.name, files);
}

/**
 * Browser: the files of a drop, with each dropped FOLDER replaced by the
 * images directly inside it (naturally sorted, hidden files left out, each
 * tagged with its folder so two folders open as two sequences). Call it
 * synchronously from the `drop` handler: the `webkitGetAsEntry` handles are
 * taken right away, before the DataTransfer is emptied. Returns null SYNCHRONOUSLY when the drop holds
 * no folder (callers then use `dataTransfer.files` as before, with no extra
 * tick); otherwise a promise of the expanded file list.
 */
export function takeDroppedFolders(dt: DataTransfer | null): Promise<File[]> | null {
  if (!dt?.items) return null;
  const items = Array.from(dt.items).filter((it) => it.kind === "file");
  const taken = items.map((it) => ({
    entry: (it as DataTransferItem & { webkitGetAsEntry?: () => unknown }).webkitGetAsEntry?.() as
      | (FsEntryLike & Partial<DirEntryLike>)
      | null
      | undefined,
    file: it.getAsFile(),
  }));
  if (!taken.some((t) => t.entry?.isDirectory)) return null;
  return (async () => {
    const out: File[] = [];
    for (const t of taken) {
      if (t.entry?.isDirectory) {
        const files = await filesFromDirEntry(t.entry as unknown as DirEntryLike);
        for (const f of files) out.push(f);
      } else if (t.file) {
        out.push(t.file);
      }
    }
    return out;
  })();
}

/** {@link takeDroppedFolders} as one promise (null when no folder was dropped). */
export async function expandDroppedFolders(dt: DataTransfer | null): Promise<File[] | null> {
  return (await takeDroppedFolders(dt)) ?? null;
}

/**
 * Browser: pick a folder (File System Access API, Chromium) and return its
 * images, naturally sorted. Null when cancelled or unsupported.
 */
export async function pickBrowserImageFolder(): Promise<File[] | null> {
  if (typeof window === "undefined" || !("showDirectoryPicker" in window)) return null;
  try {
    const dir = await (
      window as unknown as {
        showDirectoryPicker: (o?: unknown) => Promise<DirHandleLike>;
      }
    ).showDirectoryPicker({ id: "sleap-open-image-folder", mode: "read" });
    return await filesFromDirHandle(dir);
  } catch {
    return null; // cancelled
  }
}
