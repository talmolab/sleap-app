/**
 * The tracker choices and the tracker options sleap-nn's `predict` takes,
 * beyond the classic tracker's original set: the modern MOT trackers
 * (`--tracker`), their options, identity linking (`--link_tracklets`) and the
 * classic tracker's candidate maker, OKS spread and appearance blend.
 *
 * Mirrors sleap-nn (`sleap_nn/cli.py`, `sleap_nn/inference/tracking.py`,
 * `sleap_nn/tracking/mot/params.py`; unchanged from 0.3.5 to 0.4.0a4):
 *
 *  - "simple" / "flow" / "kalman" are the classic tracker (no `--tracker`).
 *  - A MOT tracker refuses every classic-only flag given on the command line,
 *    even at its default value (`_check_tracker_flags`), so a MOT run sends
 *    none of them.
 *  - The classic tracker refuses every MOT-only option; `--link_tracklets` is
 *    shared, and `--max_tracks` means the known number of animals for a MOT
 *    tracker (identity linking then runs on its own).
 *
 * The MOT options are optional: null means "the tracker's preset" and sends
 * no flag.
 */
import type { InferenceConfig } from "@/stores/inferenceStore";
import { comparePep440Versions } from "@/lib/sleapNnVersion";

export const CLASSIC_TRACKER_METHODS = ["simple", "flow", "kalman"] as const;
export type ClassicTrackerMethod = (typeof CLASSIC_TRACKER_METHODS)[number];

/** sleap-nn's `MOT_TRACKER_NAMES`, in the order the picker lists them (geometry, then appearance). */
export const MOT_TRACKERS = ["sort", "bytetrack", "ocsort", "deepsort", "strongsort", "botsort", "deepocsort"] as const;
export type MotTrackerName = (typeof MOT_TRACKERS)[number];

/** The Tracker Method picker's value: the classic tracker's three modes or a MOT tracker. */
export type TrackerMethod = ClassicTrackerMethod | MotTrackerName;
export const TRACKER_METHODS: readonly TrackerMethod[] = [...CLASSIC_TRACKER_METHODS, ...MOT_TRACKERS];

/** MOT geometric similarity: "auto" leaves it to the tracker (IoU for poses, centroid distance for 1-node skeletons). */
export const MOT_SIMILARITIES = ["auto", "oks", "iou", "centroid"] as const;
export type MotSimilarity = (typeof MOT_SIMILARITIES)[number];

/** Classic candidate maker: "auto" leaves it to sleap-nn (Local queues when Max tracks is set, else Fixed window). */
export const CANDIDATES_METHODS = ["auto", "fixed_window", "local_queues"] as const;
export type CandidatesMethod = (typeof CANDIDATES_METHODS)[number];

/** First sleap-nn with `--tracker`, the MOT options and `--link_tracklets`. */
export const MIN_SLEAP_NN_MOT_TRACKER_VERSION = "0.3.5";
/** First sleap-nn with `--appearance_weight` and `--euclidean_scale`. */
export const MIN_SLEAP_NN_APPEARANCE_WEIGHT_VERSION = "0.3.4";

/** The tracker options added on top of the classic tracker's original set (all part of `InferenceConfig`). */
export const TRACKER_OPTION_KEYS = [
  "motSimilarity",
  "trackBuffer",
  "minHits",
  "trackHighThreshold",
  "trackLowThreshold",
  "newTrackThreshold",
  "minMatchSimilarity",
  "appearanceThreshold",
  "linkTracklets",
  "candidatesMethod",
  "oksStddev",
  "appearanceWeight",
  "euclideanScale",
] as const satisfies readonly (keyof InferenceConfig)[];
export type TrackerOptionKey = (typeof TRACKER_OPTION_KEYS)[number];
export type TrackerOptions = Pick<InferenceConfig, TrackerOptionKey>;

/** The MOT options a user can reset to the tracker's preset in one go. */
export const MOT_PRESET_KEYS = [
  "trackBuffer",
  "minHits",
  "trackHighThreshold",
  "trackLowThreshold",
  "newTrackThreshold",
  "minMatchSimilarity",
  "appearanceThreshold",
] as const satisfies readonly TrackerOptionKey[];

