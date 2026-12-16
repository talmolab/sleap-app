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
 *
 * Everything about each new field (label, hint, range, placeholder, when it
 * shows) is in {@link TRACKER_FIELDS}: the Inference panel, Full
 * Configuration, the remembered-settings sanitizers and the settings import
 * all read it, so they can't drift apart.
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
/**
 * First sleap-nn that tracks a box detector's output: the boxes themselves,
 * matched by their overlap (IoU). Older versions refuse `--tracking` with a
 * detector ("Tracking is not supported for bounding-box detectors").
 */
export const MIN_SLEAP_NN_BBOX_TRACKING_VERSION = "0.4.0a6";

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
  "motOksStddev",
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
  motOksStddev: null,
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

// ── Node count ────────────────────────────────────────────────────────────────

/** Whether the classic `method` can score a skeleton with `nodeCount` nodes. */
export function similarityAllowed(method: InferenceConfig["similarityMethod"], nodeCount: number | undefined): boolean {
  return !(nodeCount === 1 && (method === "oks" || method === "iou"));
}

/**
 * The classic similarity a skeleton's run actually uses. A 1-node skeleton (a
 * pellet) has no box or spread: sleap-nn's OKS and IoU scoring crash on a
 * single point (0.3.5: AxisError in OKS's bbox area), so it's matched by point
 * distance.
 */
export function similarityForNodeCount(
  method: InferenceConfig["similarityMethod"],
  nodeCount: number | undefined,
): InferenceConfig["similarityMethod"] {
  return similarityAllowed(method, nodeCount) ? method : "euclidean_dist";
}

/** A 1-node skeleton has no box or spread: MOT OKS / IoU fall back to the preset (centroid distance). */
export function motSimilarityForNodeCount(similarity: MotSimilarity, nodeCount: number | undefined): MotSimilarity {
  return nodeCount === 1 && (similarity === "oks" || similarity === "iou") ? "auto" : similarity;
}

/**
 * `config` as a run on a skeleton with `nodeCount` nodes uses it: a 1-node
 * skeleton's OKS / IoU similarity (either family) becomes point distance. The
 * panel shows, and the run sends, these values.
 */
export function configForNodeCount<T extends Pick<InferenceConfig, "similarityMethod" | "motSimilarity">>(
  config: T,
  nodeCount: number | undefined,
): T {
  if (nodeCount !== 1) return config;
  return {
    ...config,
    similarityMethod: similarityForNodeCount(config.similarityMethod, nodeCount),
    motSimilarity: motSimilarityForNodeCount(config.motSimilarity ?? "auto", nodeCount),
  };
}

// ── The field table ───────────────────────────────────────────────────────────

/** What a tracker field's visibility, placeholder and hint depend on. */
export interface TrackerFieldContext {
  trackerMethod: TrackerMethod;
  similarityMethod: InferenceConfig["similarityMethod"];
  motSimilarity: MotSimilarity;
  appearanceWeight: number;
  /** Max tracks; null = no limit. */
  maxTracks: number | null;
  /** The skeleton's node count, when known (1 = matched by point distance only). */
  nodeCount?: number;
}

/** Where a field sits: the main tracking rows, or a tracker family's Advanced group. */
export type TrackerFieldGroup = "main" | "mot" | "classic";

type NumberKey =
  | "trackBuffer"
  | "minHits"
  | "trackHighThreshold"
  | "trackLowThreshold"
  | "newTrackThreshold"
  | "minMatchSimilarity"
  | "appearanceThreshold"
  | "motOksStddev"
  | "oksStddev"
  | "appearanceWeight"
  | "euclideanScale";

interface FieldBase<K extends TrackerOptionKey> {
  key: K;
  /** The element id in Full Configuration (its search jumps there). */
  id: string;
  label: string;
  hint: (ctx: TrackerFieldContext) => string;
  group: TrackerFieldGroup;
  /** Whether the field shows (tracking on). Hidden fields aren't sent either. */
  visible: (ctx: TrackerFieldContext) => boolean;
  /** Extra Full Configuration search words. */
  aliases?: readonly string[];
}

