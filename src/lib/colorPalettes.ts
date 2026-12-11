/**
 * Color palettes for instances, tracks, nodes and edges.
 *
 * Palettes are arrays of [R, G, B] tuples, used in order and repeated from the
 * start when there are more items than colors (as PyQt SLEAP's ColorManager
 * does). Gradient palettes can also spread a known number of items over the
 * whole gradient (see {@link getPaletteColor}).
 *
 * Every table is copied in, not computed by a dependency, so a palette's
 * colors can never change under a saved preference or a PyQt project. Each
 * table names its source and license.
 *
 * A palette's `name` is what preferences save: never rename one.
 */

import type { Labels } from "@/types";
import { SLEAP_IO_PALETTES, sleapIoPaletteName } from "@/lib/sleapIoPalettes";
import { GLASBEY, GLASBEY_DARK, GLASBEY_LIGHT, hexList } from "@/lib/glasbeyPalettes";

export type RGB = [number, number, number];

/** The groups the palette picker lists palettes under, in order. */
export type PaletteKind = "sleap" | "general" | "colorblind" | "many" | "gradient";

export const PALETTE_KIND_LABELS: Record<PaletteKind, string> = {
  sleap: "SLEAP",
  general: "General",
  colorblind: "Colorblind-safe",
  many: "Many identities",
  gradient: "Gradients",
};

export interface PaletteInfo {
  /** Saved in preferences. Never rename. */
  name: string;
  /** Shown in the picker. */
  label: string;
  kind: PaletteKind;
  /** The colors, used in order and repeated from the start. */
  colors: RGB[];
  /** A few words shown next to the name in the picker. */
  note: string;
  /**
   * Gradient palettes: colors along the gradient, evenly spaced, linearly
   * interpolated between. `cyclic` gradients end where they start (a hue
   * wheel), so spreading items over them leaves a step between last and first.
   */
  gradient?: { stops: RGB[]; cyclic?: boolean };
}

// --- SLEAP's own palettes (PyQt SLEAP's ColorManager): keep their exact colors.

/** MATLAB's default line colors, then teal, pink and olive. */
const STANDARD: RGB[] = [
  [0, 114, 189],
  [217, 83, 25],
  [237, 177, 32],
  [126, 47, 142],
  [119, 172, 48],
  [77, 190, 238],
  [162, 20, 47],
  [0, 128, 128],
  [255, 109, 182],
  [128, 128, 0],
];

/** ColorBrewer's Set1 without its yellow. */
const FIVE_PLUS: RGB[] = [
  [228, 26, 28],
  [55, 126, 184],
  [77, 175, 74],
  [152, 78, 163],
  [255, 127, 0],
  [166, 86, 40],
  [247, 129, 191],
  [153, 153, 153],
];

/** Green-Armytage's 26-color alphabet (2010). */
const ALPHABET: RGB[] = [
  [240, 163, 255],
  [0, 117, 220],
  [153, 63, 0],
  [76, 0, 92],
  [0, 92, 49],
  [43, 206, 72],
  [255, 204, 153],
  [128, 128, 128],
  [148, 255, 181],
  [143, 124, 0],
  [157, 204, 0],
  [194, 0, 136],
  [0, 51, 128],
  [255, 164, 5],
  [255, 168, 187],
  [66, 102, 0],
  [255, 0, 16],
  [94, 241, 242],
  [0, 153, 143],
  [224, 255, 102],
  [116, 10, 255],
  [153, 0, 0],
  [255, 255, 128],
  [255, 80, 5],
  [0, 255, 0],
  [255, 0, 0],
];

// --- Gradients

/**
 * Turbo (Google, Mikhailov 2019; Apache-2.0), as matplotlib samples it, from
 * 0.1 to 0.9: both ends of the full map are near black and vanish on dark video.
 * Ten samples to cycle through, and 17 to interpolate between.
 */
const TURBO: RGB[] = [
  [69, 89, 203], [66, 148, 255], [30, 203, 218], [42, 239, 161], [125, 255, 86],
  [193, 243, 52], [241, 203, 58], [254, 150, 43], [236, 83, 15], [195, 37, 3],
];
const TURBO_STOPS: RGB[] = [
  [69, 89, 203], [71, 123, 242], [62, 155, 254], [40, 188, 235], [25, 213, 205], [32, 234, 172],
  [70, 248, 132], [121, 254, 89], [164, 252, 60], [195, 241, 52], [225, 221, 55], [246, 195, 58],
  [254, 164, 49], [251, 126, 33], [240, 91, 18], [221, 61, 8], [195, 37, 3],
];

