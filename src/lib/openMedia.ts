/**
 * Open bare media — a video with no `.slp` — straight into the viewer.
 *
 * The viewer only needs a `Labels` in the store, so opening a video builds the
 * same blank project File ▸ New Project does (one empty skeleton), adds each
 * file through the standalone-video path every other import uses
 * ({@link addVideoFileToLabels}: the frame probe, the desktop transcode prompt
 * for legacy codecs, the off-main decode upgrade, the codec-aware error
 * toasts), and lands on frame 0.
 *
 * The project is NOT marked changed: someone who only looked gets no "unsaved
 * changes" prompt, no autosave draft and no "Restore unsaved work" card next
 * launch. The first real edit dirties it exactly as in any other project, and
 * Save As writes the video(s) into the `.slp` like a New Project's.
 *
 * Every entry point (File ▸ Open Video…, the Welcome screen's Open Video and
 * drop, window drop, CLI argument / Open With / `?openFile=` / `load-file`)
 * routes by extension with {@link classifyOpenTarget} BEFORE anything reads the
 * file, so a video never reaches the `.slp` reader.
 */

import { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { seedNewProjectWithVideos } from "@/stores/newProjectSeedStore";
import { toast } from "@/lib/notify";
import { ellipsizeMiddle } from "@/lib/ellipsize";
import { askDiscardUnsavedWork, type RemoveDiscardedDraft } from "@/lib/unsavedGuard";
import {
  addMediaGroupToLabels,
  groupPickedMedia,
  isFolderTarget,
  listFolderImages,
  mediaGroupName,
  pickBrowserImageFolder,
  type MediaGroup,
} from "@/lib/imageSequence";
import {
  addVideoFileToLabels,
  buildImageSequenceVideo,
  getBasename,
  isHdf5MovieName,
  isImportableMediaName,
  pickVideoFiles,
  SUPPORTED_VIDEO_EXTS,
  HDF5_MOVIE_IMPORT_EXTS,
  type Hdf5ImportOptions,
  type PickedVideoFile,
} from "@/lib/resolveVideos";
import {
  inspectRawMovieDatasets,
  type RawMovieDataset,
} from "@/lib/hdf5VideoSource";
import type { Hdf5InputFormat } from "@/lib/rawHdf5Video";
import { discardVideo } from "@/lib/videoBackendPool";

// ---------------------------------------------------------------------------
// Routing (pure)

/** What opening a file by name should do. */
export type OpenTargetKind = "slp" | "media" | "unsupported";

/**
 * Classify a file name or path for opening, by extension only (nothing is
 * read): `.slp` (incl. `.pkg.slp`) → the project loader; a video or raw HDF5
 * movie ({@link isImportableMediaName}) → {@link openMediaAsProject};
 * anything else → unsupported. Pure.
 */
export function classifyOpenTarget(name: string): OpenTargetKind {
  // A folder target (trailing separator): its images open as one sequence.
  if (isFolderTarget(name)) return "media";
  const base = getBasename(name).trim().toLowerCase();
  if (base.endsWith(".slp")) return "slp";
  if (isImportableMediaName(base)) return "media";
  return "unsupported";
}

/** True when `name` should open as media rather than as a project. Pure. */
export function isMediaOpenTarget(name: string): boolean {
  return classifyOpenTarget(name) === "media";
}

/** Every extension the open-media path accepts (videos + raw HDF5 movies). */
export const MEDIA_OPEN_EXTS: readonly string[] = [
  ...SUPPORTED_VIDEO_EXTS,
  ...HDF5_MOVIE_IMPORT_EXTS,
];

// ---------------------------------------------------------------------------
// HDF5 movies (pure)

const CHANNEL_COUNTS = new Set([1, 3, 4]);

/**
 * The pixel layout a raw rank-4 movie's STORED shape implies, or null when it
 * can't be told: channels_last stores `[frames, H, W, C]`, channels_first
 * `[frames, C, W, H]` (Python sleap-io's layout). Only one end holding a
 * plausible channel count (1, 3 or 4) is unambiguous — e.g. `[2, 64, 96, 3]`
 * is channels_last and `[2, 3, 64, 96]` channels_first, while `[9, 3, 64, 3]`
 * or `[9, 64, 96, 48]` are not. Pure.
 */
export function inferHdf5InputFormat(
  stored: readonly number[]
): Hdf5InputFormat | null {
  if (stored.length !== 4) return null;
  const lastOk = CHANNEL_COUNTS.has(stored[3]!);
  const firstOk = CHANNEL_COUNTS.has(stored[1]!);
  if (lastOk && !firstOk) return "channels_last";
  if (firstOk && !lastOk) return "channels_first";
  return null;
}

/** What {@link planHdf5QuickOpen} decided for one HDF5 file. */
export type Hdf5QuickOpenPlan =
  | { kind: "auto"; options?: Hdf5ImportOptions }
  | { kind: "choose"; reason: "several-datasets" | "unclear-layout" };

/**
 * How to quick-open one `.h5`/`.hdf5` file, given its rank-4 datasets:
 *  - none → `auto` with no options: not a raw movie (e.g. a SLEAP package),
 *    so the standalone-video path auto-detects its embedded-image dataset (and
 *    asks which one when it holds several) or explains it holds no video;
 *  - exactly one with an unambiguous layout → `auto` with that dataset and
 *    layout;
 *  - several, or a layout that can't be told → `choose`: hand the file to the
 *    New Project dialog's dataset + channel-order chooser rather than guess.
 * Pure.
 */
export function planHdf5QuickOpen(
  datasets: readonly RawMovieDataset[]
): Hdf5QuickOpenPlan {
  if (datasets.length === 0) return { kind: "auto" };
  if (datasets.length > 1) return { kind: "choose", reason: "several-datasets" };
  const only = datasets[0]!;
  const inputFormat = inferHdf5InputFormat(only.shape);
  if (!inputFormat) return { kind: "choose", reason: "unclear-layout" };
  return { kind: "auto", options: { dataset: only.dataset, inputFormat } };
}

// ---------------------------------------------------------------------------
// Inputs + labels (pure)

/** A file to open: a desktop path, a browser File, or an already-picked file. */
export type MediaInput = string | File | PickedVideoFile;

/**
 * Normalize paths / Files / picked files into PickedVideoFiles. A desktop path
 * becomes a by-path entry (an empty placeholder File carrying the name — the
 * backend opens by path, so no bytes are read here), as `pickedFromPaths`
 * does. Pure.
 */
export function toPickedMedia(items: readonly MediaInput[]): PickedVideoFile[] {
  return items.map((item) => {
    if (typeof item === "string") {
      return { file: new File([], getBasename(item)), absPath: item };
    }
    if (item instanceof File) return { file: item, absPath: null };
    return item;
  });
}

/** Display name of a picked file (its own name, never the folder). */
function pickedName(p: PickedVideoFile): string {
  return getBasename(p.absPath ?? p.file.name);
}

/** The blank project a quick open fills: one empty skeleton, no videos yet. */
export function blankMediaLabels(): Labels {
  return new Labels({ skeletons: [new Skeleton({ nodes: [], name: "skeleton" })] });
}

// ---------------------------------------------------------------------------
// Opening

/** How a call to {@link openMediaAsProject} ended. */
export type OpenMediaOutcome =
  /** At least one video opened; the viewer shows the new project. */
  | "opened"
  /** Every file failed to open (each already explained); nothing changed. */
  | "failed"
  /** The user kept their unsaved work; nothing changed. */
  | "cancelled"
  /** An HDF5 movie needs a dataset/layout choice: the New Project dialog has it. */
  | "chooser"
  /** Nothing in the input was media; nothing changed. */
  | "nothing";

export interface OpenMediaResult {
  outcome: OpenMediaOutcome;
  /** Names of the videos now open. */
  opened: string[];
  /** Names of media files that could not be opened. */
  failed: string[];
  /** Names of non-media files in the input, left out. */
  skipped: string[];
}

/** Injected seams (tests); default to the real implementations. */
export interface OpenMediaDeps {
  addVideo: typeof addVideoFileToLabels;
  inspectHdf5: typeof inspectRawMovieDatasets;
  /**
   * The unsaved-work prompt: falsy to keep the current project; otherwise
   * true, or a function that removes the discarded project's draft, called
   * only once the new project has replaced it ({@link askDiscardUnsavedWork}).
   */
  confirmDiscard: (verb: string) => Promise<boolean | RemoveDiscardedDraft | null>;
  /** List a folder target's images (desktop); null when it isn't a folder. */
  listFolder: (dir: string) => Promise<string[] | null>;
  /** Group the picked media (images → one sequence). */
  groupMedia: (picked: PickedVideoFile[]) => Promise<MediaGroup[]>;
  /** Build an image-sequence video. */
  buildSequence: typeof buildImageSequenceVideo;
}

const defaultDeps: OpenMediaDeps = {
  addVideo: addVideoFileToLabels,
  inspectHdf5: inspectRawMovieDatasets,
  confirmDiscard: askDiscardUnsavedWork,
  listFolder: listFolderImages,
  groupMedia: (picked) => groupPickedMedia(picked),
  buildSequence: buildImageSequenceVideo,
};

function listNames(names: string[], max = 3): string {
  const shown = names.slice(0, max).map((n) => ellipsizeMiddle(n));
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
}

/**
 * Open one or more media files as a new, blank, untitled project and show the
 * first one at frame 0. Works for desktop paths and browser Files alike.
 *
 * - Non-media inputs are left out (and named in a toast). With no media at all
 *   this toasts and returns `"nothing"` without touching the current project.
 * - A `.h5`/`.hdf5` movie is inspected first ({@link planHdf5QuickOpen}); if
 *   any needs a dataset/channel-order choice, ALL the files go to the New
 *   Project dialog's chooser instead (`"chooser"`), so they still end up in
 *   one project.
 * - The current project's unsaved work is protected by the usual discard
 *   prompt (`"cancelled"` if the user keeps it). Its labels draft is removed
 *   only once the new project has replaced it: when every file fails, the
 *   old project stays open with its draft (crash recovery, autosave) intact.
 * - Each file goes through the standalone-video path, which toasts its own
 *   failure (unsupported codec, decode error) or the desktop transcode prompt.
 *   Partial failure opens what worked and names what didn't; total failure
 *   leaves the current screen (Welcome) as it was.
 * - Success calls `setLabels(labels, undefined)` WITHOUT `markChanged()` /
 *   `dirtyFrameTracker.markStructural()`: the project is clean until the first
 *   edit. (The first autosave after that edit writes a full base anyway — no
 *   base exists for a new draft — so the structural mark isn't needed for the
 *   draft, and Save As serializes the whole `Labels`, videos included.)
 */
export async function openMediaAsProject(
  items: readonly MediaInput[],
  deps: Partial<OpenMediaDeps> = {}
): Promise<OpenMediaResult> {
  const { addVideo, inspectHdf5, confirmDiscard, listFolder, groupMedia, buildSequence } = {
    ...defaultDeps,
    ...deps,
  };
  // A folder (desktop: a path with a trailing separator, see
  // `isFolderTarget`) opens as the images directly inside it.
  const expanded: MediaInput[] = [];
  const folderOf = new Map<string, string>();
  const emptyFolders: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && isFolderTarget(item)) {
      const images = (await listFolder(item)) ?? [];
      if (images.length === 0) emptyFolders.push(getBasename(item.replace(/[\\/]+$/, "")));
      if (images[0]) folderOf.set(images[0], item.replace(/[\\/]+$/, ""));
      // A loop: a folder can hold more frames than a call has arguments.
      for (const image of images) expanded.push(image);
    } else {
      expanded.push(item);
    }
  }
  const all = toPickedMedia(expanded);
  const isMedia = (p: PickedVideoFile) => isImportableMediaName(pickedName(p));
  const media = all.filter(isMedia);
  const skipped = [
    ...all.filter((p) => !isMedia(p)).map(pickedName),
    ...emptyFolders.map((f) => `${f} (no images)`),
  ];
  const result = (outcome: OpenMediaOutcome, opened: string[] = [], failed: string[] = []) =>
    ({ outcome, opened, failed, skipped });

  if (media.length === 0) {
    if (skipped.length > 0) {
      toast.error(`Can't open ${listNames(skipped)}`, {
        description: "Open a .slp project or a supported video file.",
      });
    }
    return result("nothing");
  }

  // Settle every HDF5 movie's dataset + layout BEFORE the discard prompt, so a
  // file that needs the chooser doesn't ask twice (the dialog asks on Create).
  const hdf5Options = new Map<PickedVideoFile, Hdf5ImportOptions | undefined>();
  for (const p of media) {
    if (!isHdf5MovieName(pickedName(p))) continue;
    const plan = planHdf5QuickOpen(await inspectHdf5(p.file, p.absPath));
    if (plan.kind === "choose") {
      seedNewProjectWithVideos(media);
      useAppStore.getState().setNewProjectDialogOpen(true);
      toast.info(`Choose how to read ${ellipsizeMiddle(pickedName(p))}`, {
        description:
          plan.reason === "several-datasets"
            ? "It holds several movies. Pick the dataset (and channel order), then Create Project."
            : "Its channel order can't be told from its shape. Pick channels first or last, then Create Project.",
      });
      return result("chooser");
    }
    hdf5Options.set(p, plan.options);
  }

  const discard = await confirmDiscard("Opening a video");
  if (!discard) return result("cancelled");

  const store = useAppStore.getState();
  // Several still images become ONE image-sequence video; videos, HDF5 movies
  // and TIFF stacks open one each (see imageSequence.ts).
  const groups = await groupMedia(media);
  const labels = blankMediaLabels();
  const opened: string[] = [];
  const failed: string[] = [];
  let first: { group: MediaGroup; name: string } | null = null;
  try {
    for (const group of groups) {
      const name = mediaGroupName(group);
      store.setLoading(true, `Opening ${name}...`);
      const video = await addMediaGroupToLabels(
        labels,
        group,
        undefined,
        group.kind === "single" ? hdf5Options.get(group.picked) : undefined,
        { addVideo, buildSequence }
      );
      if (video) {
        opened.push(name);
        first ??= { group, name };
      } else {
        failed.push(name);
      }
    }
  } catch (err) {
    // The new project never opens: neither do the videos read for it.
    for (const video of labels.videos) discardVideo(video);
    throw err;
  } finally {
    store.setLoading(false);
  }

  if (!first) {
    // Each file already explained itself (or the user declined a transcode);
    // for a batch, say plainly that nothing opened.
    if (groups.length > 1) {
      toast.error(`Couldn't open any of the ${groups.length} videos`, {
        description: listNames(failed),
      });
    }
    return result("failed", opened, failed);
  }

  labels.reindex();
  store.setLabels(labels, undefined);
  // The old project is gone now: its draft can go too.
  if (typeof discard === "function") discard();
  const firstPicked =
    first.group.kind === "single" ? first.group.picked : first.group.items[0]!;
  useAppStore.setState({
    quickOpenMedia: {
      name: first.name,
      count: opened.length,
      // A folder registers as the folder, so dropping it again focuses this window.
      path: firstPicked.absPath
        ? folderOf.get(firstPicked.absPath) ?? firstPicked.absPath
        : null,
    },
  });

  if (failed.length > 0) {
    toast.warning(`Opened ${opened.length} of ${groups.length} videos`, {
      description: `Couldn't open ${listNames(failed)}.`,
    });
  }
  if (skipped.length > 0) {
    toast(`Skipped ${listNames(skipped)} (not a video or image).`);
  }
  return result("opened", opened, failed);
}