export interface TrackerNumberField extends FieldBase<NumberKey> {
  kind: "number";
  /** Empty is a value (null: the preset / sleap-nn's default, no flag). */
  nullable: boolean;
  integer?: boolean;
  min: number;
  /** Omitted: no upper bound. */
  max?: number;
  step: number;
  placeholder?: (ctx: TrackerFieldContext) => string;
}

export interface TrackerSelectField extends FieldBase<"motSimilarity" | "candidatesMethod"> {
  kind: "select";
  /** The value the select shows for the stored `value` (default: the same). */
  shown?: (value: string, ctx: TrackerFieldContext) => string;
  options: readonly { value: string; label: string; disabled?: (ctx: TrackerFieldContext) => boolean }[];
}

export interface TrackerToggleField extends FieldBase<"linkTracklets"> {
  kind: "toggle";
  /** On and locked: sleap-nn always does it here. */
  implied: (ctx: TrackerFieldContext) => boolean;
}

export type TrackerField = TrackerNumberField | TrackerSelectField | TrackerToggleField;

const mot = (ctx: TrackerFieldContext) => isMotTracker(ctx.trackerMethod);
const presetOf = (ctx: TrackerFieldContext) => (isMotTracker(ctx.trackerMethod) ? MOT_TRACKER_INFO[ctx.trackerMethod].preset : null);
const presetText = (key: keyof Omit<MotPreset, "appearanceThreshold">) => (ctx: TrackerFieldContext) =>
  String(presetOf(ctx)?.[key] ?? "");
const motUses = (ctx: TrackerFieldContext) => motSimilarityForNodeCount(ctx.motSimilarity, ctx.nodeCount);
const classicUses = (ctx: TrackerFieldContext) => similarityForNodeCount(ctx.similarityMethod, ctx.nodeCount);
/** The classic appearance blend on a distance score needs a Euclidean scale. */
const distanceScore = (ctx: TrackerFieldContext) => {
  const s = classicUses(ctx);
  return s === "centroids" || s === "euclidean_dist";
};
const UNIT = { min: 0, max: 1, step: 0.05 } as const;
const OKS_SPREAD = "Per-keypoint spread of the OKS score: larger tolerates more movement between frames.";

/**
 * Every field this module adds, in display order within each group. A field
 * that isn't visible for the current settings isn't sent either (the argv and
 * the Connect job spec use the same conditions).
 */
