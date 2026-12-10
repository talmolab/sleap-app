/**
 * Advanced ▸ Export / Import preferences: a JSON file with the saved
 * preference stores, to back them up or move them to another computer.
 *
 * What goes in is an explicit list per store (`STORES`), never a whole saved
 * copy, so nothing private or local rides along:
 *
 * - no credentials: the SLEAP Share sign-in (`sleap-share:auth`), Connect
 *   pairings and identity keys, AI-app approvals
 * - no caches or recents: recent projects, remote-folder recents, the last
 *   sleap-nn version notified
 * - no project data: track colors
 * - nothing that names this computer's files or itself: the Python
 *   interpreter, shared folders, video path fixes, the Connect device name,
 *   folders pinned in the remote folder browser
 * - nothing about this computer's hardware or screen: the device and runtime
 *   inference uses, the accelerator, GPUs and workers training uses, window sizes
 * - no privacy or access choice, made on each computer: whether to share usage
 *   data, who can reach this computer, whether AI apps may control SLEAP
 * - no one-time prompts already dismissed here
 *
 * Importing lists what will change and asks first (with the consequence of
 * any change that widens access). Settings that have a row in Preferences
 * change through the registry as one undo step; the rest (panel layout,
 * per-skeleton inference settings, …) go through their store's own load
 * checks. Fields that hold an object of settings (`OBJECT_FIELDS`) are merged
 * into this computer's copy, so whatever the file leaves out stays as it is.
 * Fields this build doesn't know are ignored.
 */

import { APP_VERSION } from "@/lib/version";
import { downloadFile } from "@/lib/exportUtils";
import { toast } from "@/lib/notify";
import { confirmDialog } from "@/stores/confirmStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { useAppStore, PERSISTED_KEYS, PREFERENCES_STORAGE_KEY, type AppState } from "@/stores/appStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useRemoteBrowserStore } from "@/stores/remoteBrowserStore";
import {
  SKELETON_INFERENCE_SETTINGS_STORAGE_KEY,
  useSkeletonInferenceSettingsStore,
} from "@/stores/inferenceStore";
import { sanitizeModelExportDefaults, sanitizeTrainingDefaults } from "@/lib/computeDefaults";
import { resolveSavedInferenceSettings, sanitizeSavedInferenceSettings } from "@/lib/inferenceSettings";
import { resolveSkeletonInferenceSettings } from "@/lib/multiSkeletonInference";
import { CANDIDATES_METHODS, MOT_SIMILARITIES, TRACKER_METHODS } from "@/lib/trackerOptions";
import { DEFAULT_QC_SETTINGS, sanitizeQcSettings } from "@/lib/analyze/qc/settings";
import { SORT_LABELS } from "@/lib/remoteBrowser";
import { sanitizeOverrides } from "@/lib/shortcutEditing";
import { sameValue } from "./crossWindowStorage";
import { SETTINGS, formatValue, valuesEqual } from "./registry";
import { listNames } from "./reset";
import { isValueSetting, type ValueSetting } from "./types";

export const PREFERENCES_FILE_FORMAT = "sleap-app-preferences";
export const PREFERENCES_FILE_VERSION = 1;
export const PREFERENCES_FILE_NAME = "sleap-preferences.json";

/** App-store preferences that stay on this computer (see the module docs). */
export const APP_KEYS_NOT_EXPORTED: readonly (keyof AppState)[] = [
  "recentProjects",
  "trackColorOverrides",
  "videoPrefixSwaps",
  "shareUsageData",
  "usageDataNoticeSeen",
  "hasOptedIntoLatestChannel",
  "packagesSetupNudgeDismissed",
  "hasSeenLabelingHintsPrompt",
  "lastNotifiedAppUpdateVersion",
];

type AnyState = Record<string, unknown>;

