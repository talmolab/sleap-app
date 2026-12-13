/**
 * How pose nodes and edges are drawn (Preferences ▸ Display ▸ "Lines and
 * markers" and "Predictions"): marker outline width and color, marker fill,
 * edge width and opacity, for your labels and, separately, for predictions.
 *
 * The store keeps opacities in percent (like `poseOpacity`); the renderer
 * takes 0–1. `poseStyleRenderOptions` converts one to the other, so every
 * place that draws poses (the canvas, model overlays) reads them the same way.
 *
 * `boldLines` (PyQt's "bold lines") used to double every edge and outline at
 * once. It is gone: a saved `boldLines: true` becomes the widths it drew
 * (see `migrateBoldLines`), so nobody's canvas changes when they update.
 */

import type { MarkerOutlineColor, RenderOptions } from "@/canvas/SkeletonRenderer";

export type { MarkerOutlineColor };

/** The store fields behind the pose style settings. */
export interface PoseStyleState {
  /** Your labels: marker outline width in screen px (0 = no outline). */
  markerOutlineWidth: number;
  markerOutlineColor: MarkerOutlineColor;
  /** Your labels: marker fill opacity, percent. */
  markerFillOpacity: number;
  /** Your labels: edge width in screen px. */
  edgeWidth: number;
  /** Your labels: edge opacity, percent. */
  edgeOpacity: number;
  /** Predictions: marker radius in screen px. */
  predictedMarkerSize: number;
  predictedMarkerOutlineWidth: number;
  predictedMarkerOutlineColor: MarkerOutlineColor;
  predictedMarkerFillOpacity: number;
  predictedEdgeWidth: number;
  predictedEdgeOpacity: number;
  /** Predictions: draw Line edges dashed. */
  predictedEdgesDashed: boolean;
}

/**
 * Defaults. Your labels keep the look they always had (1 px outline in the
 * instance color, half-filled marker, 2 px edges at 80%). Predictions used to
 * be 4 px hollow-looking rings (flat gray 50% fill, a 1 px yellow or colored
 * ring) joined by 1 px dashed edges at 50%; in a crowded frame that piled up
 * into rings and dashes that hid the animal. They are now small solid dots
 * with a thin dark rim, joined by the same 1 px, 50% edges, solid instead of
 * dashed: still smaller, thinner and unlabeled next to your labels, so the
 * two stay easy to tell apart.
 */
export const POSE_STYLE_DEFAULTS: PoseStyleState = {
  markerOutlineWidth: 1,
  markerOutlineColor: "match",
  markerFillOpacity: 50,
  edgeWidth: 2,
  edgeOpacity: 80,
  predictedMarkerSize: 3,
  predictedMarkerOutlineWidth: 1,
  predictedMarkerOutlineColor: "black",
  predictedMarkerFillOpacity: 90,
  predictedEdgeWidth: 1,
  predictedEdgeOpacity: 50,
  predictedEdgesDashed: false,
};

export const POSE_STYLE_KEYS = Object.keys(POSE_STYLE_DEFAULTS) as (keyof PoseStyleState)[];

export const MARKER_OUTLINE_COLORS: { value: MarkerOutlineColor; label: string }[] = [
  { value: "match", label: "Match instance color" },
  { value: "white", label: "White" },
  { value: "black", label: "Black" },
];

/** Slider ranges, shared by the Preferences rows and the sanitizer. */
export const POSE_STYLE_LIMITS = {
  outlineWidth: { min: 0, max: 6, step: 0.5 },
  edgeWidth: { min: 0.5, max: 10, step: 0.5 },
  markerSize: { min: 1, max: 20, step: 1 },
  opacity: { min: 0, max: 100, step: 5 },
} as const;

/** The pose style fields of a state object (for a `useShallow` selector). */
export function pickPoseStyle(s: PoseStyleState): PoseStyleState {
  const out = {} as Record<keyof PoseStyleState, unknown>;
  for (const k of POSE_STYLE_KEYS) out[k] = s[k];
  return out as unknown as PoseStyleState;
}

/** The renderer options these settings set (opacities as 0–1). */
export function poseStyleRenderOptions(
  s: PoseStyleState,
): Required<
  Pick<
    RenderOptions,
    | "markerOutlineWidth"
    | "markerOutlineColor"
    | "markerFillOpacity"
    | "lineWidth"
    | "edgeOpacity"
    | "predictedMarkerSize"
    | "predictedMarkerOutlineWidth"
    | "predictedMarkerOutlineColor"
    | "predictedMarkerFillOpacity"
    | "predictedEdgeWidth"
    | "predictedEdgeOpacity"
    | "predictedEdgesDashed"
  >
