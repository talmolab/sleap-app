import { useCallback, useRef, useState } from "react";
import { Upload } from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/notify";
import {
  isImportableMediaName,
  pickVideoFiles,
  pickedFromFiles,
  pickedFromPaths,
  type PickedVideoFile,
} from "@/lib/resolveVideos";
import { useTauriPathDrop } from "@/hooks/useTauriFileDrop";
import { isSlpPath, videoBoxAcceptsPaths } from "@/lib/dropTargets";
import { droppedFolderOf, takeDroppedFolders } from "@/lib/droppedFolders";
import { noImagesText } from "@/lib/folderSummary";
import type { StagedFolder } from "@/components/dialogs/VideoImportList";

const ONLY_MEDIA = "Only videos, images and image folders can be added here";

/**
 * Desktop: split dropped paths into media files and image folders. Each
 * folder is read once (natively, off the UI thread); one without images says
 * so. Anything else (a `.slp`, a `.yaml`) is left out.
 */
async function stageDroppedPaths(
  paths: string[]
): Promise<{ picked: PickedVideoFile[]; folders: StagedFolder[]; ignored: number }> {
  const picked = pickedFromPaths(paths);
  const folders: StagedFolder[] = [];
  let ignored = 0;
  const { listFolderMedia } = await import("@/lib/imageSequence");
  for (const p of paths) {
    if (isImportableMediaName(p) || isSlpPath(p)) {
      if (isSlpPath(p)) ignored++;
      continue;
    }
    const listing = await listFolderMedia(p);
    if (!listing) {
      ignored++; // a file, not a folder
      continue;
    }
    if (listing.images.length === 0) {
      toast(noImagesText(p, listing));
      continue;
    }
    folders.push({
      path: p,
      frames: pickedFromPaths(listing.images),
      skippedCount: listing.skippedCount,
      subfolderCount: listing.subfolderCount,
    });
  }
  return { picked, folders, ignored };
}

/**
 * Browser: a drop's Files, with each dropped folder's images gathered into one
 * staged folder (the browser can't say what a folder skipped).
 */
function stageDroppedFiles(files: File[]): { picked: PickedVideoFile[]; folders: StagedFolder[] } {
  const byFolder = new Map<string, File[]>();
  const loose: File[] = [];
  for (const f of files) {
    const id = droppedFolderOf(f);
    if (id) byFolder.set(id, [...(byFolder.get(id) ?? []), f]);
    else loose.push(f);
  }
  const folders = [...byFolder.entries()].map(([id, frames]) => ({
    path: id.slice(id.indexOf(":") + 1),
    frames: pickedFromFiles(frames),
    skippedCount: 0,
    subfolderCount: 0,
  }));
  return { picked: pickedFromFiles(loose), folders };
}

/**
 * Dashed, clickable box for adding videos: drag video or image files, or
 * folders of images, onto it (browser HTML5 drop + Tauri desktop drop via
 * {@link useTauriPathDrop}) OR click to open the native file picker. Emits the
 * supported media as {@link PickedVideoFile}[] and each image folder as one
 * {@link StagedFolder} via `onFiles`; other files (e.g. a dropped `.slp`) are
 * ignored. The host decides what to do with them (stage in the Import Videos
 * dialog, add to the New Project list, …).
 */
export function VideoDropzone({
  onFiles,
  label = "Drag videos or image folders here, or click to browse",
  className,
  ...rest
}: {
  onFiles: (files: PickedVideoFile[], folders?: StagedFolder[]) => void;
  label?: string;
  className?: string;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "onFiles">) {
  const ref = useRef<HTMLButtonElement>(null);
  const [dragOver, setDragOver] = useState(false);

  const emit = useCallback(
    (picked: PickedVideoFile[], folders: StagedFolder[] = []) => {
      if (picked.length || folders.length) onFiles(picked, folders);
    },
    [onFiles],
  );

  useTauriPathDrop(
    ref,
    (paths) => {
      void stageDroppedPaths(paths).then(({ picked, folders, ignored }) => {
        if (picked.length || folders.length) emit(picked, folders);
        else if (ignored) toast(ONLY_MEDIA);
      });
    },
    setDragOver,
    videoBoxAcceptsPaths,
  );

  const openPicker = useCallback(async () => {
    try {
      emit(await pickVideoFiles());
    } catch (err) {
      toast.error("Failed to add video", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  }, [emit]);

  return (
    <button
      ref={ref}
      type="button"
      data-file-dropzone=""
      onClick={openPicker}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        // A dropped folder's entries must be taken now, before the
        // DataTransfer is emptied after this handler.
        const files = Array.from(e.dataTransfer.files);
        const folders = takeDroppedFolders(e.dataTransfer);
        void (folders ?? Promise.resolve(files))
          .catch(() => files)
          .then((list) => {
            const staged = stageDroppedFiles(list);
            if (staged.picked.length || staged.folders.length) emit(staged.picked, staged.folders);
            else if (files.length) toast(ONLY_MEDIA);
          });
      }}
      className={cn(
        "flex w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-3 text-xs transition-colors",
        dragOver
          ? "border-primary bg-primary/5 text-foreground"
          : "border-border text-muted-foreground hover:border-primary/50 hover:text-foreground",
        className,
      )}
      {...rest}
    >
      <Upload className="h-3.5 w-3.5 shrink-0" />
      {label}
    </button>
  );
}
