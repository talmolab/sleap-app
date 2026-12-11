/**
 * Several media files opened together: which become ONE image-sequence video
 * and which open as videos of their own.
 *
 * Rules (every entry point: Open Video…, the Welcome drop, a window drop, Add
 * Videos, the New Project dialog):
 *  - videos, raw HDF5 movies and multi-page TIFF stacks open individually;
 *  - one `.tif`/`.tiff` alone is a TIFF stack (every page a frame);
 *  - one PNG/JPEG/BMP alone is a 1-frame video;
 *  - two or more still images (PNG/JPEG/BMP and SINGLE-page TIFFs whose size
 *    matches the first one's) form one sequence, naturally sorted
 *    (`frame_2` before `frame_10`);
 *  - a single-page TIFF whose size differs from the sequence's opens alone;
 *  - images from different folders never share a sequence: each folder (and
 *    each parent folder of loose files) is grouped on its own
 *    ({@link mediaSourceKey}).
 *
 * A folder is listed (non-recursively) into its images, which then follow the
 * same rules — see {@link listFolderImages} and the browser drop helpers.
 */

import {
  BlobByteSource,
  RangeByteSource,
  TiffFile,
  type ByteSource,
} from "@talmolab/sleap-io.js";
import {
  addVideoFileToLabels,
  buildImageSequenceVideo,
  getBasename,
  isImportableMediaName,
  makeVideoRangeSource,
  type Hdf5ImportOptions,
  type PickedVideoFile,
} from "@/lib/resolveVideos";
import type { Labels, Video } from "@talmolab/sleap-io.js";
import {
  asFolderTarget,
  folderImageNames,
  isFolderTarget,
  isImageFrameName,
  isTiffName,
  naturalSort,
  parentDirOf,
} from "@/lib/mediaNames";
import { droppedFolderOf } from "@/lib/droppedFolders";
import type { FolderListing } from "@/lib/folderSummary";

export {
  IMAGE_FRAME_EXTS,
  asFolderTarget,
  folderImageNames,
  isFolderTarget,
  isImageFrameName,
  isTiffName,
  naturalCompare,
  naturalSort,
} from "@/lib/mediaNames";
export {
  expandDroppedFolders,
  pickBrowserImageFolder,
  takeDroppedFolders,
} from "@/lib/droppedFolders";
// ---------------------------------------------------------------------------
// Grouping (pure)

/** What a TIFF header says, for grouping. */
export interface TiffInfo {
  /** More than one page (a stack), or exactly one (a still image). */
  multiPage: boolean;
  width: number;
  height: number;
}

/** One input to {@link planMediaGroups}. */
export interface MediaGroupInput {
  name: string;
  /** For a TIFF: its header, if it was inspected (null/undefined = unknown). */
  tiff?: TiffInfo | null;
}

/** How a set of inputs opens: indices into the input list. */
export type MediaGroupPlan =
  | { kind: "single"; index: number }
  | { kind: "sequence"; indices: number[] };

/**
 * Group media inputs per the module rules. Groups come out in input order,
 * the sequence (if any) where its first image appeared; a sequence's indices
 * are in natural order of their names. Uninspected TIFFs are assumed to be
 * like the inspected ones (see {@link groupPickedMedia}'s sampling). Pure.
 */
export function planMediaGroups(items: readonly MediaGroupInput[]): MediaGroupPlan[] {
  const imageIdx = items
    .map((it, i) => (isImageFrameName(it.name) ? i : -1))
    .filter((i) => i >= 0);

  // Frames: still images, i.e. not multi-page TIFFs. An uninspected TIFF takes
  // the verdict of the inspected ones (a sampled folder of frames).
  const inspected = imageIdx.map((i) => items[i]!.tiff).filter((t): t is TiffInfo => !!t);
  const defaultMulti = inspected.length > 0 && inspected.every((t) => t.multiPage);
  const isFrame = (i: number): boolean => {
    const it = items[i]!;
    if (!isTiffName(it.name)) return true;
    return !(it.tiff ? it.tiff.multiPage : defaultMulti);
  };
  let frames = imageIdx.filter(isFrame);

  // A lone TIFF is a stack, never a 1-image "sequence".
  if (frames.length === 1 && imageIdx.length === 1) frames = [];

  // Size check: single-page TIFFs must match the first known frame size.
  const sized = frames.map((i) => items[i]!.tiff).find((t): t is TiffInfo => !!t);
  const misfit = new Set(
    sized
      ? frames.filter((i) => {
          const t = items[i]!.tiff;
          return !!t && (t.width !== sized.width || t.height !== sized.height);
        })
      : []
  );
  frames = frames.filter((i) => !misfit.has(i));

  const sequence =
    frames.length >= 2
      ? naturalSort(frames, (i) => items[i]!.name)
      : [];
  const inSequence = new Set(sequence);
  const plans: MediaGroupPlan[] = [];
  let placed = false;
  for (let i = 0; i < items.length; i++) {
    if (inSequence.has(i)) {
      if (!placed) plans.push({ kind: "sequence", indices: sequence });
      placed = true;
      continue;
    }
    plans.push({ kind: "single", index: i });
  }
  return plans;
}