/** What a run sends at the defaults (nothing): every new option unset / off. */
export const TRACKER_OPTION_DEFAULTS: TrackerOptions = {
  motSimilarity: "auto",
  trackBuffer: null,
  minHits: null,
  trackHighThreshold: null,
  trackLowThreshold: null,
  newTrackThreshold: null,
  minMatchSimilarity: null,
  appearanceThreshold: null,
  linkTracklets: false,
  candidatesMethod: "auto",
  oksStddev: null,
  appearanceWeight: 0,
  euclideanScale: null,
};

/** A MOT tracker's preset values (sleap-nn's default "animal" preset, `MOTParams.for_tracker`). */
export interface MotPreset {
  trackBuffer: number;
  minHits: number;
  trackHighThreshold: number;
  trackLowThreshold: number;
  newTrackThreshold: number;
  minMatchSimilarity: number;
  /** Appearance trackers only. */
  appearanceThreshold?: "auto";
}

export interface TrackerInfo {
  label: string;
  /** One line: what it's good for. */
  hint: string;
}

export interface MotTrackerInfo extends TrackerInfo {
  /** Associates by appearance too: needs re-ID vectors on every detection. */
  appearance: boolean;
  preset: MotPreset;
}

export const CLASSIC_TRACKER_INFO: Record<ClassicTrackerMethod, TrackerInfo> = {
  simple: { label: "Simple", hint: "Matches instances by similarity alone." },
  flow: { label: "Optical Flow", hint: "Predicts motion from pixel displacement; good for fast-moving animals." },
  kalman: {
    label: "Kalman Filter",
    hint: "Predicts motion per track; for a known, fixed number of animals that cross or hide.",
  },
};

const NEEDS_VECTORS = "Needs re-ID vectors from an embedding model.";

// Preset values: sleap_nn/tracking/mot/params.py (`_PAPER` then `_ANIMAL`, over the
// class defaults), checked against `MOTParams.for_tracker(t).as_dict()`; the file
// is the same from 0.3.5 through 0.4.0a4. Shown as placeholders only: an empty
// field sends nothing, so sleap-nn always applies its own preset.
export const MOT_TRACKER_INFO: Record<MotTrackerName, MotTrackerInfo> = {
  sort: {
    label: "SORT",
    hint: "Motion model + box overlap; the simplest and fastest.",
    appearance: false,
    preset: { trackBuffer: 30, minHits: 3, trackHighThreshold: 0.1, trackLowThreshold: 0.1, newTrackThreshold: 0.1, minMatchSimilarity: 0.3 },
  },
  bytetrack: {
    label: "ByteTrack",
    hint: "Also matches low-score detections; good when detections flicker or overlap.",
    appearance: false,
    preset: { trackBuffer: 30, minHits: 2, trackHighThreshold: 0.5, trackLowThreshold: 0.1, newTrackThreshold: 0.6, minMatchSimilarity: 0.2 },
  },
  ocsort: {
    label: "OC-SORT",
    hint: "Recovers tracks after occlusions; good for non-linear motion.",
    appearance: false,
    preset: { trackBuffer: 30, minHits: 3, trackHighThreshold: 0.6, trackLowThreshold: 0.1, newTrackThreshold: 0.6, minMatchSimilarity: 0.3 },
  },
  deepsort: {
    label: "DeepSORT",
    hint: `SORT plus appearance matching. ${NEEDS_VECTORS}`,
    appearance: true,
    preset: {
      trackBuffer: 30, minHits: 3, trackHighThreshold: 0.5, trackLowThreshold: 0.1, newTrackThreshold: 0.1,
      minMatchSimilarity: 0.3, appearanceThreshold: "auto",
    },
  },
  strongsort: {
    label: "StrongSORT",
    hint: `DeepSORT with stronger appearance and motion updates. ${NEEDS_VECTORS}`,
    appearance: true,
    preset: {
      trackBuffer: 30, minHits: 3, trackHighThreshold: 0.5, trackLowThreshold: 0.1, newTrackThreshold: 0.1,
      minMatchSimilarity: 0.3, appearanceThreshold: "auto",
    },
  },
  botsort: {
    label: "BoT-SORT",
    hint: `ByteTrack plus appearance. ${NEEDS_VECTORS}`,
    appearance: true,
    preset: {
      trackBuffer: 30, minHits: 2, trackHighThreshold: 0.6, trackLowThreshold: 0.1, newTrackThreshold: 0.7,
      minMatchSimilarity: 0.2, appearanceThreshold: "auto",
    },
  },
  deepocsort: {
    label: "Deep OC-SORT",
    hint: `OC-SORT plus adaptive appearance. ${NEEDS_VECTORS}`,
    appearance: true,
    preset: {
      trackBuffer: 30, minHits: 3, trackHighThreshold: 0.6, trackLowThreshold: 0.1, newTrackThreshold: 0.6,
      minMatchSimilarity: 0.3, appearanceThreshold: "auto",
    },
  },
};

