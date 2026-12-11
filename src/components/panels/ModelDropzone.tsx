import { useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/notify";
import { isTauri } from "@/lib/platform";
import { useTauriPathDrop } from "@/hooks/useTauriFileDrop";
import { modelDirsFromPaths, pathFromDroppedText } from "@/lib/modelDrop";

/** Whether a local path is a folder (Tauri fs; dropped paths are in its scope). */
async function isLocalDirectory(path: string): Promise<boolean> {
  const { stat } = await import("@tauri-apps/plugin-fs");
  return (await stat(path)).isDirectory;
}

const REMOTE_FILES_HINT =
  "The worker can't see files on this computer. Click to pick a model folder on the worker, or drop its path as text.";

/**
 * The Inference panel's Models box: click for the same picker the Add button
 * opened (this computer's folder picker, or the worker's file browser), or drop
 * models on it. Matches `VideoDropzone` in look and behavior.
 *
 * - Desktop, local models: drop model folders, or a file inside one (its
 *   folder is added), through Tauri's drag-drop (which gives paths).
 * - Worker models (always, on the web): local files mean nothing to the
 *   worker, so a dropped path *as text* is added; dropped files explain that.
 */
export function ModelDropzone({
  remote,
  disabled,
  onBrowse,
  onAdd,
}: {
  /** Models live on the worker (paths are the worker's). */
  remote: boolean;
  disabled?: boolean;
  /** Open the picker, as the old Add / Browse Worker button did. */
  onBrowse: () => void;
  /** Add model directories (deduplicated by the caller). */
  onAdd: (paths: string[]) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [dragOver, setDragOver] = useState(false);

  useTauriPathDrop(
    ref,
    (paths) => {
      if (disabled) return;
      if (remote) {
        toast(REMOTE_FILES_HINT);
        return;
      }
      void modelDirsFromPaths(paths, isLocalDirectory).then((dirs) => {
        if (dirs.length) onAdd(dirs);
      });
    },
    (over) => setDragOver(over && !disabled),
  );

  const label = remote
    ? "Drop a worker model path, or click to browse the worker"
    : "Drag model folders here, or click to browse";

  return (
    <button
      ref={ref}
      type="button"
      data-file-dropzone=""
      data-testid="model-dropzone"
      disabled={disabled}
      onClick={onBrowse}
      onDragOver={(e) => {
        if (disabled) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (disabled) return;
        const text = pathFromDroppedText(e.dataTransfer.getData("text/plain"));
        if (text) {
          onAdd([text]);
          return;
        }
        if (e.dataTransfer.files.length) {
          // The browser gives no paths for dropped files; the desktop app's
          // own drop (above) handles local models.
          toast(remote || !isTauri ? REMOTE_FILES_HINT : "Drop model folders from your file manager.");
        }
      }}
      className={cn(
        "flex w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-3 text-xs transition-colors disabled:pointer-events-none disabled:opacity-50",
        dragOver
          ? "border-primary bg-primary/5 text-foreground"
          : "border-border text-muted-foreground hover:border-primary/50 hover:text-foreground",
      )}
    >
      <FolderOpen className="h-3.5 w-3.5 shrink-0" />
      {label}
    </button>
  );
}