/**
 * Viridis (van der Walt & Smith, matplotlib; CC0), the ten samples sleap-io
 * renders clips with, so a clip and the screen agree.
 */
const VIRIDIS: RGB[] = SLEAP_IO_PALETTES.viridis;

/**
 * A full-saturation hue wheel in 30° steps: sleap-io's `rainbow`. Linear
 * interpolation between these is exact, since the wheel bends only at 60° steps.
 */
const RAINBOW: RGB[] = SLEAP_IO_PALETTES.rainbow;

/**
 * Every palette, in the picker's order.
 *
 * Grey and black are left out of the published sets that include them
 * (Okabe–Ito, Tol): black vanishes on dark video, and grey is what SLEAP draws
 * untracked instances and uncolored predictions in.
 */
export const PALETTE_INFO: readonly PaletteInfo[] = [
  { name: "standard", label: "Standard", kind: "sleap", colors: STANDARD, note: "10 colors" },
  { name: "five+", label: "Five+", kind: "sleap", colors: FIVE_PLUS, note: "8 colors" },
  { name: "alphabet", label: "Alphabet", kind: "sleap", colors: ALPHABET, note: "26 colors" },
  {
    // Tableau's classic 10 (= matplotlib tab10, d3 schemeCategory10; d3-scale-chromatic,
    // ISC). sleap-io and PyQt's Render Clip call it tableau10 too, so clips match.
    name: "tableau10",
    label: "Tableau 10",
    kind: "general",
    colors: hexList("1f77b4 ff7f0e 2ca02c d62728 9467bd 8c564b e377c2 7f7f7f bcbd22 17becf"),
    note: "10 colors",
  },
  {
    // d3-scale-chromatic schemeObservable10 (Observable, 2024; ISC).
    name: "observable10",
    label: "Observable 10",
    kind: "general",
    colors: hexList("4269d0 efb118 ff725c 6cc5b0 3ca951 ff8ab7 a463f2 97bbf5 9c6b4e 9498a0"),
    note: "10 colors",
  },
  {
    // Okabe & Ito, "Color Universal Design" (2008), without black and grey;
    // values as matplotlib and R's palette.colors() carry them.
    name: "okabe-ito",
    label: "Okabe–Ito",
    kind: "colorblind",
    colors: hexList("e69f00 56b4e9 009e73 f0e442 0072b2 d55e00 cc79a7"),
    note: "7 colors",
  },
  {
    // Paul Tol's qualitative schemes (tol_colors.py 2022.10, BSD-3-Clause,
    // https://personal.sron.nl/~pault/), in his order, without grey and black.
    name: "tol-bright",
    label: "Tol Bright",
    kind: "colorblind",
    colors: hexList("4477aa ee6677 228833 ccbb44 66ccee aa3377"),
    note: "6 colors",
  },
  {
    name: "tol-vibrant",
    label: "Tol Vibrant",
    kind: "colorblind",
    colors: hexList("ee7733 0077bb 33bbee ee3377 cc3311 009988"),
    note: "6 colors",
  },
  {
    name: "tol-muted",
    label: "Tol Muted",
    kind: "colorblind",
    colors: hexList("cc6677 332288 ddcc77 117733 88ccee 882255 44aa99 999933 aa4499"),
    note: "9 colors",
  },
  // colorcet's Glasbey sets (CC BY 4.0); see glasbeyPalettes.ts.
  { name: "glasbey", label: "Glasbey", kind: "many", colors: hexList(GLASBEY), note: "256 colors" },
  {
    name: "glasbey-light",
    label: "Glasbey Light",
    kind: "many",
    colors: hexList(GLASBEY_LIGHT),
    note: "256, for dark video",
  },
  {
    name: "glasbey-dark",
    label: "Glasbey Dark",
    kind: "many",
    colors: hexList(GLASBEY_DARK),
    note: "256, for bright video",
  },
  {
    name: "turbo",
    label: "Turbo",
    kind: "gradient",
    colors: TURBO,
    gradient: { stops: TURBO_STOPS },
    note: "blue to red",
  },
  {
    name: "viridis",
    label: "Viridis",
    kind: "gradient",
    colors: VIRIDIS,
    gradient: { stops: VIRIDIS },
    note: "colorblind-safe",
  },
  {
    name: "rainbow",
    label: "Rainbow",
    kind: "gradient",
    colors: RAINBOW,
    gradient: { stops: RAINBOW, cyclic: true },
    note: "hue wheel",
  },
];