interface StoreSpec {
  /** Its localStorage key, also its key in the file. */
  key: string;
  /** What it holds, for the import summary. */
  title: string;
  fields: readonly string[];
  read: () => AnyState;
  /** A field's value as the store would load it, where the store checks what it loads. */
  normalize?: (field: string, value: unknown) => unknown;
  /** Apply fields that have no Preferences row. */
  write: (patch: AnyState) => void;
}

function pick(state: AnyState, fields: readonly string[]): AnyState {
  return Object.fromEntries(fields.filter((f) => f in state).map((f) => [f, state[f]]));
}

/** Zustand `setState` for a store with these fields (types vary per store). */
function setter(store: { setState: (p: never) => void }) {
  return (patch: AnyState) => store.setState(patch as never);
}

/** `patch` through the app store's own load step, which repairs what an older or hand-edited file could get wrong. */
function loadedByAppStore(patch: AnyState): AnyState {
  const merge = useAppStore.persist.getOptions().merge;
  const merged = (merge ? merge(patch, useAppStore.getState()) : patch) as AnyState;
  return pick(merged, Object.keys(patch));
}

export const STORES: readonly StoreSpec[] = [
  {
    key: PREFERENCES_STORAGE_KEY,
    title: "SLEAP",
    fields: PERSISTED_KEYS.filter((k) => !APP_KEYS_NOT_EXPORTED.includes(k)) as string[],
    read: () => useAppStore.getState() as unknown as AnyState,
    normalize: (field, value) => loadedByAppStore({ [field]: value })[field],
    write: (patch) => useAppStore.setState(loadedByAppStore(patch) as Partial<AppState>),
  },
  {
    key: "sleap-app-environment",
    title: "Environment",
    fields: [
      "sleapNnChannel",
      "sleapNnChannelExplicitlySet",
      "sleapNnBranch",
      "sleapConnectChannel",
      "sleapConnectBranch",
    ],
    read: () => useEnvironmentStore.getState() as unknown as AnyState,
    write: setter(useEnvironmentStore),
  },
  {
    key: SKELETON_INFERENCE_SETTINGS_STORAGE_KEY,
    title: "Per-skeleton inference settings",
    fields: ["bySkeleton"],
    read: () => useSkeletonInferenceSettingsStore.getState() as unknown as AnyState,
    write: setter(useSkeletonInferenceSettingsStore),
  },
  {
    key: "sleap-app-remote-browser",
    title: "Remote folder browser",
    fields: ["view", "sort"],
    read: () => useRemoteBrowserStore.getState() as unknown as AnyState,
    write: setter(useRemoteBrowserStore),
  },
];

// ── Fields that hold an object of settings ──

interface ObjectField {
  /** What goes in the file. Default: the whole value. */
  forFile?: (value: unknown) => unknown;
  /**
   * The value to store: the file's `incoming` merged into `current`. Throws
   * when the file's value can't be used; calls `skip` with the name of a part
   * of it that can't.
   */
  merge: (incoming: unknown, current: unknown, skip: (part: string) => void) => unknown;
}

