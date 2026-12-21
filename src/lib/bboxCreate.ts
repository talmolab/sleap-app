/**
 * Making a user box, shared by the Box tool (AddBbox) and AI apps' add_box
 * edit, so a box drawn by hand and one an AI app adds come out the same: the
 * corners normalized, linked to the one pose it encloses (if exactly one
 * does), taking that pose's track, and its category from the project's list.
 *
 * Pure (no store / Tauri imports). Coordinates are source (frame) pixels.
 */
import { Category, UserBoundingBox, type Instance, type Labels, type Track } from "@talmolab/sleap-io.js";
import { instanceInsideRect } from "./bboxLinking";
import { CATEGORY_COLOR_KEY, newCategoryColor } from "./boxCategories";

export interface NewBoxSpec {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** The pose it belongs to (null = none). */
  instance?: Instance | null;
  /** Its track; the linked pose's track when not given. */
  track?: Track | null;
  category?: string;
}

/** A user box from two corners (any order), linked and categorized like a drawn one. */
export function makeUserBbox(spec: NewBoxSpec): UserBoundingBox {
  const instance = spec.instance ?? null;
  return new UserBoundingBox({
    x1: Math.min(spec.x1, spec.x2),
    y1: Math.min(spec.y1, spec.y2),
    x2: Math.max(spec.x1, spec.x2),
    y2: Math.max(spec.y1, spec.y2),
    instance,
    track: spec.track ?? instance?.track ?? null,
    category: (spec.category ?? "").trim(),
  });
}

/** The one instance of `instances` a box over `rect` encloses, or null (none, or several). */
export function enclosedInstance(
  instances: readonly Instance[],
  rect: { x1: number; y1: number; x2: number; y2: number },
): Instance | null {
  const r = { x1: Math.min(rect.x1, rect.x2), y1: Math.min(rect.y1, rect.y2), x2: Math.max(rect.x1, rect.x2), y2: Math.max(rect.y1, rect.y2) };
  const inside = instances.filter((inst) => instanceInsideRect(inst, r));
  return inside.length === 1 ? inside[0] : null;
}

/** The catalog entry named `name`, added (with the next palette color, or `color`) when missing. */
export function ensureCategory(labels: Labels, name: string, color?: string): Category {
  const found = labels.categories.find((c) => c.name === name);
  if (found) return found;
  const entry = new Category({
    name,
    metadata: { [CATEGORY_COLOR_KEY]: color && /^#[0-9a-f]{6}$/i.test(color) ? color : newCategoryColor(labels, name) },
  });
  labels.categories = [...labels.categories, entry];
  return entry;
}
