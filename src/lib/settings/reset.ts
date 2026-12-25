/**
 * Resetting preferences from the registry: one page, or everything. Both say
 * exactly which settings will change before changing them, and both are one
 * undo step in the Preferences window.
 */

import { useAppStore, PREFERENCES_STORAGE_KEY } from "@/stores/appStore";
import { confirmDialog } from "@/stores/confirmStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { resetPreferencesToDefaults } from "@/lib/preferences";
import { useSkeletonInferenceSettingsStore } from "@/stores/inferenceStore";
import { getPage } from "./pageList";
import { SETTINGS, isAvailable, isModified } from "./registry";
import type { SettingDef, SettingsPageId, ValueSetting } from "./types";

/**
 * Settings a reset would change: available here, resettable, and not at their
 * default. A page's reset leaves hidden rows alone; resetting everything
 * doesn't (what AI agents may do is hidden while they're off, and must not come
 * back as it was). Hidden rows of the app store are reset with the rest of it.
 */
export function changedResettable(page?: SettingsPageId): ValueSetting[] {
  const skipHidden = (s: SettingDef) => !!page || s.persisted?.storageKey === PREFERENCES_STORAGE_KEY;
  return SETTINGS.filter(
    (s): s is ValueSetting =>
      (!page || s.page === page) &&
      isAvailable(s) &&
      s.resettable !== false &&
      !(skipHidden(s) && s.hidden?.()) &&
      isModified(s),
  );
}

/** "Marker size, Palette and 3 more" */
export function listNames(defs: { label: string }[], max = 6): string {
  const names = defs.map((d) => d.label);
  if (names.length <= max) {
    return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
  }
  return `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}

/** Reset one page's changed settings to their defaults, as one undo step. */
export async function resetPage(page: SettingsPageId): Promise<number> {
  const defs = changedResettable(page);
  if (defs.length === 0) return 0;
  await usePreferencesStore
    .getState()
    .applyMany(
      defs.map((d) => ({ id: d.id, value: d.default })),
      `Reset ${defs.length} setting${defs.length === 1 ? "" : "s"} on ${getPage(page).title}`,
    );
  return defs.length;
}

/**
 * Preferences ▸ Advanced ▸ Reset all: list what will change,
 * ask, then reset every resettable setting plus the panel layout and
 * keyboard shortcuts. The update channel, usage-data choice, recent projects,
 * video path fixes and track colors are kept.
 */
export async function confirmAndResetAll(): Promise<boolean> {
  // Custom keyboard shortcuts are a setting of their own ("Shortcut keys"),
  // so they are listed with the rest.
  const defs = changedResettable();
  const s = useAppStore.getState();
  const skeletons = Object.keys(useSkeletonInferenceSettingsStore.getState().bySkeleton).length;
  const extras = [
    skeletons > 0 ? `inference settings saved for ${skeletons} skeleton${skeletons === 1 ? "" : "s"}` : null,
    s.qcDefaultSettings ? "the Label QC defaults for new projects" : null,
    "the panel layout",
  ].filter((e): e is string => e !== null);
  const message =
    (defs.length > 0
      ? `These ${defs.length} preference${defs.length === 1 ? "" : "s"} go back to their defaults: ${listNames(defs)}.`
      : "None of your preferences differ from the defaults.") +
    `\n\nAlso reset: ${listNames(extras.map((label) => ({ label })))}.` +
    "\n\nKept: your projects, recent projects, video path fixes, track colors, update channel and usage-data choice.";
  const ok = await confirmDialog({
    title: "Reset Preferences",
    message,
    confirmLabel: "Reset",
    destructive: true,
  });
  if (!ok) return false;
  if (defs.length > 0) {
    await usePreferencesStore
      .getState()
      .applyMany(
        defs.map((d) => ({ id: d.id, value: d.default })),
        `Reset ${defs.length} preference${defs.length === 1 ? "" : "s"}`,
      );
  }
  // Layout, shortcuts and the other saved app-store preferences without a row
  // (the saved Inference panel settings and the Label QC defaults among them).
  resetPreferencesToDefaults();
  // Kept in their own store: each skeleton's inference settings.
  useSkeletonInferenceSettingsStore.getState().resetAll();
  return true;
}
