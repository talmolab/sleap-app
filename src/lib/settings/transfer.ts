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
 *   interpreter, shared folders, video path fixes, the Connect device name
 * - no privacy choice: whether to share usage data is made on each computer
 * - no one-time prompts already dismissed here
 *
 * Importing lists what will change and asks first (with the consequence of
 * any change that widens access). Settings that have a row in Preferences
 * change through the registry as one undo step; the rest (shortcuts, panel
 * layout, per-skeleton inference settings, …) go through their store's own
 * load checks. Fields this build doesn't know are ignored.
 */

import { APP_VERSION } from "@/lib/version";
import { downloadFile } from "@/lib/exportUtils";
import { toast } from "@/lib/notify";
import { confirmDialog } from "@/stores/confirmStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { useAppStore, PERSISTED_KEYS, PREFERENCES_STORAGE_KEY, type AppState } from "@/stores/appStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useManagedWorkerStore } from "@/stores/managedWorkerStore";
import { useAiConnectorStore } from "@/stores/aiConnectorStore";
import { useRemoteBrowserStore } from "@/stores/remoteBrowserStore";
import {
  SKELETON_INFERENCE_SETTINGS_STORAGE_KEY,
  useSkeletonInferenceSettingsStore,
} from "@/stores/inferenceStore";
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
];

type AnyState = Record<string, unknown>;

interface StoreSpec {
  /** Its localStorage key, also its key in the file. */
  key: string;
  /** What it holds, for the import summary. */
  title: string;
  fields: readonly string[];
  read: () => AnyState;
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

export const STORES: readonly StoreSpec[] = [
  {
    key: PREFERENCES_STORAGE_KEY,
    title: "SLEAP",
    fields: PERSISTED_KEYS.filter((k) => !APP_KEYS_NOT_EXPORTED.includes(k)) as string[],
    read: () => useAppStore.getState() as unknown as AnyState,
    // Through the store's own load step, which repairs what an older or
    // hand-edited file could get wrong (unknown shortcuts, missing panels).
    write: (patch) => {
      const merge = useAppStore.persist.getOptions().merge;
      const merged = (merge ? merge(patch, useAppStore.getState()) : patch) as AnyState;
      useAppStore.setState(pick(merged, Object.keys(patch)) as Partial<AppState>);
    },
  },
  {
    key: "sleap-app-environment",
    title: "Environment",
    fields: ["sleapNnChannel", "sleapNnChannelExplicitlySet"],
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
    key: "sleap-managed-worker",
    title: "Sharing this computer",
    fields: ["networkScope", "closeToTray"],
    read: () => useManagedWorkerStore.getState() as unknown as AnyState,
    write: setter(useManagedWorkerStore),
  },
  {
    key: "sleap-ai-connector",
    title: "AI apps",
    fields: ["enabled"],
    read: () => useAiConnectorStore.getState() as unknown as AnyState,
    write: setter(useAiConnectorStore),
  },
  {
    key: "sleap-app-remote-browser",
    title: "Remote folder browser",
    fields: ["view", "sort", "size", "columnWidth", "favorites"],
    read: () => useRemoteBrowserStore.getState() as unknown as AnyState,
    write: setter(useRemoteBrowserStore),
  },
];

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
    stores[spec.key] = JSON.parse(JSON.stringify(pick(spec.read(), spec.fields))) as AnyState;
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

/** A Preferences row's setting for a store field, if it has one. */
function registryDef(storageKey: string, field: string): ValueSetting | undefined {
  return SETTINGS.find(
    (s): s is ValueSetting =>
      isValueSetting(s) && s.persisted?.storageKey === storageKey && s.persisted.path === field,
  );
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
    data = JSON.parse(text) as Partial<PreferencesFile>;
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
      if (!(field in saved)) continue;
      const value = (saved as AnyState)[field];
      const def = registryDef(spec.key, field);
      const current = def?.persisted ? def.persisted.live() : state[field];
      if (valuesEqual(value, current)) continue;
      if (!sameKind(value, current)) {
        plan.skipped.push(`${def?.label ?? field}: not a value this setting takes`);
        continue;
      }
      if (def) {
        const c = def.control;
        if (c.kind === "select" && Array.isArray(c.options) && !c.options.some((o) => o.value === String(value))) {
          plan.skipped.push(`${def.label}: not one of its choices`);
          continue;
        }
        const invalid = def.validate?.(value);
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
  bySkeleton: "per-skeleton inference settings",
  favorites: "remote folder favorites",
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
    parts.push(`Also replaced: ${listNames(names.map((label) => ({ label })), 8)}. Undo doesn't cover these.`);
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
