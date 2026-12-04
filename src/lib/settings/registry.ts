/**
 * Every user setting, in page order. The Preferences window, its search,
 * Reset, deep links (`openPreferences({ id })`) and the docs reference page
 * are all built from this one list.
 *
 * To add a setting: add a `SettingDef` to its page's file under `pages/`,
 * pointing `get`/`set` at the store field that already holds it (see
 * `adapters.ts`). Give it a one-line description and, where the docs cover
 * it, a `docs` anchor.
 */

import { isTauri } from "@/lib/platform";
import { DISPLAY_SETTINGS, MAGNIFIER_SETTINGS } from "./pages/display";
import { GENERAL_SETTINGS, LABELING_SETTINGS, NAVIGATION_SETTINGS } from "./pages/general";
import { FILES_SETTINGS } from "./pages/files";
import { COMPUTE_SETTINGS, LABEL_QC_SETTINGS } from "./pages/compute";
import {
  ADVANCED_SETTINGS,
  CONNECT_SETTINGS,
  PRIVACY_SETTINGS,
  SHORTCUT_SETTINGS,
  UPDATE_SETTINGS,
} from "./pages/system";
import { SETTINGS_PAGES } from "./pageList";
import { isValueSetting, type SettingDef, type SettingsPageId, type ValueSetting } from "./types";

export const SETTINGS: readonly SettingDef[] = [
  ...GENERAL_SETTINGS,
  ...DISPLAY_SETTINGS,
  ...MAGNIFIER_SETTINGS,
  ...NAVIGATION_SETTINGS,
  ...LABELING_SETTINGS,
  ...LABEL_QC_SETTINGS,
  ...SHORTCUT_SETTINGS,
  ...FILES_SETTINGS,
  ...COMPUTE_SETTINGS,
  ...CONNECT_SETTINGS,
  ...UPDATE_SETTINGS,
  ...PRIVACY_SETTINGS,
  ...ADVANCED_SETTINGS,
];

const BY_ID = new Map(SETTINGS.map((s) => [s.id, s]));

export function getSetting(id: string): SettingDef | undefined {
  return BY_ID.get(id);
}

/** Whether a setting works in this build (desktop-only ones don't on the web). */
export function isAvailable(def: SettingDef, desktop: boolean = isTauri): boolean {
  return def.platform !== "desktop" || desktop;
}

export function settingsForPage(page: SettingsPageId): SettingDef[] {
  return SETTINGS.filter((s) => s.page === page);
}

/** Pages that have at least one setting, in sidebar order. */
export function pagesWithSettings() {
  return SETTINGS_PAGES.filter((p) => SETTINGS.some((s) => s.page === p.id));
}

/** Structural equality for setting values (primitives, arrays, plain objects). */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A value setting whose current value differs from its default. */
export function isModified(def: SettingDef): def is ValueSetting {
  return isValueSetting(def) && !valuesEqual(def.get(), def.default);
}

/** Text for a setting's value. */
export function formatValue(def: SettingDef, value: unknown): string {
  if (def.format) return def.format(value);
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (def.control.kind === "select") {
    const opts = typeof def.control.options === "function" ? def.control.options() : def.control.options;
    const hit = opts.find((o) => o.value === String(value));
    if (hit) return hit.label;
  }
  if (value === "" || value === null || value === undefined) return "None";
  return String(value);
}
