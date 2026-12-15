/**
 * Categories and instances for mask labeling: pick a category ("mouse"), then
 * each new mask is the next instance of it on the frame ("mouse 1",
 * "mouse 2"). Instance numbers are per frame; they don't say which animal is
 * which across frames (that would be identity tracking).
 */
import { Category, type Labels, type SegmentationMask } from "@talmolab/sleap-io.js";

/**
 * Category names to offer: the project's category list, then any category
 * the given masks use that the list lacks. Unique, in that order, no blanks.
 */
export function categoryNames(labels: Labels | null, masks: readonly SegmentationMask[] = []): string[] {
  const out: string[] = [];
  const add = (name: string | undefined) => {
    const n = (name ?? "").trim();
    if (n && !out.includes(n)) out.push(n);
  };
  for (const c of labels?.categories ?? []) add(c.name);
  for (const m of masks) add(m.category);
  return out;
}

/**
 * The name for a new mask of `category` among `masks` (one frame's): the
 * category and the next number after the highest "<category> N" already
 * there, e.g. "mouse 3". Empty when there's no category.
 */
export function nextInstanceName(masks: readonly SegmentationMask[], category: string): string {
  const cat = category.trim();
  if (!cat) return "";
  const prefix = `${cat} `;
  let max = 0;
  for (const m of masks) {
    if (!m.name?.startsWith(prefix)) continue;
    const n = Number(m.name.slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${cat} ${max + 1}`;
}

/**
 * Add `name` to the project's category list (sleap-io's `Labels.categories`,
 * saved with the project). Returns false when it's blank or already listed
 * (names compare without case).
 */
export function addCategory(labels: Labels, name: string): boolean {
  const n = name.trim();
  if (!n) return false;
  if (labels.categories.some((c) => c.name.toLowerCase() === n.toLowerCase())) return false;
  labels.categories.push(new Category({ name: n }));
  return true;
}

/** Whether `name` is an automatic instance name of `category` ("mouse 2"), or blank. */
export function isInstanceName(name: string, category: string): boolean {
  const n = name.trim();
  if (!n) return true;
  const cat = category.trim();
  if (!cat || !n.startsWith(`${cat} `)) return false;
  const num = Number(n.slice(cat.length + 1));
  return Number.isInteger(num) && num > 0;
}