export function isMotTracker(method: string | null | undefined): method is MotTrackerName {
  return (MOT_TRACKERS as readonly string[]).includes(method ?? "");
}

export function isTrackerMethod(value: unknown): value is TrackerMethod {
  return typeof value === "string" && (TRACKER_METHODS as readonly string[]).includes(value);
}

/** Whether `method` is a MOT tracker that associates by appearance (needs re-ID vectors). */
export function isAppearanceTracker(method: string | null | undefined): boolean {
  return isMotTracker(method) && MOT_TRACKER_INFO[method].appearance;
}

export function trackerLabel(method: TrackerMethod): string {
  return isMotTracker(method) ? MOT_TRACKER_INFO[method].label : CLASSIC_TRACKER_INFO[method].label;
}

/** The Tracker Method hint: every tracker's line, by family. */
export const TRACKER_METHOD_HINT =
  "Classic tracker: " +
  CLASSIC_TRACKER_METHODS.map((m) => `${CLASSIC_TRACKER_INFO[m].label}: ${CLASSIC_TRACKER_INFO[m].hint}`).join(" ") +
  " MOT trackers (motion model; sleap-nn >= " +
  MIN_SLEAP_NN_MOT_TRACKER_VERSION +
  "): " +
  MOT_TRACKERS.map((m) => `${MOT_TRACKER_INFO[m].label}: ${MOT_TRACKER_INFO[m].hint}`).join(" ");

/** Whether `appearanceThreshold` is a usable value (null = preset, "auto", or a cosine in [-1, 1]). */
export function isAppearanceThresholdValue(value: unknown): value is number | "auto" | null {
  return (
    value === null ||
    value === "auto" ||
    (typeof value === "number" && Number.isFinite(value) && value >= -1 && value <= 1)
  );
}

/**
 * Saved tracker settings whose value must be one of a few (an older app saved
 * "simple" / "flow" / "kalman"; a MOT tracker name is new), or may be a string
 * next to a number (appearance threshold "auto"). Used by the remembered
 * settings, panel-wide and per skeleton.
 */
export const TRACKER_VALUE_CHECKS: Record<string, (v: unknown) => boolean> = {
  trackerMethod: isTrackerMethod,
  motSimilarity: (v) => (MOT_SIMILARITIES as readonly unknown[]).includes(v),
  candidatesMethod: (v) => (CANDIDATES_METHODS as readonly unknown[]).includes(v),
  appearanceThreshold: isAppearanceThresholdValue,
};

/** A 1-node skeleton has no box or spread: MOT OKS / IoU fall back to the preset (centroid distance). */
export function motSimilarityForNodeCount(similarity: MotSimilarity, nodeCount: number | undefined): MotSimilarity {
  return nodeCount === 1 && (similarity === "oks" || similarity === "iou") ? "auto" : similarity;
}