export const TRACKER_FIELDS: readonly TrackerField[] = [
  {
    kind: "select",
    key: "motSimilarity",
    id: "field-similarity",
    label: "Similarity",
    group: "main",
    hint: () =>
      "Geometric similarity for matching detections to tracks. Preset: IoU of the pose boxes (centroid distance for a 1-node skeleton). OKS uses keypoint positions; IoU the pose bounding boxes; Centroid the distance between centers.",
    visible: mot,
    // 1 node: OKS / IoU can't score a point, so the run uses the preset.
    shown: (value, ctx) => motSimilarityForNodeCount(value as MotSimilarity, ctx.nodeCount),
    options: [
      { value: "auto", label: "Preset" },
      { value: "oks", label: "OKS", disabled: (ctx) => ctx.nodeCount === 1 },
      { value: "iou", label: "IoU", disabled: (ctx) => ctx.nodeCount === 1 },
      { value: "centroid", label: "Centroid dist." },
    ],
  },
  {
    kind: "toggle",
    key: "linkTracklets",
    id: "field-linktracklets",
    label: "Identity linking",
    group: "main",
    aliases: ["link tracklets", "re-identification"],
    implied: (ctx) => mot(ctx) && ctx.maxTracks != null,
    hint: (ctx) =>
      mot(ctx) && ctx.maxTracks != null
        ? "On: a MOT tracker with a known number of animals (Max tracks) always links identities."
        : "Runs at the end of each video: re-joins tracks broken by gaps or occlusions (by appearance where re-ID vectors allow, else by position) and fixes identity swaps at crossings. With Max tracks set, keeps at most that many tracks per video. Needs sleap-nn ≥ " +
          MIN_SLEAP_NN_MOT_TRACKER_VERSION +
          ".",
    visible: () => true,
  },
  {
    kind: "number",
    key: "trackBuffer",
    id: "field-trackbuffer",
    label: "Track buffer",
    group: "mot",
    hint: () => "Frames a lost track is kept for re-association.",
    visible: mot,
    nullable: true,
    integer: true,
    min: 0,
    step: 1,
    placeholder: presetText("trackBuffer"),
  },
  {
    kind: "number",
    key: "minHits",
    id: "field-minhits",
    label: "Min hits",
    group: "mot",
    hint: () => "Matches before a new track is confirmed; its earlier detections are then labeled too.",
    visible: mot,
    nullable: true,
    integer: true,
    min: 1,
    step: 1,
    placeholder: presetText("minHits"),
  },
  {
    kind: "number",
    key: "trackHighThreshold",
    id: "field-trackhighthreshold",
    label: "High score threshold",
    group: "mot",
    hint: () => "Detection score (mean point confidence) above which a detection is high-confidence, 0–1.",
    visible: mot,
    nullable: true,
    ...UNIT,
    placeholder: presetText("trackHighThreshold"),
  },
  {
    kind: "number",
    key: "trackLowThreshold",
    id: "field-tracklowthreshold",
    label: "Low score threshold",
    group: "mot",
    hint: () => "Detections scoring at or below this are ignored, 0–1. Must not be above the high score threshold.",
    visible: mot,
    nullable: true,
    ...UNIT,
    placeholder: presetText("trackLowThreshold"),
  },
  {
    kind: "number",
    key: "newTrackThreshold",
    id: "field-newtrackthreshold",
    label: "New-track threshold",
    group: "mot",
    hint: () => "Minimum score for an unmatched detection to start a track, 0–1.",
    visible: mot,
    nullable: true,
    ...UNIT,
    placeholder: presetText("newTrackThreshold"),
  },
  {
    kind: "number",
    key: "minMatchSimilarity",
    id: "field-minmatchsimilarity",
    label: "Min match similarity",
    group: "mot",
    hint: () => "Minimum geometric similarity (IoU / OKS / centroid, 0–1) for a first-stage match.",
    visible: mot,
    nullable: true,
    ...UNIT,
    placeholder: presetText("minMatchSimilarity"),
  },
  {
    kind: "number",
    key: "appearanceThreshold",
    id: "field-appearancethreshold",
    label: "Appearance threshold",
    group: "mot",
    aliases: ["re-id", "embedding"],
    hint: () =>
      "Minimum cosine similarity (-1 to 1) for appearance to support a match. Empty: Auto, calibrated per video; appearance isn't used where it doesn't tell the animals apart.",
    visible: (ctx) => isAppearanceTracker(ctx.trackerMethod),
    nullable: true,
    min: -1,
    max: 1,
    step: 0.05,
    placeholder: () => "Auto",
  },
  {
    kind: "number",
    key: "motOksStddev",
    id: "field-motoksstddev",
    label: "OKS stddev",
    group: "mot",
    hint: () => `${OKS_SPREAD} Empty: sleap-nn's default for the MOT trackers (0.1).`,
    visible: (ctx) => mot(ctx) && motUses(ctx) === "oks",
    nullable: true,
    // sleap-nn: "oks_stddev must be a finite number > 0".
    min: 0.005,
    step: 0.005,
    placeholder: () => "0.1",
  },
  {
    kind: "select",
    key: "candidatesMethod",
    id: "field-candidates",
    label: "Candidates",
    group: "classic",
    aliases: ["candidates method", "fixed window", "local queues"],
    hint: () =>
      "Which past instances are match candidates. Fixed window: those of the last Window size frames. Local queues: the last Window size instances of each track, more robust to track breaks and occlusions. Auto: Local queues when Max tracks is set, else Fixed window (with Max tracks set, sleap-nn always uses Local queues).",
    visible: (ctx) => !mot(ctx),
    options: [
      { value: "auto", label: "Auto" },
      { value: "fixed_window", label: "Fixed window" },
      { value: "local_queues", label: "Local queues" },
    ],
  },
  {
    kind: "number",
    key: "oksStddev",
    id: "field-oksstddev",
    label: "OKS stddev",
    group: "classic",
    hint: () => `${OKS_SPREAD} Empty: sleap-nn's default for the classic tracker (0.025).`,
    visible: (ctx) => !mot(ctx) && classicUses(ctx) === "oks",
    nullable: true,
    // sleap-nn: "oks_stddev must be a finite number > 0".
    min: 0.005,
    step: 0.005,
    placeholder: () => "0.025",
  },
  {
    kind: "number",
    key: "appearanceWeight",
    id: "field-appearanceweight",
    label: "Appearance weight",
    group: "classic",
    aliases: ["re-id", "embedding"],
    hint: () =>
      "Blends appearance (re-ID vector cosine similarity) into the similarity score: 0 is geometry only, 0.15–0.5 uses appearance as a complementary cue, 1 is appearance only. Needs re-ID vectors from an embedding model on the detections, so only Track only on predictions that carry them can use it. Simple method only (sleap-nn ≥ " +
      MIN_SLEAP_NN_APPEARANCE_WEIGHT_VERSION +
      ").",
    visible: (ctx) => ctx.trackerMethod === "simple",
    nullable: false,
    ...UNIT,
  },
  {
    kind: "number",
    key: "euclideanScale",
    id: "field-euclideanscale",
    label: "Euclidean scale (px)",
    group: "classic",
    hint: () =>
      "For the appearance blend on a distance similarity (Centroid / Euclidean, or a 1-node skeleton): the typical distance one animal moves between frames, in pixels. Needed there; ignored by OKS.",
    visible: (ctx) => ctx.trackerMethod === "simple" && ctx.appearanceWeight > 0 && classicUses(ctx) !== "iou",
    nullable: true,
    // sleap-nn: "euclidean_scale must be a positive number of pixels".
    min: 1,
    step: 1,
    placeholder: (ctx) => (distanceScore(ctx) ? "Needed" : "Unset"),
  },
];

