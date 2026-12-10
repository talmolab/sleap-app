/**
 * What a dropped image folder will add, in words, for the preview before
 * anything is added: how many images, and what is left out (other files by
 * name, subfolders by count). Never lists the images themselves. Pure.
 */

/** A folder's directory read (native `list_image_files`). */
export interface FolderListing {
  /** Image files directly inside, absolute paths, naturally sorted. */
  images: string[];
  /** The first few other visible files' names. */
  skipped: string[];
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
 * "Skipped 3 files (notes.txt, a.yaml, b.json) and 2 subfolders".
 */
export function skippedText(
  listing: Pick<FolderListing, "skipped" | "skippedCount" | "subfolderCount">
): string {
  const parts: string[] = [];
  if (listing.skippedCount > 0) {
    const more = listing.skippedCount - listing.skipped.length;
    const names = listing.skipped.join(", ") + (more > 0 ? `, +${more.toLocaleString("en-US")} more` : "");
    parts.push(`${plural(listing.skippedCount, "file")} (${names})`);
  }
  if (listing.subfolderCount > 0) parts.push(plural(listing.subfolderCount, "subfolder"));
  return parts.length ? `Skipped ${parts.join(" and ")}` : "";
}

/** One line per folder: "frames/: 1,240 images. Skipped 3 files (…)". */
export function folderPreviewLine(path: string, listing: FolderListing): string {
  const skipped = skippedText(listing);
  return `${folderLabel(path)}: ${imageCountText(listing.images.length)}${skipped ? `. ${skipped}` : ""}`;
}

/** "No images in frames/" (plus what it does hold), for a folder with none. */
export function noImagesText(path: string, listing: FolderListing | null): string {
  const skipped = listing ? skippedText(listing) : "";
  return `No images in ${folderLabel(path)}${skipped ? ` (${skipped.replace(/^Skipped /, "only ")})` : ""}`;
}