/**
 * Whether a run sends `--tracking`. sleap-nn's tracker works on poses and
 * masks, and rejects a box detector's output ("Tracking is not supported for
 * bounding-box detectors"), so a detector-only run never asks for it
 * (track-only runs have no model). A Centroid Only run that writes centroids
 * can't be tracked either: sleap-nn tracks instances ("Tracking is
 * incompatible with emit_centroid=...").
 */
export function runTracks(
  config: Pick<InferenceConfig, "tracking" | "trackOnly" | "pipeline" | "centroidOutput">,
): boolean {
  const canTrack =
    config.trackOnly ||
    (config.pipeline !== "bbox" && !(config.pipeline === "centroid" && config.centroidOutput === "centroid"));
  return config.tracking && canTrack;
}

/** Whether the classic tracker reads `appearanceWeight` (no motion model: sleap-nn refuses the blend with flow / Kalman). */
export function classicBlendsAppearance(config: Pick<InferenceConfig, "trackerMethod" | "appearanceWeight">): boolean {
  return config.trackerMethod === "simple" && config.appearanceWeight > 0;
}

const MOT_SCORING_METHOD: Record<Exclude<MotSimilarity, "auto">, string> = {
  oks: "oks",
  iou: "iou",
  centroid: "euclidean_dist",
};

/**
 * The `predict` flags for a MOT tracker run (after `--tracking`): the tracker,
 * the options set (each null = preset, no flag), and nothing of the classic
 * tracker's (sleap-nn refuses those).
 */
export function motTrackingArgs(config: InferenceConfig): string[] {
  const tracker = config.trackerMethod as MotTrackerName;
  const args = ["--tracker", tracker];
  // A config saved before these options existed lacks them: missing = default.
  const similarity = config.motSimilarity ?? "auto";
  if (similarity !== "auto") {
    args.push("--scoring_method", MOT_SCORING_METHOD[similarity]);
  }
  if (config.maxTracks != null) args.push("--max_tracks", String(config.maxTracks));
  const numeric: [keyof InferenceConfig, string][] = [
    ["trackBuffer", "--track_buffer"],
    ["minHits", "--min_hits"],
    ["trackHighThreshold", "--track_high_threshold"],
    ["trackLowThreshold", "--track_low_threshold"],
    ["newTrackThreshold", "--new_track_threshold"],
    ["minMatchSimilarity", "--min_match_similarity"],
  ];
  for (const [key, flag] of numeric) {
    const value = config[key];
    if (typeof value === "number" && Number.isFinite(value)) args.push(flag, String(value));
  }
  // Only the appearance trackers read it; sleap-nn refuses it for the others.
  if (MOT_TRACKER_INFO[tracker].appearance && config.appearanceThreshold != null) {
    args.push("--appearance_threshold", String(config.appearanceThreshold));
  }
  // Only OKS reads it; sleap-nn refuses it with any other similarity.
  if (similarity === "oks" && config.oksStddev != null) {
    args.push("--oks_stddev", String(config.oksStddev));
  }
  if (config.linkTracklets) args.push("--link_tracklets");
  return args;
}

/**
 * The classic tracker's flags beyond its original set, each sent only when
 * set (so a default run's argv is unchanged).
 */
export function classicTrackingExtraArgs(config: InferenceConfig): string[] {
  const args: string[] = [];
  // A config saved before these options existed lacks them: missing = default.
  const candidates = config.candidatesMethod ?? "auto";
  if (candidates !== "auto") args.push("--candidates_method", candidates);
  // OKS is the only score that reads it.
  if (config.similarityMethod === "oks" && config.oksStddev != null) {
    args.push("--oks_stddev", String(config.oksStddev));
  }
  if (classicBlendsAppearance(config)) {
    args.push("--appearance_weight", String(config.appearanceWeight));
    if (config.euclideanScale != null) args.push("--euclidean_scale", String(config.euclideanScale));
  }
  if (config.linkTracklets) args.push("--link_tracklets");
  return args;
}

/** A tracker option that needs a newer sleap-nn than some installs have. */
interface VersionedOption {
  label: string;
  minVersion: string;
}