// ---------------------------------------------------------------------------
// Grouping picked files (async: reads TIFF headers)

/** A group of picked files, ready to add. */
export type MediaGroup =
  | { kind: "single"; picked: PickedVideoFile }
  | { kind: "sequence"; items: PickedVideoFile[] };

/**
 * True when a TIFF's description says ImageJ stored several images in it.
 * ImageJ writes a large stack with a single page directory (page 0) followed by
 * the other images' pixels, so the directory count alone says "one page". Pure.
 */
export function isImageJStack(description: string | undefined): boolean {
  if (!description || !/^ImageJ=/m.test(description)) return false;
  return Number(/^images=(\d+)/m.exec(description)?.[1] ?? 1) > 1;
}

/** Read whether a TIFF has more than one page, and its size (header only). */
export async function inspectTiff(picked: PickedVideoFile): Promise<TiffInfo | null> {
  let source: ByteSource | null = null;
  try {
    source = picked.absPath
      ? new RangeByteSource(await makeVideoRangeSource(picked.absPath))
      : new BlobByteSource(picked.file);
    const tf = await TiffFile.open(source, { name: getBasename(picked.absPath ?? picked.file.name) });
    const page0 = await tf.page(0, true);
    if (!page0) return null;
    const multiPage = (await tf.hasPage(1)) || isImageJStack(page0.description);
    return { multiPage, width: page0.width, height: page0.height };
  } catch {
    return null; // unreadable: let the open itself report why
  } finally {
    try {
      source?.close();
    } catch {
      /* ignore */
    }
  }
}

/** Indices to inspect when there are many TIFFs: the ends and an even spread. */
export function tiffSampleIndices(n: number, max = 16): number[] {
  if (n <= max) return Array.from({ length: n }, (_, i) => i);
  const out = new Set<number>([0, n - 1]);
  const step = (n - 1) / (max - 1);
  for (let k = 1; k < max - 1; k++) out.add(Math.round(k * step));
  return [...out].sort((a, b) => a - b);
}

/** Injected seam (tests). */
export interface GroupMediaDeps {
  inspectTiff: typeof inspectTiff;
}

/**
 * The folder a picked file came from, as a grouping key: images with
 * different keys never form one sequence. Desktop: the file's parent folder.
 * Browser: the dropped/picked folder it was listed from (`droppedFolderOf`),
 * else its `webkitRelativePath` folder; loose browser files share one key.
 */
export function mediaSourceKey(p: PickedVideoFile): string {
  if (p.absPath) return `path:${parentDirOf(p.absPath)}`;
  const folder = droppedFolderOf(p.file);
  if (folder !== undefined) return `folder:${folder}`;
  const rel = p.file.webkitRelativePath;
  if (rel) return `rel:${parentDirOf(rel)}`;
  return "loose";
}

/**
 * Group picked files ({@link planMediaGroups}), each source folder on its own
 * ({@link mediaSourceKey}), so two folders opened or dropped together become
 * two sequences rather than one with their frames interleaved. Groups come out
 * in input order. When several TIFFs of one folder are grouped, their headers
 * decide stack vs. frame: all of them up to 16, a spread of 16 beyond that (a
 * folder of thousands of frames isn't read 1000 times). A lone TIFF is never
 * inspected (it is a stack either way).
 */
export async function groupPickedMedia(
  picked: readonly PickedVideoFile[],
  deps: Partial<GroupMediaDeps> = {}
): Promise<MediaGroup[]> {
  const inspect = deps.inspectTiff ?? inspectTiff;
  const parts = new Map<string, number[]>();
  picked.forEach((p, i) => {
    const key = mediaSourceKey(p);
    const part = parts.get(key);
    if (part) part.push(i);
    else parts.set(key, [i]);
  });
  const placed: { at: number; group: MediaGroup }[] = [];
  for (const indices of parts.values()) {
    for (const { members, group } of await groupOneSource(indices.map((i) => picked[i]!), inspect)) {
      // A group sits where its first file appeared in the input (a loop, not
      // Math.min(...): a folder can hold more frames than a call has arguments).
      let at = Infinity;
      for (const m of members) at = Math.min(at, indices[m]!);
      placed.push({ at, group });
    }
  }
  return placed.sort((a, b) => a.at - b.at).map((p) => p.group);
}