/**
 * File ▸ Open Video… / the Welcome screen's Open Video: pick one or more media
 * files (videos + raw HDF5 movies, multi-select) and open them as one untitled
 * project. Desktop routes the pick through the window gate (focus a window
 * already showing that video, load into this window if it's empty, otherwise
 * a new window) so a loaded project is never clobbered; the browser opens in
 * this tab behind the usual discard prompt, like Open Project.
 */
export async function pickAndOpenMedia(): Promise<OpenMediaResult | null> {
  const picked = await pickVideoFiles();
  if (picked.length === 0) return null;
  const paths = picked.map((p) => p.absPath).filter((p): p is string => !!p);
  if (paths.length === picked.length) {
    const { openOrFocusMediaPaths } = await import("@/lib/windowRouting");
    await openOrFocusMediaPaths(paths);
    return null;
  }
  return openMediaAsProject(picked);
}

/**
 * File ▸ Open Image Folder…: pick a folder and open the images directly inside
 * it (PNG/JPEG/BMP/TIFF, naturally sorted) as ONE image-sequence video in a new
 * untitled project. Desktop uses the native folder dialog and the window gate,
 * like Open Video…; the browser uses the File System Access folder picker
 * (Chromium) and opens in this tab.
 */
export async function pickAndOpenImageFolder(): Promise<OpenMediaResult | null> {
  const { getPlatform } = await import("@/platform");
  const platform = await getPlatform();
  if (platform.isTauri) {
    const dir = await platform.showOpenDialog({ directory: true });
    if (typeof dir !== "string" || !dir) return null;
    const { asFolderTarget } = await import("@/lib/imageSequence");
    const { openOrFocusMediaPaths } = await import("@/lib/windowRouting");
    await openOrFocusMediaPaths([asFolderTarget(dir)]);
    return null;
  }
  if (typeof window === "undefined" || !("showDirectoryPicker" in window)) {
    toast.info("This browser can't open folders", {
      description: "Use Open Video… and select all the images instead (or drop the folder).",
    });
    return null;
  }
  const files = await pickBrowserImageFolder();
  if (!files) return null;
  if (files.length === 0) {
    toast.error("No images in that folder", {
      description: "A folder opens the PNG, JPEG, BMP or TIFF files directly inside it.",
    });
    return null;
  }
  return openMediaAsProject(files);
}