/** The kind of table entry `key` has. */
type TrackerFieldFor<K extends TrackerField["key"]> = K extends TrackerSelectField["key"]
  ? TrackerSelectField
  : K extends TrackerToggleField["key"]
    ? TrackerToggleField
    : TrackerNumberField;

/** The table entry for `key`. */
export function trackerField<K extends TrackerField["key"]>(key: K): TrackerFieldFor<K> {
  const field = TRACKER_FIELDS.find((f) => f.key === key);
  if (!field) throw new Error(`No tracker field ${key}`);
  return field as TrackerFieldFor<K>;
}

/** The table's fields of `group` that show for `ctx`. */
export function visibleTrackerFields(group: TrackerFieldGroup, ctx: TrackerFieldContext): TrackerField[] {
  return TRACKER_FIELDS.filter((f) => f.group === group && f.visible(ctx));
}

/** The field context of a config (or a panel's tracking values). */
export function trackerFieldContext(
  v: Pick<InferenceConfig, "trackerMethod" | "similarityMethod" | "motSimilarity" | "appearanceWeight" | "maxTracks">,
  nodeCount?: number,
): TrackerFieldContext {
  return {
    trackerMethod: v.trackerMethod,
    similarityMethod: v.similarityMethod,
    motSimilarity: v.motSimilarity ?? "auto",
    appearanceWeight: v.appearanceWeight ?? 0,
    maxTracks: v.maxTracks,
    nodeCount,
  };
}