/** The options `config` sends that need a sleap-nn newer than the app's `predict` floor. */
export function versionedTrackerOptions(config: InferenceConfig): VersionedOption[] {
  if (!runTracks(config)) return [];
  const out: VersionedOption[] = [];
  if (isMotTracker(config.trackerMethod)) {
    out.push({ label: `${trackerLabel(config.trackerMethod)} tracker`, minVersion: MIN_SLEAP_NN_MOT_TRACKER_VERSION });
  }
  if (config.linkTracklets) out.push({ label: "Identity linking", minVersion: MIN_SLEAP_NN_MOT_TRACKER_VERSION });
  if (!isMotTracker(config.trackerMethod) && classicBlendsAppearance(config)) {
    out.push({ label: "Appearance weight", minVersion: MIN_SLEAP_NN_APPEARANCE_WEIGHT_VERSION });
  }
  return out;
}

/**
 * Why the local sleap-nn can't run these tracker options (it would stop with a
 * usage error), or null. An unknown version isn't blocked. `configs` is one
 * config per run (several skeletons: one per skeleton).
 */
export function localTrackerOptionsProblem(
  configs: readonly InferenceConfig[],
  sleapNnVersion: string | null | undefined,
): string | null {
  const tooNew = new Map<string, string>();
  for (const cfg of configs) {
    for (const opt of versionedTrackerOptions(cfg)) {
      const cmp = comparePep440Versions(sleapNnVersion, opt.minVersion);
      if (cmp !== null && cmp < 0) tooNew.set(opt.label, opt.minVersion);
    }
  }
  if (tooNew.size === 0) return null;
  const labels = [...tooNew.keys()];
  const need = [...new Set(tooNew.values())].sort((a, b) => comparePep440Versions(b, a) ?? 0)[0];
  const verb = labels.length === 1 ? "requires" : "require";
  return (
    `${labels.join(", ")} ${verb} sleap-nn >= ${need} (installed: ${sleapNnVersion}). ` +
    "Update sleap-nn in the Environment panel, or pick the classic tracker."
  );
}

/**
 * Why sleap-nn would refuse this run's tracking settings, when the app can
 * tell up front (or null):
 *
 *  - Appearance (an appearance MOT tracker, or the classic appearance weight)
 *    needs re-ID vectors from an embedding model. Pose models don't produce
 *    them, so only a Track only run on predictions that carry them can work.
 *    (The classic blend would otherwise fail after the whole inference.)
 *  - The classic appearance weight on a distance score needs a Euclidean scale.
 *
 * `nodeCount`: the skeleton's node count when known (1 node: scored by distance).
 */
export function trackingSettingsProblem(config: InferenceConfig, nodeCount?: number): string | null {
  if (!runTracks(config)) return null;
  const mot = isMotTracker(config.trackerMethod);
  const blend = !mot && classicBlendsAppearance(config);
  if (!config.trackOnly && (isAppearanceTracker(config.trackerMethod) || blend)) {
    const what = mot ? `The ${trackerLabel(config.trackerMethod)} tracker` : "Appearance weight";
    return (
      `${what} needs re-ID vectors from an embedding model, which pose models don't produce. ` +
      (mot ? "Pick SORT, ByteTrack or OC-SORT, " : "Set Appearance weight to 0, ") +
      "or use Track only on predictions that already carry them."
    );
  }
  if (isMotTracker(config.trackerMethod)) {
    // sleap-nn checks the resolved values: an override against the other's preset counts.
    const preset = MOT_TRACKER_INFO[config.trackerMethod].preset;
    const high = config.trackHighThreshold ?? preset.trackHighThreshold;
    const low = config.trackLowThreshold ?? preset.trackLowThreshold;
    if (low > high) {
      return `Low score threshold (${low}) must not be above the high score threshold (${high}).`;
    }
  }
  const distanceScore =
    config.similarityMethod === "centroids" || config.similarityMethod === "euclidean_dist" || nodeCount === 1;
  if (blend && distanceScore && config.euclideanScale == null) {
    return "Appearance weight with a distance similarity needs a Euclidean scale (the typical distance, in pixels, an animal moves between frames).";
  }
  return null;
}