const PALETTE_BY_NAME: Record<string, PaletteInfo> = Object.fromEntries(PALETTE_INFO.map((p) => [p.name, p]));

/** The palette saved under `name`, or Standard for a name this version doesn't know. */
export function getPaletteInfo(name: string): PaletteInfo {
  return PALETTE_BY_NAME[name] ?? PALETTE_BY_NAME.standard;
}

/** Each palette's colors by name. */
export const PALETTES: Record<string, RGB[]> = Object.fromEntries(PALETTE_INFO.map((p) => [p.name, p.colors]));

/** `colors[index]`, repeating from the start past the end (and for negative indices). */
function cycle(colors: readonly RGB[], index: number): RGB {
  const n = colors.length;
  return colors[((Math.trunc(index) % n) + n) % n];
}

/** The color at `t` (0–1) along a gradient. */
export function sampleGradient(stops: readonly RGB[], t: number, cyclic = false): RGB {
  const n = stops.length;
  if (n === 1) return stops[0];
  // A cyclic gradient wraps from its last stop back to its first.
  const segments = cyclic ? n : n - 1;
  const x = Math.min(Math.max(t, 0), 1) * segments;
  const i = Math.min(Math.floor(x), segments - 1);
  const f = x - i;
  const a = stops[i];
  const b = stops[(i + 1) % n];
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ];
}

/**
 * Get a color for an item at the given index from the named palette.
 *
 * Colors repeat from the start when `index` runs past the palette. Pass
 * `count`, the number of items being colored, to spread them over a gradient
 * palette instead: the first item gets the gradient's start and the last its
 * end (a cyclic one stops a step short of its start). Only node and edge
 * coloring pass it: a skeleton's size is fixed, whereas giving tracks or
 * instances a count would recolor every one of them each time one is added.
 * Other palettes ignore `count`.
 */
export function getPaletteColor(palette: string, index: number, count?: number): RGB {
  const sio = sleapIoPaletteName(palette);
  if (sio) return cycle(SLEAP_IO_PALETTES[sio], index);
  const info = getPaletteInfo(palette);
  if (info.gradient && count !== undefined && count > 0) {
    const { stops, cyclic } = info.gradient;
    const i = ((Math.trunc(index) % count) + count) % count;
    const t = cyclic ? i / count : count === 1 ? 0.5 : i / (count - 1);
    return sampleGradient(stops, t, cyclic);
  }
  return cycle(info.colors, index);
}


/** Convert RGB to CSS color string. */
export function rgbToCSS(color: RGB, alpha: number = 1): string {
  if (alpha === 1) {
    return `rgb(${color[0]}, ${color[1]}, ${color[2]})`;
  }
  return `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${alpha})`;
}

/**
 * Whether any instance in the project has been assigned a track.
 *
 * `labels.tracks` alone isn't a reliable proxy — tracks can outlive every
 * instance that referenced them (see the `DeleteUnusedTracks` command), so
 * this scans actual instance assignments instead.
 */
export function hasAssignedTracks(labels: Labels | null | undefined): boolean {
  if (!labels) return false;
  // Fast path for the common no-tracks project: every track-assignment path
  // adds the track to `labels.tracks` first (and loading a .slp populates it
  // with every referenced track), so an empty track list means no instance can
  // carry a track. Short-circuit here instead of walking every frame×instance —
  // this scan otherwise reran on every edit (`editSeq`) in two always-mounted
  // components (VideoPlayer + the default-visible InstancesPanel). The reverse
  // isn't true — a non-empty `labels.tracks` may hold only orphaned tracks (see
  // DeleteUnusedTracks) — so we still scan assignments when tracks exist.
  if (labels.tracks.length === 0) return false;
  return labels.labeledFrames.some((lf) =>
    lf.instances.some((inst) => inst.track != null)
  );
}

/**
 * Resolve the "auto" color target to a concrete one: color by track once any
 * instance has been assigned a track, otherwise color by node.
 */