function isObject(v: unknown): v is AnyState {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function requireObject(v: unknown): AnyState {
  if (!isObject(v)) throw new Error("not a value this setting takes");
  return v;
}

function omit(state: AnyState, fields: readonly string[]): AnyState {
  return Object.fromEntries(Object.entries(state).filter(([k]) => !fields.includes(k)));
}

/** The values the Inference panel's fields take: a range for a number (`int`: whole), else the choices. */
const UNIT = { min: 0, max: 1 };
const COUNT = { min: 1, max: 100, int: true };
const AT_LEAST_0 = { min: 0, max: Infinity, int: true };
const AT_LEAST_1 = { min: 1, max: Infinity, int: true };
const INFERENCE_VALUES: Record<string, { min: number; max: number; int?: boolean } | readonly string[]> = {
  batchSize: { min: 1, max: 128, int: true },
  sampleCount: AT_LEAST_1,
  maxInstances: COUNT,
  peakThreshold: UNIT,
  integralPatchSize: { min: 3, max: 15, int: true },
  bboxNmsIou: UNIT,
  nPoints: { min: 1, max: 50, int: true },
  maxEdgeLengthRatio: UNIT,
  distPenaltyWeight: { min: 0, max: 10 },
  minLineScores: { min: -1, max: 1 },
  trackingWindowSize: COUNT,
  maxTracks: COUNT,
  robust: UNIT,
  minMatchPoints: AT_LEAST_0,
  minNewTrackPoints: AT_LEAST_0,
  trackingTargetInstanceCount: COUNT,
  trackingPreCullIouThreshold: UNIT,
  trackingCleanInstanceCount: COUNT,
  trackingCleanIouThreshold: UNIT,
  flowImgScale: { min: 0.1, max: 2 },
  flowWindowSize: { min: 3, max: 99, int: true },
  flowMaxLevels: { min: 1, max: 10, int: true },
  kfInitFrameCount: AT_LEAST_1,
  kfResetGapSize: AT_LEAST_1,
  filterThreshold: UNIT,
  filterMinVisibleNodes: AT_LEAST_0,
  filterMinVisibleNodeFraction: UNIT,
  filterMinMeanNodeScore: UNIT,
  filterMinInstanceScore: UNIT,
  filterMinCentroidDistance: { min: 0, max: Infinity },
  existingPredictions: ["clear_all", "replace", "keep"],
  trackerMethod: TRACKER_METHODS,
  motSimilarity: MOT_SIMILARITIES,
  candidatesMethod: CANDIDATES_METHODS,
  trackBuffer: AT_LEAST_0,
  minHits: AT_LEAST_1,
  trackHighThreshold: UNIT,
  trackLowThreshold: UNIT,
  newTrackThreshold: UNIT,
  minMatchSimilarity: UNIT,
  oksStddev: { min: 0, max: Infinity },
  appearanceWeight: UNIT,
  euclideanScale: { min: 0, max: Infinity },
  similarityMethod: ["oks", "iou", "centroids", "euclidean_dist"],
  matchingMethod: ["hungarian", "greedy"],
  scoringReduction: ["mean", "max", "robust_quantile"],
  kfTrackFeatures: ["centroid", "keypoints"],
  ensureChannels: ["auto", "rgb", "grayscale"],
  filterMethod: ["iou", "oks"],
};

/** Whether an inference setting's field could hold `value` (its type is checked elsewhere). */
function inferenceValueFits(key: string, value: unknown): boolean {
  const allowed = Object.hasOwn(INFERENCE_VALUES, key) ? INFERENCE_VALUES[key] : undefined;
  if (!allowed) return true;
  if (Array.isArray(allowed)) return allowed.includes(value);
  const { min, max, int } = allowed as { min: number; max: number; int?: boolean };
  return typeof value !== "number" || (value >= min && value <= max && (!int || Number.isInteger(value)));
}

/** `saved` without the inference settings whose fields couldn't hold their value. */
function fittingInference(saved: AnyState): AnyState {
  return Object.fromEntries(Object.entries(saved).filter(([k, v]) => inferenceValueFits(k, v)));
}

/** `current` with each of `keys` the file has and `sanitize` accepts as it is. */
function mergeAccepted(
  incoming: AnyState,
  current: AnyState,
  keys: readonly string[],
  sanitize: (raw: unknown) => object,
  skip: (part: string) => void,
): AnyState {
  const out = { ...current };
  for (const key of keys) {
    if (!(key in incoming)) continue;
    if (sameValue((sanitize({ ...current, [key]: incoming[key] }) as AnyState)[key], incoming[key])) {
      out[key] = incoming[key];
    } else skip(key);
  }
  return out;
}

/** Inference settings that only fit the computer they were made on. */
const INFERENCE_MACHINE_KEYS = ["device", "runtime"] as const;
/** The training defaults that aren't about one computer's hardware. */
const TRAINING_PORTABLE_KEYS = ["wandbEntity", "wandbProject"] as const;

const REMOTE_VIEWS = ["icons", "list", "columns"];

const OBJECT_FIELDS: Record<string, ObjectField> = {
  inferenceSettings: {
    // Every setting, so importing it says the same thing on any computer.
    forFile: (v) => (v === null ? null : omit({ ...resolveSavedInferenceSettings(v) }, INFERENCE_MACHINE_KEYS)),
    merge: (incoming, current, skip) => {
      const mine = sanitizeSavedInferenceSettings(current) as AnyState;
      // Null: every setting at its default.
      if (incoming === null) {
        const kept = pick(mine, INFERENCE_MACHINE_KEYS);
        return Object.keys(kept).length > 0 ? kept : null;
      }
      const theirs = omit(requireObject(incoming), INFERENCE_MACHINE_KEYS);
      const usable = sanitizeSavedInferenceSettings(fittingInference(theirs)) as AnyState;
      const known = resolveSavedInferenceSettings(null) as unknown as AnyState;
      for (const key of Object.keys(theirs)) if (key in known && !(key in usable)) skip(key);
      const merged = { ...mine, ...usable };
      return sameValue(resolveSavedInferenceSettings(merged), resolveSavedInferenceSettings(current)) ? current : merged;
    },
  },
  trainingDefaults: {
    forFile: (v) => pick(v as AnyState, TRAINING_PORTABLE_KEYS),
    merge: (incoming, current, skip) =>
      mergeAccepted(requireObject(incoming), current as AnyState, TRAINING_PORTABLE_KEYS, sanitizeTrainingDefaults, skip),
  },
  modelExportDefaults: {
    merge: (incoming, current, skip) =>
      mergeAccepted(
        requireObject(incoming),
        current as AnyState,
        Object.keys(current as AnyState),
        sanitizeModelExportDefaults,
        skip,
      ),
  },
  qcDefaultSettings: {
    merge: (incoming, current) => {
      // Null: SLEAP's built-in settings.
      if (incoming === null) return null;
      const theirs = requireObject(incoming);
      const base = sanitizeQcSettings(current ?? DEFAULT_QC_SETTINGS);
      const enabled = { ...base.enabled, ...(isObject(theirs.enabled) ? theirs.enabled : {}) };
      return sanitizeQcSettings({ ...base, ...theirs, enabled });
    },
  },
  bySkeleton: {
    // Added to this computer's: other skeletons keep their settings.
    merge: (incoming, current, skip) => {
      const out = { ...(current as AnyState) };
      for (const [skeleton, saved] of Object.entries(requireObject(incoming))) {
        const name = skeleton.split("|")[0] || "a skeleton";
        if (!isObject(saved)) {
          skip(name);
          continue;
        }
        // What can't be used stays as it is here, or at its default.
        const fits = fittingInference(saved);
        const mine = isObject(out[skeleton]) ? out[skeleton] : {};
        const merged = resolveSkeletonInferenceSettings({ ...mine, ...fits });
        for (const [key, value] of Object.entries(saved)) {
          if (Object.hasOwn(merged, key) && !sameValue((merged as unknown as AnyState)[key], value)) skip(`${name}: ${key}`);
        }
        out[skeleton] = merged;
      }
      return out;
    },
  },
  shortcutOverrides: {
    // The whole set of changed keys, as one. A set with no usable key doesn't
    // clear the ones here; an empty set does (no keys were changed there).
    merge: (incoming) => {
      const theirs = requireObject(incoming);
      const usable = sanitizeOverrides(theirs);
      if (Object.keys(theirs).length > 0 && Object.keys(usable).length === 0) {
        throw new Error("not a value this setting takes");
      }
      return usable;
    },
  },
  sort: {
    merge: (incoming, current) => {
      const s = requireObject(incoming);
      const ok =
        typeof s.key === "string" &&
        Object.hasOwn(SORT_LABELS, s.key) &&
        (s.dir === "asc" || s.dir === "desc") &&
        typeof s.foldersFirst === "boolean";
      if (!ok) throw new Error("not a value this setting takes");
      return { ...(current as AnyState), key: s.key, dir: s.dir, foldersFirst: s.foldersFirst };
    },
  },
};

export interface PreferencesFile {
  format: typeof PREFERENCES_FILE_FORMAT;
  version: number;
  app: string;
  exportedAt: string;
  stores: Record<string, AnyState>;
}

/** The preferences file's contents, from the live stores. */
export function buildPreferencesFile(now: Date = new Date()): PreferencesFile {
  const stores: Record<string, AnyState> = {};
  for (const spec of STORES) {
    const state = pick(spec.read(), spec.fields);
    for (const field of Object.keys(state)) {
      const forFile = OBJECT_FIELDS[field]?.forFile;
      if (forFile) state[field] = forFile(state[field]);
    }
    stores[spec.key] = JSON.parse(JSON.stringify(state)) as AnyState;
  }
  return {
    format: PREFERENCES_FILE_FORMAT,
    version: PREFERENCES_FILE_VERSION,
    app: APP_VERSION,
    exportedAt: now.toISOString(),
    stores,
  };
}

// ── Import ─────────────────────────────────────────────────────────

export interface ImportPlan {
  /** Changes to settings with a Preferences row (one undo step). */
  registry: { def: ValueSetting; value: unknown }[];
  /** Changes to other saved preferences, by store. */
  other: { spec: StoreSpec; field: string; value: unknown }[];
  /** Values that can't be used here, as "name: reason". */
  skipped: string[];
  /** What a change that widens access would allow (from the setting's `confirm`). */
  warnings: string[];
}

/**
 * The Preferences row for a store field, if one row holds the whole field.
 * (Several rows share an object field, each showing one of its settings.)
 */
function registryDef(storageKey: string, field: string): ValueSetting | undefined {
  const defs = SETTINGS.filter(
    (s): s is ValueSetting =>
      isValueSetting(s) && s.persisted?.storageKey === storageKey && s.persisted.path === field,
  );
  return defs.length === 1 ? defs[0] : undefined;
}

/** Why `value` doesn't fit a row's control, or null. */
function controlProblem(def: ValueSetting, value: unknown): string | null {
  const c = def.control;
  if (c.kind === "select") {
    // A searchable list (Git branches) may not be loaded, and can change.
    if (c.search) return typeof value === "string" && value !== "" ? null : "not a name";
    const options = typeof c.options === "function" ? c.options() : c.options;
    return options.some((o) => o.value === String(value)) ? null : "not one of its choices";
  }
  if (c.kind === "slider" || c.kind === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return "not a number";
    if (c.min !== undefined && value < c.min) return `less than ${c.min}`;
    if (c.max !== undefined && value > c.max) return `more than ${c.max}`;
  }
  return null;
}

/** Whether `value` has the same kind of shape as the field's current value. */
function sameKind(value: unknown, current: unknown): boolean {
  if (current === null || current === undefined) {
    return value === null || ["string", "number", "boolean"].includes(typeof value);
  }
  if (Array.isArray(current)) return Array.isArray(value);
  if (typeof current === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
  return typeof value === typeof current;
}

/** Parse a preferences file and work out what importing it would change. Throws on a file that isn't one. */
export function planImport(text: string): ImportPlan {
  let data: Partial<PreferencesFile>;
  try {
    // A "__proto__" key is never a setting, and assigning one changes an object's prototype.
    data = JSON.parse(text, (key, value: unknown) => (key === "__proto__" ? undefined : value)) as Partial<PreferencesFile>;
  } catch {
    throw new Error("This isn't a SLEAP preferences file (it isn't JSON).");
  }
  if (!data || data.format !== PREFERENCES_FILE_FORMAT || typeof data.stores !== "object" || data.stores === null) {
    throw new Error("This isn't a SLEAP preferences file.");
  }
  if (typeof data.version !== "number" || data.version > PREFERENCES_FILE_VERSION) {
    throw new Error("This preferences file is from a newer SLEAP. Update SLEAP to import it.");
  }
  const plan: ImportPlan = { registry: [], other: [], skipped: [], warnings: [] };
  for (const spec of STORES) {
    const saved = data.stores[spec.key];
    if (!saved || typeof saved !== "object") continue;
    const state = spec.read();
    for (const field of spec.fields) {
      if (!Object.hasOwn(saved, field)) continue;
      let value = (saved as AnyState)[field];
      const def = registryDef(spec.key, field);
      const name = def?.label ?? otherName(spec, field);
      const current = def?.persisted ? def.persisted.live() : state[field];
      if (valuesEqual(value, current)) continue;
      const object = OBJECT_FIELDS[field];
      if (object) {
        try {
          value = object.merge(value, current, (part) =>
            plan.skipped.push(`${name} (${part}): not a value this setting takes`),
          );
        } catch (e) {
          plan.skipped.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
      } else if (!sameKind(value, current) || (field === "view" && !REMOTE_VIEWS.includes(value as string))) {
        plan.skipped.push(`${name}: not a value this setting takes`);
        continue;
      }
      if (!def && spec.normalize) value = spec.normalize(field, value);
      if (sameValue(value, current)) continue;
      if (def) {
        const invalid = controlProblem(def, value) ?? def.validate?.(value);
        if (invalid) {
          plan.skipped.push(`${def.label}: ${invalid}`);
          continue;
        }
        const warning = def.confirm?.(value, def.get());
        if (warning) plan.warnings.push(`${def.label}: ${warning}`);
        plan.registry.push({ def, value });
      } else {
        plan.other.push({ spec, field, value });
      }
    }
  }
  return plan;
}

/** Friendly names for the app preferences without a Preferences row. */
const OTHER_NAMES: Record<string, string> = {
  shortcutOverrides: "keyboard shortcuts",
  panelOrder: "panel layout",
  hiddenPanels: "panel layout",
  sidebarCollapsed: "panel layout",
  sidebarOpenPanels: "panel layout",
  sidebarCollapsedSections: "panel layout",
  inferenceSettings: "inference settings",
  trainingDefaults: "training defaults",
  modelExportDefaults: "model export defaults",
  qcDefaultSettings: "Label QC defaults for new projects",
  bySkeleton: "per-skeleton inference settings",
};

function otherName(spec: StoreSpec, field: string): string {
  if (OTHER_NAMES[field]) return OTHER_NAMES[field];
  const words = field.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return spec.key === PREFERENCES_STORAGE_KEY ? words : `${spec.title.toLowerCase()} ${words}`;
}

/** The confirmation's text: what changes, what can't be used, what to know first. */
export function describePlan(plan: ImportPlan): string {
  const parts: string[] = [];
  if (plan.registry.length > 0) {
    const shown = plan.registry.map(({ def, value }) => ({
      label: `${def.label} (${formatValue(def, def.get())} → ${formatValue(def, value)})`,
    }));
    parts.push(
      `${plan.registry.length} setting${plan.registry.length === 1 ? "" : "s"} change: ${listNames(shown, 8)}.`,
    );
  }
  if (plan.other.length > 0) {
    const names = [...new Set(plan.other.map((o) => otherName(o.spec, o.field)))];
    parts.push(`Also changed: ${listNames(names.map((label) => ({ label })), 8)}. Undo doesn't cover these.`);
  }
  if (plan.warnings.length > 0) parts.push(plan.warnings.join("\n"));
  if (plan.skipped.length > 0) parts.push(`Not imported: ${plan.skipped.join("; ")}.`);
  return parts.join("\n\n");
}

/** Apply a plan: registry settings as one undo step, then the rest. */
export async function applyImport(plan: ImportPlan): Promise<void> {
  if (plan.registry.length > 0) {
    await usePreferencesStore.getState().applyMany(
      plan.registry.map(({ def, value }) => ({ id: def.id, value })),
      `Imported ${plan.registry.length} preference${plan.registry.length === 1 ? "" : "s"}`,
    );
  }
  const byStore = new Map<StoreSpec, AnyState>();
  for (const { spec, field, value } of plan.other) {
    byStore.set(spec, { ...(byStore.get(spec) ?? {}), [field]: value });
  }
  for (const [spec, patch] of byStore) spec.write(patch);
}

// ── Files ──────────────────────────────────────────────────────────

/** Save the file: native dialog on desktop, save picker or download in a browser. */
async function saveJsonFile(text: string): Promise<string | null> {
  // Loaded on use: the settings registry (and every panel that links to
  // Preferences) imports this module, and most of them never need the platform layer.
  const { getPlatform } = await import("@/platform/index");
  const platform = await getPlatform();
  if (platform.isTauri) {
    const path = await platform.showSaveDialog({
      filters: [{ name: "SLEAP preferences", extensions: ["json"] }],
      defaultName: PREFERENCES_FILE_NAME,
    });
    if (!path) return null;
    await platform.writeFile(path, new TextEncoder().encode(text));
    return path;
  }
  if ("showSaveFilePicker" in window) {
    try {
      const handle = await (
        window as unknown as { showSaveFilePicker: (opts: unknown) => Promise<FileSystemFileHandle> }
      ).showSaveFilePicker({
        types: [{ description: "SLEAP preferences", accept: { "application/json": [".json"] } }],
        suggestedName: PREFERENCES_FILE_NAME,
      });
      const writable = await handle.createWritable();
      await writable.write(new Blob([text], { type: "application/json" }));
      await writable.close();
      return handle.name;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return null;
      throw err;
    }
  }
  downloadFile(text, PREFERENCES_FILE_NAME, "application/json");
  return PREFERENCES_FILE_NAME;
}

async function readJsonFile(): Promise<string | null> {
  const { getPlatform } = await import("@/platform/index");
  const platform = await getPlatform();
  const picked = await platform.showOpenDialog({
    filters: [{ name: "SLEAP preferences", extensions: ["json"] }],
  });
  const one = Array.isArray(picked) ? picked[0] : picked;
  if (one == null) return null;
  if (typeof one === "string") return new TextDecoder().decode(await platform.readFile(one));
  return one.text();
}

/** Advanced ▸ Export preferences. */
export async function exportPreferences(): Promise<string | null> {
  try {
    const where = await saveJsonFile(JSON.stringify(buildPreferencesFile(), null, 2));
    if (where) toast.success("Preferences exported", { description: where });
    return where;
  } catch (err) {
    toast.error("Couldn't export preferences", { description: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Advanced ▸ Import preferences: pick a file, say what changes, ask, apply. */
export async function importPreferences(readText: () => Promise<string | null> = readJsonFile): Promise<boolean> {
  let plan: ImportPlan;
  try {
    const text = await readText();
    if (text == null) return false;
    plan = planImport(text);
  } catch (err) {
    toast.error("Couldn't import preferences", { description: err instanceof Error ? err.message : String(err) });
    return false;
  }
  if (plan.registry.length === 0 && plan.other.length === 0) {
    toast(
      plan.skipped.length > 0
        ? `Nothing to import. ${describePlan(plan)}`
        : "Nothing to import: these preferences match yours.",
    );
    return false;
  }
  const ok = await confirmDialog({
    title: "Import Preferences",
    message: describePlan(plan),
    confirmLabel: "Import",
  });
  if (!ok) return false;
  await applyImport(plan);
  toast.success("Preferences imported");
  return true;
}