/** {@link groupPickedMedia} for the files of one source folder. */
async function groupOneSource(
  picked: readonly PickedVideoFile[],
  inspect: typeof inspectTiff
): Promise<{ members: number[]; group: MediaGroup }[]> {
  const name = (p: PickedVideoFile) => p.absPath ?? p.file.name;
  const tiffIdx = picked.map((p, i) => (isTiffName(name(p)) ? i : -1)).filter((i) => i >= 0);
  const imageCount = picked.filter((p) => isImageFrameName(name(p))).length;
  const info = new Map<number, TiffInfo | null>();
  if (tiffIdx.length > 0 && imageCount > 1) {
    for (const k of tiffSampleIndices(tiffIdx.length)) {
      const i = tiffIdx[k]!;
      info.set(i, await inspect(picked[i]!));
    }
  }
  const plans = planMediaGroups(
    picked.map((p, i) => ({ name: name(p), tiff: info.get(i) ?? null }))
  );
  return plans.map((plan) =>
    plan.kind === "single"
      ? { members: [plan.index], group: { kind: "single", picked: picked[plan.index]! } }
      : {
          members: plan.indices,
          group: { kind: "sequence", items: plan.indices.map((i) => picked[i]!) },
        }
  );
}

/** Display name of a group: its first file's name ("+ N images" for a sequence). */
export function mediaGroupName(group: MediaGroup): string {
  if (group.kind === "single") return getBasename(group.picked.absPath ?? group.picked.file.name);
  const first = group.items[0]!;
  const base = getBasename(first.absPath ?? first.file.name);
  return group.items.length > 1 ? `${base} + ${group.items.length - 1} ${group.items.length > 2 ? "images" : "image"}` : base;
}

/** Injected seam (tests). */
export interface AddMediaGroupDeps {
  addVideo: typeof addVideoFileToLabels;
  buildSequence: typeof buildImageSequenceVideo;
}

/**
 * Add one group to `labels` (NO reindex — callers batch one). A single file
 * goes through the standalone-video path; a sequence becomes one ImageVideo.
 * Returns the Video, or null if it failed (already toasted).
 */
export async function addMediaGroupToLabels(
  labels: Labels,
  group: MediaGroup,
  grayscale?: boolean | null,
  hdf5?: Hdf5ImportOptions,
  deps: Partial<AddMediaGroupDeps> = {}
): Promise<Video | null> {
  if (group.kind === "single") {
    const add = deps.addVideo ?? addVideoFileToLabels;
    return add(labels, group.picked, grayscale, hdf5);
  }
  const build = deps.buildSequence ?? buildImageSequenceVideo;
  const video = await build(group.items, grayscale);
  if (!video) return null;
  labels.addVideo(video);
  return video;
}

// ---------------------------------------------------------------------------

/**
 * Desktop: a folder's images (non-recursive) as absolute paths in natural
 * order, plus what it leaves out, from one native directory read
 * (`list_image_files`). Null when the path is not a folder (or outside a Tauri
 * runtime).
 */
export async function listFolderMedia(dir: string): Promise<FolderListing | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const { sleapCmd } = await import("./sleapPlugin");
    const listing = await invoke<FolderListing | null>(sleapCmd("list_image_files"), {
      path: dir.replace(/[\\/]+$/, "") || dir,
    });
    return listing ? { ...listing, images: folderImageNames(listing.images) } : null;
  } catch {
    return null;
  }
}

/** Desktop: just a folder's images (see {@link listFolderMedia}). */
export async function listFolderImages(dir: string): Promise<string[] | null> {
  return (await listFolderMedia(dir))?.images ?? null;
}

/**
 * Desktop: rewrite dropped paths so folders carry the folder marker
 * ({@link asFolderTarget}); files pass through. Media files and `.slp`
 * projects are never probed (they are files by name).
 */
export async function markFolderPaths(
  paths: readonly string[],
  isDir: (p: string) => Promise<boolean> = async (p) => (await listFolderImages(p)) !== null
): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    const probe =
      !isFolderTarget(p) &&
      !isImportableMediaName(p) &&
      !p.toLowerCase().endsWith(".slp");
    out.push(probe && (await isDir(p)) ? asFolderTarget(p) : p);
  }
  return out;
}