/** A number field's allowed range (shared by the inputs, the remembered settings and the settings import). */
export interface TrackerNumberRange {
  min: number;
  max: number;
  int?: boolean;
}

/** Each number field's range, by key. */
export const TRACKER_NUMBER_RANGES = Object.fromEntries(
  TRACKER_FIELDS.filter((f): f is TrackerNumberField => f.kind === "number").map((f) => [
    f.key,
    { min: f.min, max: f.max ?? Infinity, ...(f.integer ? { int: true } : {}) },
  ]),
) as Record<NumberKey, TrackerNumberRange>;

function inRange(value: unknown, range: TrackerNumberRange): boolean {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= range.min &&
    value <= range.max &&
    (!range.int || Number.isInteger(value))
  );
}

/** Whether `appearanceThreshold` is a usable value (null = preset, "auto", or a cosine in [-1, 1]). */
export function isAppearanceThresholdValue(value: unknown): value is number | "auto" | null {
  return value === null || value === "auto" || inRange(value, TRACKER_NUMBER_RANGES.appearanceThreshold);
}

/**
 * What a remembered value of each tracker setting must be (panel-wide and per
 * skeleton): one of a few names (an older app saved "simple" / "flow" /
 * "kalman"; a MOT tracker name is new), or a number in the field's range
 * (null where empty is a value). Anything else falls back to the default.
 */
export const TRACKER_VALUE_CHECKS: Record<string, (v: unknown) => boolean> = {
  trackerMethod: isTrackerMethod,
  motSimilarity: (v) => (MOT_SIMILARITIES as readonly unknown[]).includes(v),
  candidatesMethod: (v) => (CANDIDATES_METHODS as readonly unknown[]).includes(v),
  linkTracklets: (v) => typeof v === "boolean",
  ...Object.fromEntries(
    TRACKER_FIELDS.filter((f): f is TrackerNumberField => f.kind === "number").map((f) => [
      f.key,
      (v: unknown) => (f.nullable && v === null) || inRange(v, TRACKER_NUMBER_RANGES[f.key]),
    ]),
  ),
  appearanceThreshold: isAppearanceThresholdValue,
};

// ── What a run sends ──────────────────────────────────────────────────────────

/**
 * Whether a run sends `--tracking`. A Centroid Only run that writes centroids
 * can't be tracked: sleap-nn tracks instances ("Tracking is incompatible with
 * emit_centroid=..."). A box detector's run tracks its boxes (sleap-nn >=
 * {@link MIN_SLEAP_NN_BBOX_TRACKING_VERSION}; see {@link tracksBoxes}).
 */
export function runTracks(
  config: Pick<InferenceConfig, "tracking" | "trackOnly" | "pipeline" | "centroidOutput">,
): boolean {
  const canTrack = config.trackOnly || !(config.pipeline === "centroid" && config.centroidOutput === "centroid");
  return config.tracking && canTrack;
}

/**
 * Whether the run tracks bounding boxes: a box detector alone predicts boxes
 * and no pose, and sleap-nn then tracks the boxes by their overlap (IoU). A
 * Top-Down (Box Crops) run tracks its poses; each box takes its pose's track.
 */
export function tracksBoxes(config: Pick<InferenceConfig, "trackOnly" | "pipeline">): boolean {
  return !config.trackOnly && config.pipeline === "bbox";
}

/** What tracking boxes means, for hints. */
export const BOX_TRACKING_NOTE =
  "Boxes are matched across frames by how much they overlap (IoU); each box keeps its track's color.";

/**
 * `config` as a box detector's run sends it: boxes are matched by IoU (sleap-nn
 * refuses another classic similarity on boxes), and the pose-only clean-ups
 * (connect breaks, pre-cull, clean-up count) are left out, as sleap-nn refuses
 * them on boxes. Settings saved for pose runs then can't break a box run.
 * Other runs: `config` itself.
 */
