/**
 * Box categories (#659). Boxes name their category with a plain string
 * (`box.category`); the project keeps a catalog of them in sleap-io's
 * `Labels.categories` (saved in the `.slp`), whose string metadata holds what
 * the app adds:
 *  - `color`: the category's color (`#rrggbb`);
 *  - `ignore`: `"true"` on the one category whose boxes mark regions a DETR
 *    detector should ignore (sleap-nn `data_config.ignore_box_category`).
 *
 * A detector's classes are the categories of its training boxes (sleap-nn
 * fills `categories` from them, first seen; boxes with none are "object").
 *
 * Pure (no store / Tauri imports).
 */
import type { BoundingBox, Category, Labels } from "@talmolab/sleap-io.js";

export const CATEGORY_COLOR_KEY = "color";
export const CATEGORY_IGNORE_KEY = "ignore";

/** Colors given to categories in catalog order (distinct from the untracked-box blue). */
export const CATEGORY_PALETTE = ["#f97316", "#a855f7", "#22c55e", "#ef4444", "#eab308", "#14b8a6", "#ec4899", "#84cc16", "#6366f1", "#f43f5e"];

/** sleap-nn's name for the class of boxes that have no category. */
export const DEFAULT_DETECTOR_CLASS = "object";

/** The user (drawn) boxes of the project. */
function userBoxes(labels: Labels): BoundingBox[] {
  return labels.labeledFrames.flatMap((lf) => lf.bboxes.filter((b) => !b.isPredicted));
}

/**
 * The project's categories: the catalog's entries in order, then any category
 * a box names that the catalog lacks (first seen). Empty names are skipped.
 */
export function projectCategories(labels: Labels | null): string[] {
  if (!labels) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | null | undefined) => {
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  };
  for (const c of labels.categories ?? []) add(c.name);
  for (const lf of labels.labeledFrames ?? []) for (const b of lf.bboxes ?? []) add(b.category);
  return out;
}

/** How many user / predicted boxes name each category ("" = no category). */
export function categoryCounts(labels: Labels | null): Map<string, { user: number; predicted: number }> {
  const out = new Map<string, { user: number; predicted: number }>();
  for (const lf of labels?.labeledFrames ?? []) {
    for (const b of lf.bboxes) {
      const key = b.category ?? "";
      const c = out.get(key) ?? { user: 0, predicted: 0 };
      if (b.isPredicted) c.predicted++;
      else c.user++;
      out.set(key, c);
    }
  }
  return out;
}

/**
 * Keep one catalog entry per category name. Files written by Python sleap-io
 * can list a name once per box (each box carries its own Category); the first
 * entry stays, taking any metadata (color, ignore) only a later copy has.
 * Returns how many entries were dropped.
 */
export function collapseRepeatedCategories(labels: Labels): number {
  const kept = new Map<string, Category>();
  for (const c of labels.categories) {
    const first = kept.get(c.name);
    if (!first) {
      kept.set(c.name, c);
      continue;
    }
    for (const [k, v] of Object.entries(c.metadata ?? {})) {
      if (first.metadata[k] === undefined) first.metadata[k] = v;
    }
  }
  const dropped = labels.categories.length - kept.size;
  if (dropped > 0) labels.categories = [...kept.values()];
  return dropped;
}

/** A category's stored catalog color, or null. */
function storedColor(labels: Labels | null, name: string): string | null {
  const own = labels?.categories?.find((c) => c.name === name)?.metadata?.[CATEGORY_COLOR_KEY];
  return own && /^#[0-9a-f]{6}$/i.test(own) ? own : null;
}

/** A palette color picked by the name alone, so it doesn't move when other categories come and go. */
function hashedColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return CATEGORY_PALETTE[h % CATEGORY_PALETTE.length];
}

/** A category's color: its catalog color, else a palette color picked by its name. */
export function categoryColor(labels: Labels | null, name: string): string {
  return storedColor(labels, name) ?? hashedColor(name);
}

/**
 * The color for a category being added to the catalog: the first palette
 * color no other category shows, else (every one taken) its name's color.
 */
export function newCategoryColor(labels: Labels | null, name: string): string {
  const used = new Set(projectCategories(labels).filter((c) => c !== name).map((c) => categoryColor(labels, c).toLowerCase()));
  return CATEGORY_PALETTE.find((c) => !used.has(c.toLowerCase())) ?? hashedColor(name);
}

/** The category marked as ignore regions, or null. */
export function ignoreCategory(labels: Labels | null): string | null {
  return labels?.categories?.find((c) => c.metadata?.[CATEGORY_IGNORE_KEY] === "true")?.name ?? null;
}

/** Whether `box` marks an ignore region (its category is the ignore category). */
export function isIgnoreBox(box: BoundingBox, ignore: string | null): boolean {
  return !!ignore && box.category === ignore;
}

/**
 * The classes a detector trained on this project's drawn boxes gets, as
 * sleap-nn derives them (training boxes' categories, first seen; "object" for
 * boxes with none), minus the ignore category.
 */
export function detectorClassesFromBoxes(labels: Labels | null): string[] {
  if (!labels) return [];
  const ignore = ignoreCategory(labels);
  const out: string[] = [];
  for (const b of userBoxes(labels)) {
    if (!(b.width > 0 && b.height > 0) || isIgnoreBox(b, ignore)) continue;
    const name = b.category || DEFAULT_DETECTOR_CLASS;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** Hex `#rrggbb` → RGB triple (null when malformed). */
export function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null;
}

/** Whether a box is a COCO "crowd" box (sleap-nn never trains on those). */
export function isCrowdBox(box: BoundingBox): boolean {
  const v = box.metadata?.iscrowd;
  return v === true || v === 1 || v === "1" || v === "true";
}

/** User boxes drawn rotated (sleap-nn trains on their axis-aligned bounds). */
export function rotatedUserBoxCount(labels: Labels | null): number {
  return labels ? userBoxes(labels).filter((b) => b.angle && Math.abs(b.angle) > 1e-6).length : 0;
}