export function resolveColorTarget(
  colorTarget: string,
  projectHasTracks: boolean
): Exclude<string, "auto"> {
  if (colorTarget !== "auto") return colorTarget;
  return projectHasTracks ? "track" : "node";
}

/**
 * Evenly-spaced gray for an untracked instance in "track" mode, spread across
 * [50, 220] by its rank among the OTHER untracked instances in the SAME
 * frame (tracked instances don't count toward the denominator, and don't
 * consume any of the range). A lone untracked instance gets the midpoint.
 */
export function getUntrackedGray(rank: number, totalUntracked: number): RGB {
  const value =
    totalUntracked <= 1
      ? 135
      : Math.round(50 + (rank * (220 - 50)) / (totalUntracked - 1));
  return [value, value, value];
}

/**
 * Get the color for an instance based on the current color target mode.
 *
 * `frameInstanceTracks` is the `.track` of every instance in the SAME frame
 * as this one, aligned by index with `instanceIndex` -- used only to compute
 * an untracked instance's rank among its untracked frame-mates for the
 * "track" mode gray fallback below.
 */
export function getInstanceColor(
  palette: string,
  colorTarget: string,
  instanceIndex: number,
  track: unknown,
  tracks: unknown[],
  isPredicted: boolean,
  colorPredicted: boolean,
  projectHasTracks: boolean = false,
  frameInstanceTracks: unknown[] = [],
  trackColorOverrides?: Record<string, string> | null,
): RGB {
  if (isPredicted && !colorPredicted) return [128, 128, 128];
  switch (resolveColorTarget(colorTarget, projectHasTracks)) {
    case "track":
      if (track) {
        const idx = tracks.indexOf(track);
        const trackName = (track as { name?: string | null }).name ?? null;
        return getTrackColor(
          palette,
          idx >= 0 ? idx : instanceIndex,
          trackName,
          trackColorOverrides,
        );
      }
      // Untracked instance: evenly-spaced gray by rank among untracked
      // frame-mates -- was previously getPaletteColor(palette, instanceIndex),
      // which visually read as "colored by instance" since it reused the same
      // colored palette, just keyed by position instead of by track.
      {
        const untrackedIndices: number[] = [];
        frameInstanceTracks.forEach((t, i) => {
          if (t == null) untrackedIndices.push(i);
        });
        const rank = untrackedIndices.indexOf(instanceIndex);
        return getUntrackedGray(
          rank >= 0 ? rank : 0,
          untrackedIndices.length || 1
        );
      }
    case "node":
    case "edge":
      return [180, 180, 180]; // Neutral for per-node/edge coloring
    case "instance":
    default:
      return getPaletteColor(palette, instanceIndex);
  }
}

/** Convert RGB to hex string. */
export function rgbToHex(color: RGB): string {
  return `#${color.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Parse a hex color (`#RRGGBB` or shorthand `#RGB`, case-insensitive, tolerant
 * of surrounding whitespace) into an RGB tuple. Returns null for anything that
 * isn't a valid hex color — callers fall back to the palette color.
 */
export function hexToRgb(hex: string): RGB | null {
  const s = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return [
      parseInt(s[0] + s[0], 16),
      parseInt(s[1] + s[1], 16),
      parseInt(s[2] + s[2], 16),
    ];
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    return [
      parseInt(s.slice(0, 2), 16),
      parseInt(s.slice(2, 4), 16),
      parseInt(s.slice(4, 6), 16),
    ];
  }
  return null;
}

/**
 * Color for a track, honoring an optional per-track override map.
 *
 * The single chokepoint for track coloring across the canvas, Instances
 * sidebar, seekbar tracks band, Ctrl-hold legend, trails, and clip export.
 * Returns the override color (parsed from hex) when `trackName` has a valid
 * entry in `overrides`; otherwise the positional palette color — identical to
 * the previous `getPaletteColor(palette, trackIdx)` behavior. Overrides are a
 * local per-project viewing preference; see the appStore `trackColorOverrides`.
 */
export function getTrackColor(
  palette: string,
  trackIdx: number,
  trackName: string | null | undefined,
  overrides?: Record<string, string> | null,
): RGB {
  if (trackName && overrides) {
    const hex = overrides[trackName];
    if (hex) {
      const rgb = hexToRgb(hex);
      if (rgb) return rgb;
    }
  }
  return getPaletteColor(palette, trackIdx);
}
