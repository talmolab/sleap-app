/**
 * File-name rules for media opened together: which names are still images
 * (sequence frames), natural ("human") sort order, and the folder-target
 * convention. Pure and dependency-free, so drop handlers can import it
 * without pulling in the video stack.
 */

/** Last path segment (handles both `/` and `\`). */
function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

/**
 * `name` without its `?query` / `#fragment` when it is a URL. A local path is
 * returned whole: `#` and `?` are ordinary characters there (`run #2/clip.mp4`).
 * Pure.
 */
export function withoutUrlQuery(name: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(name) ? (name.split(/[?#]/)[0] ?? name) : name;
}

/** Still-image extensions that can be frames of an image sequence. */
export const IMAGE_FRAME_EXTS: readonly string[] = ["png", "jpg", "jpeg", "bmp", "tif", "tiff"];

function extOf(name: string): string {
  const base = basename(name);
  const i = base.lastIndexOf(".");
  return i >= 0 ? base.slice(i + 1).toLowerCase() : "";
}

/** True for a still image that can be a sequence frame (incl. TIFF). Pure. */
export function isImageFrameName(name: string): boolean {
  return IMAGE_FRAME_EXTS.includes(extOf(name));
}

/** True for a `.tif`/`.tiff` name. Pure. */
export function isTiffName(name: string): boolean {
  const e = extOf(name);
  return e === "tif" || e === "tiff";
}

/**
 * Extensions of real container videos: the `mp4box`, `mediabunny` and `avi`
 * kinds of `backendKindForFilename` (a unit test keeps the two in step).
 */
export const CONTAINER_VIDEO_EXTS: readonly string[] = [
  "mp4", "m4v", "webm", "mkv", "mov", "ogg", "ogv", "ts", "avi", "wmv", "mpeg", "mpg",
];

/**
 * True for a real container video (MP4, MOV, AVI, ...): something ffmpeg reads
 * frame by frame. False for TIFF stacks (ffmpeg decodes only their first page),
 * still images, Norpix `.seq`, HDF5 movies and names without an extension, so
 * anything that hands a file to the ffmpeg/ffprobe sidecars can ask first. Pure.
 */
export function isContainerVideoName(name: string): boolean {
  return CONTAINER_VIDEO_EXTS.includes(extOf(withoutUrlQuery(name)));
}

// ---------------------------------------------------------------------------
// Natural sort (pure)

const CHUNK = /(\d+)|(\D+)/g;

/**
 * Compare two names the way a person reads numbered frames: digit runs compare
 * by value (`frame_2` < `frame_10`), text case-insensitively; ties fall back to
 * the plain string so the order is total. Compares basenames, so folders don't
 * interfere. Pure.
 */
export function naturalCompare(a: string, b: string): number {
  const x = basename(a).toLowerCase().match(CHUNK) ?? [];
  const y = basename(b).toLowerCase().match(CHUNK) ?? [];
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const p = x[i]!;
    const q = y[i]!;
    if (p === q) continue;
    const pn = /^\d/.test(p);
    const qn = /^\d/.test(q);
    if (pn && qn) {
      const d = Number(p) - Number(q);
      if (d !== 0) return d < 0 ? -1 : 1;
      // Same value, different zero padding: shorter first ("1" < "01").
      if (p.length !== q.length) return p.length - q.length;
      continue;
    }
    return p < q ? -1 : 1;
  }
  if (x.length !== y.length) return x.length - y.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A copy of `names` in natural order ({@link naturalCompare}). Pure. */
export function naturalSort<T>(items: readonly T[], key: (t: T) => string): T[] {
  return [...items].sort((a, b) => naturalCompare(key(a), key(b)));
}


// Folders

/**
 * A folder marker for open routing: a path ending in a separator names a
 * folder whose images open as one sequence (`openMediaAsProject` expands it).
 * Desktop drops normalize detected directories to this form. Pure.
 */
export function isFolderTarget(path: string): boolean {
  return /[\\/]$/.test(path) && path.replace(/[\\/]+$/, "") !== "";
}

/** `path` with exactly one trailing separator (its own style). Pure. */
export function asFolderTarget(path: string): string {
  const sep = path.includes("\\") ? "\\" : "/";
  return path.replace(/[\\/]+$/, "") + sep;
}

/**
 * True for a hidden file: a name starting with `.`, e.g. a macOS AppleDouble
 * stub (`._frame_001.png`, which holds no image) or `.DS_Store`. Never a
 * frame: such a stub sorts first and would become frame 0. Pure.
 */
export function isHiddenName(name: string): boolean {
  return basename(name).startsWith(".");
}

/**
 * The image files directly inside a folder, naturally sorted — the frames a
 * dropped/picked folder opens as. `entries` are the folder's file names (or
 * full paths); non-images and hidden files ({@link isHiddenName}) are
 * dropped. Pure.
 */
export function folderImageNames(entries: readonly string[]): string[] {
  return naturalSort(
    entries.filter((e) => isImageFrameName(e) && !isHiddenName(e)),
    (e) => e
  );
}

/**
 * The folder part of a path (`/` and `\` both separate; normalized to `/`),
 * or "" for a bare name. Images from different folders never form one
 * sequence. Pure.
 */
export function parentDirOf(path: string): string {
  const norm = path.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i >= 0 ? norm.slice(0, i) : "";
}
