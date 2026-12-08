/**
 * Whole-window drag-and-drop routing. When a file is dropped anywhere on the
 * window (not onto an element-scoped dropzone), classify it and act:
 *   - an `.slp` → handled by {@link import("./slpDrop").routeSlpDrop} (open in
 *     place on Welcome, or Merge / open in a new window / cancel when loaded),
 *   - a supported video (or raw `.h5`/`.hdf5` movie):
 *     - on Welcome (`!projectLoaded`) → open it straight away as an untitled
 *       project ({@link import("./openMedia").openMediaAsProject}; desktop goes
 *       through the window gate first, so a video already showing in another
 *       window is focused instead),
 *     - on a loaded project → "Add to project?" (goes through the normal add
 *       flow, which auto-transcodes legacy codecs on desktop), or — desktop —
 *       open it in a new window as its own untitled project,
 *   - anything else → a clear "unsupported file" toast.
 *
 * The catcher overlay + drag-active state live in AppShell/WelcomeScreen/appStore;
 * App.tsx wires the Tauri (`onDragDropEvent`) and browser (`drop`) events to
 * these routers.
 */

import { useAppStore } from "@/stores/appStore";
import { toast } from "@/lib/notify";
import { ellipsizeMiddle } from "@/lib/ellipsize";
import { choiceDialog } from "@/stores/choiceStore";
import {
  addVideoFileToLabels,
  isHdf5MovieName,
  pickedFromFiles,
  pickedFromPaths,
  SUPPORTED_VIDEO_EXTS,
  type Hdf5ImportOptions,
  type PickedVideoFile,
} from "@/lib/resolveVideos";
import { inspectRawMovieDatasets } from "@/lib/hdf5VideoSource";
import { refuseEditIfViewOnly } from "@/lib/slpAccess";

/** Last path segment (handles both `/` and `\`). */
function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

const supportedList = () => SUPPORTED_VIDEO_EXTS.map((e) => e.toUpperCase()).join(", ");

/**
 * Add picked videos to the current project — mirrors VideosPanel.handleConfirmImport
 * (add each → reindex once → mark changed → refresh overlay → select the first).
 * The desktop transcode prompt/progress for legacy codecs is inherited via
 * `addVideoFileToLabels` → `createBackendForPath`.
 *
 * A raw HDF5 movie is added only when its dataset and channel order are
 * unambiguous (`planHdf5QuickOpen`); otherwise it is skipped with a pointer to
 * Videos ▸ Add Videos, whose import list asks — never a guess.
 */
export async function addVideosToProject(picked: PickedVideoFile[]): Promise<number> {
  const st = useAppStore.getState();
  const labels = st.labels;
  if (!labels) return 0;
  // A project opened View only gets no new videos.
  if (refuseEditIfViewOnly()) return 0;
  const { planHdf5QuickOpen } = await import("./openMedia");
  const { groupPickedMedia, addMediaGroupToLabels } = await import("./imageSequence");
  const added = [];
  // Several still images become ONE image-sequence video (imageSequence.ts).
  for (const group of await groupPickedMedia(picked)) {
    if (group.kind === "sequence") {
      const video = await addMediaGroupToLabels(labels, group);
      if (video) added.push(video);
      continue;
    }
    const pv = group.picked;
    let hdf5: Hdf5ImportOptions | undefined;
    if (isHdf5MovieName(pv.absPath ?? pv.file.name)) {
      const plan = planHdf5QuickOpen(await inspectRawMovieDatasets(pv.file, pv.absPath));
      if (plan.kind === "choose") {
        toast.info(`Add ${ellipsizeMiddle(basename(pv.absPath ?? pv.file.name))} from the Videos panel`, {
          description:
            "It holds several movies or its channel order is unclear. Use Videos ▸ Add Videos to choose.",
        });
        continue;
      }
      hdf5 = plan.options;
    }
    const video = await addVideoFileToLabels(labels, pv, undefined, hdf5);
    if (video) added.push(video);
  }
  if (added.length > 0) {
    labels.reindex();
    st.markChanged();
    st.bumpOverlayVersion();
    st.setVideo(added[0]);
    st.setFrameIdx(0);
  }
  return added.length;
}

