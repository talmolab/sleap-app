/**
 * What a drag can be used for, decided from the dragged paths' NAMES alone so
 * it costs nothing while the pointer moves (no disk or network reads; a folder
 * on a network drive is only read once it is dropped). The drop itself still
 * checks for real: a folder is listed then, and one without images says so.
 *
 * A name with no extension may be a folder (`frames`, `session_01`). A folder
 * with a dot in its name (`250101_120000.centered_instance`, typical of
 * trained model folders) is not treated as one here: the window catcher stays
 * hidden for it, though dropping it still works.
 */
import { isImportableMediaName } from "@/lib/resolveVideos";

function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/** A name with no extension: possibly a folder (of images, say). */
export function mayBeFolder(path: string): boolean {
  return /[\\/]$/.test(path) || !baseName(path).includes(".");
}

/** A SLEAP project or package (`.slp`, `.pkg.slp`). */
export function isSlpPath(path: string): boolean {
  return path.toLowerCase().endsWith(".slp");
}

/** A video, image, TIFF stack or raw HDF5 movie, by name. */
export function isMediaPath(path: string): boolean {
  return isImportableMediaName(path);
}

/** The whole-window catcher takes `.slp` projects, media and image folders. */
export function windowAcceptsPaths(paths: readonly string[]): boolean {
  return paths.some((p) => isSlpPath(p) || isMediaPath(p) || mayBeFolder(p));
}

/** The Videos box takes media and image folders (never a `.slp`). */
export function videoBoxAcceptsPaths(paths: readonly string[]): boolean {
  return paths.some((p) => isMediaPath(p) || mayBeFolder(p));
}

/** The element under a drop/drag point, if it is (inside) a drop box. */
export function dropBoxAt(x: number, y: number): Element | null {
  if (typeof document === "undefined") return null;
  return document.elementFromPoint(x, y)?.closest("[data-file-dropzone]") ?? null;
}