export function configForBoxTracking<
  T extends Pick<
    InferenceConfig,
    | "trackOnly"
    | "pipeline"
    | "similarityMethod"
    | "connectSingleBreaks"
    | "trackingPreCullToTarget"
    | "trackingCleanInstanceCount"
  >,
>(config: T): T {
  if (!tracksBoxes(config)) return config;
  return {
    ...config,
    similarityMethod: "iou",
    connectSingleBreaks: false,
    trackingPreCullToTarget: false,
    trackingCleanInstanceCount: null,
  };
}

/** Whether the classic tracker reads `appearanceWeight` (no motion model: sleap-nn refuses the blend with flow / Kalman). */
export function classicBlendsAppearance(config: Pick<InferenceConfig, "trackerMethod" | "appearanceWeight">): boolean {
  return config.trackerMethod === "simple" && config.appearanceWeight > 0;
}

/** sleap-nn's `--scoring_method` value for a MOT similarity. */
export const MOT_SCORING_METHOD: Record<Exclude<MotSimilarity, "auto">, "oks" | "iou" | "euclidean_dist"> = {
  oks: "oks",
  iou: "iou",
  centroid: "euclidean_dist",
};

/**
 * One tracker setting as sleap-nn takes it: the flag's name without `--`
 * (which is also the Connect job-spec field's name) and its value (`true` = a
 * bare switch). The local argv and the remote job spec are both built from
 * these lists, so they always send the same settings.
 */
export type TrackerFlag = readonly [name: string, value: string | number | true];

/**
 * A MOT tracker run's settings (after `--tracking`): the tracker, the options
 * set (each null = preset, nothing sent), and nothing of the classic
 * tracker's (sleap-nn refuses those).
 */
export function motTrackingFlags(config: InferenceConfig): TrackerFlag[] {
  const tracker = config.trackerMethod as MotTrackerName;
  const flags: TrackerFlag[] = [["tracker", tracker]];
  // A config saved before these options existed lacks them: missing = default.
  const similarity = config.motSimilarity ?? "auto";
  if (similarity !== "auto") flags.push(["scoring_method", MOT_SCORING_METHOD[similarity]]);
  if (config.maxTracks != null) flags.push(["max_tracks", config.maxTracks]);
  const numeric: [keyof InferenceConfig, string][] = [
    ["trackBuffer", "track_buffer"],
    ["minHits", "min_hits"],
    ["trackHighThreshold", "track_high_threshold"],
    ["trackLowThreshold", "track_low_threshold"],
    ["newTrackThreshold", "new_track_threshold"],
    ["minMatchSimilarity", "min_match_similarity"],
  ];
  for (const [key, name] of numeric) {
    const value = config[key];
    if (typeof value === "number" && Number.isFinite(value)) flags.push([name, value]);
  }
  // Only the appearance trackers read it; sleap-nn refuses it for the others.
  if (MOT_TRACKER_INFO[tracker].appearance && config.appearanceThreshold != null) {
    flags.push(["appearance_threshold", config.appearanceThreshold]);
  }
  // Only OKS reads it; sleap-nn refuses it with any other similarity.
  if (similarity === "oks" && config.motOksStddev != null) flags.push(["oks_stddev", config.motOksStddev]);
  if (config.linkTracklets) flags.push(["link_tracklets", true]);
  return flags;
}

/**
 * The classic tracker's settings beyond its original set, each sent only
 * when set (so a default run sends exactly what it always did).
 */