> {
  return {
    markerOutlineWidth: s.markerOutlineWidth,
    markerOutlineColor: s.markerOutlineColor,
    markerFillOpacity: s.markerFillOpacity / 100,
    lineWidth: s.edgeWidth,
    edgeOpacity: s.edgeOpacity / 100,
    predictedMarkerSize: s.predictedMarkerSize,
    predictedMarkerOutlineWidth: s.predictedMarkerOutlineWidth,
    predictedMarkerOutlineColor: s.predictedMarkerOutlineColor,
    predictedMarkerFillOpacity: s.predictedMarkerFillOpacity / 100,
    predictedEdgeWidth: s.predictedEdgeWidth,
    predictedEdgeOpacity: s.predictedEdgeOpacity / 100,
    predictedEdgesDashed: s.predictedEdgesDashed,
  };
}

/**
 * A saved `boldLines: true` from before these settings, as the widths it drew:
 * your edges 4 px and outlines 2 px, and the predictions' (new) edges and
 * outlines doubled too. Only fields with no saved value of their own are
 * filled in, so a later choice always wins.
 */
export function migrateBoldLines(saved: Record<string, unknown>): Partial<PoseStyleState> {
  if (saved.boldLines !== true) return {};
  const doubled: Partial<PoseStyleState> = {
    edgeWidth: POSE_STYLE_DEFAULTS.edgeWidth * 2,
    markerOutlineWidth: POSE_STYLE_DEFAULTS.markerOutlineWidth * 2,
    predictedEdgeWidth: POSE_STYLE_DEFAULTS.predictedEdgeWidth * 2,
    predictedMarkerOutlineWidth: POSE_STYLE_DEFAULTS.predictedMarkerOutlineWidth * 2,
  };
  return Object.fromEntries(
    Object.entries(doubled).filter(([k]) => saved[k] === undefined),
  ) as Partial<PoseStyleState>;
}

function num(v: unknown, lim: { min: number; max: number }, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(lim.max, Math.max(lim.min, v)) : fallback;
}

function outlineColor(v: unknown, fallback: MarkerOutlineColor): MarkerOutlineColor {
  return MARKER_OUTLINE_COLORS.some((o) => o.value === v) ? (v as MarkerOutlineColor) : fallback;
}

/**
 * Read the saved pose style: `boldLines` migrated, out-of-range numbers
 * clamped, and anything missing or malformed back to `current` (the defaults).
 */
export function sanitizePoseStyle(saved: Record<string, unknown>, current: PoseStyleState): PoseStyleState {
  const p = { ...saved, ...migrateBoldLines(saved) };
  const L = POSE_STYLE_LIMITS;
  return {
    markerOutlineWidth: num(p.markerOutlineWidth, L.outlineWidth, current.markerOutlineWidth),
    markerOutlineColor: outlineColor(p.markerOutlineColor, current.markerOutlineColor),
    markerFillOpacity: num(p.markerFillOpacity, L.opacity, current.markerFillOpacity),
    edgeWidth: num(p.edgeWidth, L.edgeWidth, current.edgeWidth),
    edgeOpacity: num(p.edgeOpacity, L.opacity, current.edgeOpacity),
    predictedMarkerSize: num(p.predictedMarkerSize, L.markerSize, current.predictedMarkerSize),
    predictedMarkerOutlineWidth: num(p.predictedMarkerOutlineWidth, L.outlineWidth, current.predictedMarkerOutlineWidth),
    predictedMarkerOutlineColor: outlineColor(p.predictedMarkerOutlineColor, current.predictedMarkerOutlineColor),
    predictedMarkerFillOpacity: num(p.predictedMarkerFillOpacity, L.opacity, current.predictedMarkerFillOpacity),
    predictedEdgeWidth: num(p.predictedEdgeWidth, L.edgeWidth, current.predictedEdgeWidth),
    predictedEdgeOpacity: num(p.predictedEdgeOpacity, L.opacity, current.predictedEdgeOpacity),
    predictedEdgesDashed:
      typeof p.predictedEdgesDashed === "boolean" ? p.predictedEdgesDashed : current.predictedEdgesDashed,
  };
}
