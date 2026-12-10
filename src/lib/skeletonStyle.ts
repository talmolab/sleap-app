/**
 * How each skeleton looks on the video when a project uses several (e.g. mice
 * with a mouse skeleton plus pellets with a 1-node centroid skeleton), so the
 * kinds of thing read apart at a glance: a colour and a node-marker shape per
 * skeleton, plus the data for the on-canvas legend.
 *
 * Single-skeleton projects get no style at all: they look exactly as before.
 * Pure: no UI or store imports.
 */

import type { Instance, Labels, Skeleton } from "@talmolab/sleap-io.js";
import { hexToRgb, type RGB } from "@/lib/colorPalettes";
import type { MarkerShape } from "@/canvas/SkeletonRenderer";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";

/**
 * Skeleton colours: saturated, far from each other and from the default
 * instance palette's first entries, so a pellet never looks like mouse #2.
 */
export const SKELETON_COLORS: readonly RGB[] = [
  [255, 196, 0], // amber
  [0, 210, 255], // cyan
  [255, 64, 200], // magenta
  [140, 255, 90], // lime
  [255, 120, 60], // orange
  [170, 130, 255], // violet
];

/** Node-marker shapes by skeleton position (the first keeps circles). */
export const SKELETON_SHAPES: readonly MarkerShape[] = ["circle", "square", "diamond", "triangle"];

/** Every shape a skeleton can pick in the legend. */
export const PICKABLE_SHAPES: readonly MarkerShape[] = ["circle", "square", "diamond", "triangle", "cross"];

/**
 * A skeleton's look chosen by hand in the legend (a local, per-project viewing
 * preference, never written to the .slp). `color` is a hex colour, or
 * `"instance"` to keep the usual instance/track colours.
 */
export interface SkeletonStyleOverride {
  color?: string;
  shape?: MarkerShape;
}

/**
 * How skeleton colours apply (dev switch `skeletonColors` for the hand test):
 * - `others`: the skeleton with the most instances keeps the usual
 *   instance/track colours; every other skeleton is drawn in its own colour.
 * - `all`: every skeleton is drawn in its own colour (tracks are no longer
 *   told apart by colour).
 * - `shape`: colours unchanged; skeletons differ by marker shape only.
 */
export const SKELETON_COLOR_MODES = ["others", "all", "shape"] as const;
export type SkeletonColorMode = (typeof SKELETON_COLOR_MODES)[number];

type LabelsLike = Pick<Labels, "skeletons"> & {
  labeledFrames: { instances: Instance[] }[];
};

export interface SkeletonUsage {
  skeleton: Skeleton;
  /** Instances (user + predicted) of this skeleton in the project. */
  instances: number;
}

/** Skeletons at least one instance uses, in `labels.skeletons` order. */
export function usedSkeletons(labels: LabelsLike | null | undefined): SkeletonUsage[] {
  if (!labels) return [];
  const counts = new Map<Skeleton, number>();
  for (const lf of labels.labeledFrames) {
    for (const inst of lf.instances) {
      if (inst.skeleton) counts.set(inst.skeleton, (counts.get(inst.skeleton) ?? 0) + 1);
    }
  }
  const out: SkeletonUsage[] = [];
  for (const sk of labels.skeletons) {
    const n = counts.get(sk);
    if (n) out.push({ skeleton: sk, instances: n });
  }
  return out;
}

export interface SkeletonStyle {
  /** The skeleton (the first, when identical copies share this style). */
  skeleton: Skeleton;
  /** Drawn colour, or null to keep the usual instance/track colours. */
  color: RGB | null;
  /** Node-marker shape. */
  shape: MarkerShape;
  /** Colour shown in the legend (the drawn colour, or a neutral grey). */
  swatch: RGB;
  instances: number;
}

/** Legend swatch for a skeleton that keeps the usual colours. */
const NEUTRAL_SWATCH: RGB = [220, 220, 220];

/**
 * Per-skeleton styles, or an empty map when fewer than two (structurally
 * different) skeletons are in use: nothing changes on single-skeleton
 * projects. Identical copies share one style object.
 */
export function skeletonStyles(
  labels: LabelsLike | null | undefined,
  mode: SkeletonColorMode,
  /** Hand-picked looks by skeleton name (see {@link SkeletonStyleOverride}). */
  overrides: Readonly<Record<string, SkeletonStyleOverride>> = {},
): Map<Skeleton, SkeletonStyle> {
  const out = new Map<Skeleton, SkeletonStyle>();
  // Identical copies (old files) are one skeleton to the user: one style.
  const groups: { members: Skeleton[]; instances: number }[] = [];
  for (const u of usedSkeletons(labels)) {
    const g = groups.find((x) => sameSkeletonStructure(x.members[0], u.skeleton));
    if (g) {
      g.members.push(u.skeleton);
      g.instances += u.instances;
    } else {
      groups.push({ members: [u.skeleton], instances: u.instances });
    }
  }
  if (groups.length < 2) return out;
  // The skeleton with the most instances (first on a tie) is primary: it keeps
  // circles and, in "others", the usual colours. The rest follow in list order.
  let primary = groups[0];
  for (const g of groups) if (g.instances > primary.instances) primary = g;
  const ordered = [primary, ...groups.filter((g) => g !== primary)];
  let colorIdx = 0;
  ordered.forEach((g, i) => {
    const keepColors = mode === "shape" || (mode === "others" && g === primary);
    // Every non-primary skeleton takes its palette slot, picked or not, so
    // choosing one skeleton's colour never shifts the others'.
    let color = keepColors ? null : SKELETON_COLORS[colorIdx++ % SKELETON_COLORS.length];
    const pick = overrides[g.members[0].name ?? ""] ?? {};
    // A picked colour applies while skeleton colours are on (palette button);
    // with them off, every skeleton keeps the instance colours.
    if (pick.color && mode !== "shape") {
      color = pick.color === "instance" ? null : (hexToRgb(pick.color) ?? color);
    }
    const style: SkeletonStyle = {
      skeleton: g.members[0],
      color,
      shape: pick.shape ?? SKELETON_SHAPES[i % SKELETON_SHAPES.length],
      swatch: color ?? NEUTRAL_SWATCH,
      instances: g.instances,
    };
    for (const m of g.members) out.set(m, style);
  });
  return out;
}

/** One legend row per style (identical copies share one), in draw order. */
export function legendEntries(styles: Map<Skeleton, SkeletonStyle>): SkeletonStyle[] {
  return [...new Set(styles.values())];
}