export function classicTrackingExtraFlags(config: InferenceConfig): TrackerFlag[] {
  const flags: TrackerFlag[] = [];
  // A config saved before these options existed lacks them: missing = default.
  const candidates = config.candidatesMethod ?? "auto";
  if (candidates !== "auto") flags.push(["candidates_method", candidates]);
  // OKS is the only score that reads it.
  if (config.similarityMethod === "oks" && config.oksStddev != null) flags.push(["oks_stddev", config.oksStddev]);
  if (classicBlendsAppearance(config)) {
    flags.push(["appearance_weight", config.appearanceWeight]);
    if (config.euclideanScale != null) flags.push(["euclidean_scale", config.euclideanScale]);
  }
  if (config.linkTracklets) flags.push(["link_tracklets", true]);
  return flags;
}

function flagsToArgs(flags: readonly TrackerFlag[]): string[] {
  return flags.flatMap(([name, value]) => (value === true ? [`--${name}`] : [`--${name}`, String(value)]));
}

/** {@link motTrackingFlags} as `predict` arguments. */
export function motTrackingArgs(config: InferenceConfig): string[] {
  return flagsToArgs(motTrackingFlags(config));
}

/** {@link classicTrackingExtraFlags} as `predict` arguments. */
export function classicTrackingExtraArgs(config: InferenceConfig): string[] {
  return flagsToArgs(classicTrackingExtraFlags(config));
}

// ── sleap-nn versions ─────────────────────────────────────────────────────────

/** A tracker option that needs a newer sleap-nn than some installs have. */
export interface VersionedOption {
  label: string;
  minVersion: string;
  /** How to run without it, e.g. "pick the classic tracker". */
  without: string;
}

/** The options `config` sends that need a sleap-nn newer than the app's `predict` floor. */
export function versionedTrackerOptions(config: InferenceConfig): VersionedOption[] {
  if (!runTracks(config)) return [];
  const out: VersionedOption[] = [];
  if (isMotTracker(config.trackerMethod)) {
    out.push({
      label: `${trackerLabel(config.trackerMethod)} tracker`,
      minVersion: MIN_SLEAP_NN_MOT_TRACKER_VERSION,
      without: "pick the classic tracker",
    });
  }
  if (config.linkTracklets) {
    out.push({ label: "Identity linking", minVersion: MIN_SLEAP_NN_MOT_TRACKER_VERSION, without: "turn Identity linking off" });
  }
  if (tracksBoxes(config)) {
    out.push({
      label: "Tracking a box detector's boxes",
      minVersion: MIN_SLEAP_NN_BBOX_TRACKING_VERSION,
      without: "turn tracking off",
    });
  }
  if (!isMotTracker(config.trackerMethod) && classicBlendsAppearance(config)) {
    out.push({
      label: "Appearance weight",
      minVersion: MIN_SLEAP_NN_APPEARANCE_WEIGHT_VERSION,
      without: "set Appearance weight to 0",
    });
  }
  return out;
}

/** The options of `configs` that `sleapNnVersion` is known to be too old for (unknown version: none). */
function tooNewOptions(configs: readonly InferenceConfig[], sleapNnVersion: string | null | undefined): VersionedOption[] {
  const byLabel = new Map<string, VersionedOption>();
  for (const cfg of configs) {
    for (const opt of versionedTrackerOptions(cfg)) {
      const cmp = comparePep440Versions(sleapNnVersion, opt.minVersion);
      if (cmp !== null && cmp < 0) byLabel.set(opt.label, opt);
    }
  }
  return [...byLabel.values()];
}

/** "<options> require(s) sleap-nn >= N" for `opts` (non-empty). */
function needsSentence(opts: readonly VersionedOption[]): string {
  const need = [...new Set(opts.map((o) => o.minVersion))].sort((a, b) => comparePep440Versions(b, a) ?? 0)[0];
  const verb = opts.length === 1 ? "requires" : "require";
  return `${opts.map((o) => o.label).join(", ")} ${verb} sleap-nn >= ${need}`;
}