async function promptAddVideos(
  videos: PickedVideoFile[],
  openPaths?: string[]
): Promise<void> {
  const first = videos[0];
  const name = ellipsizeMiddle(basename(first.absPath ?? first.file.name));
  const label = videos.length > 1 ? `these ${videos.length} files` : `"${name}"`;
  // Desktop drops carry paths, which a new window can open by itself
  // (`?openFile=`). A browser File can't be handed to another tab. A dropped
  // folder is handed over as the folder (`openPaths`), not its frames.
  const paths = openPaths ?? videos.map((v) => v.absPath).filter((p): p is string => !!p);
  const canOpenNewWindow =
    paths.length > 0 && (openPaths !== undefined || paths.length === videos.length);
  const choice = await choiceDialog({
    title: "Add video to project?",
    message: canOpenNewWindow
      ? `Add ${label} to the current project, or open ${videos.length > 1 ? "them" : "it"} on its own in a new window?`
      : `Add ${label} to the current project?`,
    options: [
      { key: "add", label: "Add to project", primary: true },
      ...(canOpenNewWindow ? [{ key: "newWindow", label: "Open in new window" }] : []),
    ],
  });
  if (choice === "add") {
    const n = await addVideosToProject(videos);
    if (n > 0) toast.success(`Added ${n} video${n > 1 ? "s" : ""}`);
  } else if (choice === "newWindow") {
    // Straight to a new window: routing could otherwise pick THIS window when
    // its project has never been saved (it registers no path), and load over it.
    const { openNewInstance } = await import("./newInstance");
    await openNewInstance({ files: paths });
  }
}

function rejectUnsupported(names: string[]): void {
  const shown = names.map((n) => ellipsizeMiddle(basename(n))).join(", ");
  toast(`Can't add ${shown} — drop a video (${supportedList()}) or a .slp file.`);
}

/** Toast when an unsupported file is dropped on the Welcome screen. */
export function rejectUnsupportedWelcomeDrop(names: string[]): void {
  if (names.length === 0) return;
  const shown = ellipsizeMiddle(basename(names[0]));
  toast(
    `Can't open "${shown}" — drop a .slp project or a supported video file.`,
  );
}

/** Desktop: route file PATHS dropped onto the window (from Tauri `onDragDropEvent`). */
export async function routeDroppedPaths(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const slp = paths.find((p) => p.toLowerCase().endsWith(".slp"));
  if (slp) {
    const { routeSlpDrop } = await import("./slpDrop");
    await routeSlpDrop(slp);
    return;
  }
  // A dropped folder opens the images directly inside it as one sequence:
  // mark it (trailing separator) so routing keeps it a single short target.
  const { markFolderPaths, isFolderTarget, listFolderImages } = await import("./imageSequence");
  const marked = await markFolderPaths(paths);
  const isMedia = (p: string) => isFolderTarget(p) || pickedFromPaths([p]).length > 0;
  const media = marked.filter(isMedia);
  if (!useAppStore.getState().projectLoaded) {
    if (media.length) {
      const others = marked.filter((p) => !isMedia(p));
      if (others.length) {
        toast(`Skipped ${others.map((p) => ellipsizeMiddle(basename(p))).join(", ")} (not a video or image).`);
      }
      // Through the window gate: a video already showing in another window is
      // focused; otherwise this (empty) window opens it.
      const { openOrFocusMediaPaths } = await import("./windowRouting");
      await openOrFocusMediaPaths(media);
      return;
    }
    rejectUnsupportedWelcomeDrop(paths);
    return;
  }
  const videos: PickedVideoFile[] = [];
  for (const p of media) {
    const files = isFolderTarget(p) ? (await listFolderImages(p)) ?? [] : [p];
    for (const picked of pickedFromPaths(files)) videos.push(picked);
  }
  if (videos.length) return promptAddVideos(videos, media);
  rejectUnsupported(paths);
}

/** Browser: route dropped `File`s (video-add / Welcome fallback; `.slp` is handled in App.tsx / WelcomeScreen). */
export async function routeDroppedFiles(files: File[]): Promise<void> {
  if (files.length === 0) return;
  const videos = pickedFromFiles(files);
  if (!useAppStore.getState().projectLoaded) {
    if (videos.length) {
      const { openMediaAsProject } = await import("./openMedia");
      // Pass everything: non-video files are named in a "skipped" toast.
      await openMediaAsProject(files);
      return;
    }
    rejectUnsupportedWelcomeDrop(files.map((f) => f.name));
    return;
  }
  if (videos.length) return promptAddVideos(videos);
  rejectUnsupported(files.map((f) => f.name));
}
