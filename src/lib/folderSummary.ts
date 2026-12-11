/**
 * What a dropped image folder will add, in words, for the preview before
 * anything is added: how many images, and how many other files and
 * subfolders are left out. Counts only, never names: a list gets long. Pure.
 */

/** A folder's directory read (native `list_image_files`). */
export interface FolderListing {
  /** Image files directly inside, absolute paths, naturally sorted. */
  images: string[];
  /** How many visible non-image files there were in all. */
  skippedCount: number;
  /** Subfolders, never looked inside. */
  subfolderCount: number;
}

/** A folder path's own name with a trailing `/` (`/data/frames/` → `frames/`). */
export function folderLabel(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return `${parts[parts.length - 1] || trimmed}/`;
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** "1,240 images". */
export function imageCountText(count: number): string {
  return plural(count, "image");
}

/**
 * What the folder leaves out, or "" when nothing:
 * "Skipped 3 files and 2 subfolders".
 */
export function skippedText(
  listing: Pick<FolderListing, "skippedCount" | "subfolderCount">
): string {
  const parts: string[] = [];
  if (listing.skippedCount > 0) parts.push(plural(listing.skippedCount, "file"));
  if (listing.subfolderCount > 0) parts.push(plural(listing.subfolderCount, "subfolder"));
  return parts.length ? `Skipped ${parts.join(" and ")}` : "";
}

/** One line per folder: "frames/: 1,240 images. Skipped 3 files (…)". */
export function folderPreviewLine(path: string, listing: FolderListing): string {
  const skipped = skippedText(listing);
  return `${folderLabel(path)}: ${imageCountText(listing.images.length)}${skipped ? `. ${skipped}` : ""}`;
}

/** "No images in frames/ (only 2 files)", for a folder with none. */
export function noImagesText(path: string, listing: FolderListing | null): string {
  const skipped = listing ? skippedText(listing) : "";
  return `No images in ${folderLabel(path)}${skipped ? ` (${skipped.replace(/^Skipped /, "only ")})` : ""}`;
}