/** "or pick the classic tracker" / "or turn Identity linking off": what drops each blocked option. */
function withoutClause(opts: readonly VersionedOption[]): string {
  // Picking the classic tracker drops a MOT tracker's options; linking still needs turning off.
  return `or ${[...new Set(opts.map((o) => o.without))].join(" and ")}`;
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
  const opts = tooNewOptions(configs, sleapNnVersion);
  if (opts.length === 0) return null;
  return (
    `${needsSentence(opts)} (installed: ${sleapNnVersion}). ` +
    `Update sleap-nn in the Environment panel, ${withoutClause(opts)}.`
  );
}

/**
 * The same for a Connect worker that applies these options: its sleap-nn
 * (from `worker.info`) is too old. An unknown version isn't blocked; the
 * worker then reports sleap-nn's own error.
 */
export function workerTrackerOptionsProblem(
  configs: readonly InferenceConfig[],
  workerSleapNnVersion: string | null | undefined,
): string | null {
  const opts = tooNewOptions(configs, workerSleapNnVersion);
  if (opts.length === 0) return null;
  return (
    `This worker runs sleap-nn ${workerSleapNnVersion}; ${needsSentence(opts)}. ` +
    `Update sleap-nn on the worker, ${withoutClause(opts)}.`
  );
}

/**
 * Why the legacy `track` command (sleap-nn < 0.3.2) can't take this config's
 * tracker options, or null. `track` has none of them; the run guard stops such
 * a run first, and the argv builder refuses it as a backstop.
 */
export function legacyTrackCommandProblem(config: InferenceConfig): string | null {
  const opts = versionedTrackerOptions(config);
  if (opts.length === 0) return null;
  return `${needsSentence(opts)}; the legacy \`sleap-nn track\` command has none of them.`;
}

// ── Settings sleap-nn refuses ─────────────────────────────────────────────────

/**
 * Why sleap-nn would refuse this run's tracking settings, when the app can
 * tell up front (or null). Applies wherever the options are applied: a local
 * run, or a Connect worker that applies them.
 *
 *  - Appearance (an appearance MOT tracker, or the classic appearance weight)
 *    needs re-ID vectors from an embedding model. Pose and box models don't
 *    produce them, so only a Track only run on predictions that carry them can
 *    work. (The classic blend would otherwise fail after the whole inference.)
 *  - A box detector's boxes can't be tracked by Flow or Kalman (they move
 *    keypoints).
 *  - A MOT tracker's low score threshold must not be above its high one.
 *  - The classic appearance weight on a distance score needs a Euclidean scale.
 *
 * `nodeCount`: the skeleton's node count when known (1 node: scored by distance).
 */
export function trackingSettingsProblem(requested: InferenceConfig, nodeCount?: number): string | null {
  if (!runTracks(requested)) return null;
  // As the run sends it (a box run is matched by IoU).
  const config = configForBoxTracking(requested);
  const motRun = isMotTracker(config.trackerMethod);
  if (tracksBoxes(config) && (config.trackerMethod === "flow" || config.trackerMethod === "kalman")) {
    return (
      `The ${trackerLabel(config.trackerMethod)} tracker moves keypoints, and a box detector predicts only boxes. ` +
      "Pick Simple, or a MOT tracker (they have a motion model for boxes)."
    );
  }
  const blend = !motRun && classicBlendsAppearance(config);
  if (!config.trackOnly && (isAppearanceTracker(config.trackerMethod) || blend)) {
    const what = motRun ? `The ${trackerLabel(config.trackerMethod)} tracker` : "Appearance weight";
    return (
      `${what} needs re-ID vectors from an embedding model, which pose and box models don't produce. ` +
      (motRun ? "Pick SORT, ByteTrack or OC-SORT, " : "Set Appearance weight to 0, ") +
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
  const similarity = similarityForNodeCount(config.similarityMethod, nodeCount);
  const distance = similarity === "centroids" || similarity === "euclidean_dist";
  if (blend && distance && config.euclideanScale == null) {
    return "Appearance weight with a distance similarity needs a Euclidean scale (the typical distance, in pixels, an animal moves between frames).";
  }
  return null;
}
