/**
 * The Preferences window: whether it's open and on which page, plus the
 * record of what each change did — saved or not, what to undo, what waits
 * for a restart. Every change made in the window goes through
 * `applySetting`, so the footer and the row's "Saved" mark report what
 * actually happened, not what was attempted.
 *
 * The settings themselves live in their own stores (see lib/settings); this
 * store never holds a setting's value.
 */

import { create } from "zustand";
import { valuesEqual } from "@/lib/settings/values";
import { holdSaved } from "@/lib/settings/crossWindowStorage";
import { isSettingsPageId } from "@/lib/settings/pageList";
import { isValueSetting, type SettingDef, type SettingsPageId } from "@/lib/settings/types";
import { countPreference } from "@/lib/analytics";
import { isTauri } from "@/lib/platform";
import {
  onPreferencesFileStatus,
  PREFERENCES_FILE_PATH,
  retryPreferencesFile,
} from "@/lib/settings/preferencesFile";

export interface SettingChange {
  id: string;
  prev: unknown;
  next: unknown;
}

export interface HistoryEntry {
  /** What the undo toast says, e.g. "Marker size: 4 px → 6 px". */
  label: string;
  changes: SettingChange[];
}

export interface PreferencesToast {
  text: string;
  /** Show an Undo button (only right after a change). */
  undo: boolean;
  at: number;
}

export interface OpenTarget {
  page?: SettingsPageId;
  /** A setting to scroll to and highlight; its page wins over `page`. */
  id?: string;
  query?: string;
}

interface PreferencesState {
  open: boolean;
  page: SettingsPageId;
  query: string;
  changedOnly: boolean;
  /** Counts the times the window was asked for, so an open one takes focus again. */
  openRequest: number;
  /** Setting to scroll to and highlight once (deep links). */
  focusId: string | null;
  /** When the last change was confirmed saved (ms), if any this session. */
  lastSavedAt: number | null;
  /** Why the last save failed; cleared by a later successful save or Try again. */
  saveError: string | null;
  /** The setting whose row shows the "Saved" / "Not saved" mark. */
  flash: { id: string; ok: boolean; at: number } | null;
  history: HistoryEntry[];
  /** Ids of settings changed this session that only take effect after a restart. */
  pendingRestart: string[];
  restartBannerHidden: boolean;
  toast: PreferencesToast | null;
  /** An app update is being installed (the Environment panel's Update button). */
  appUpdateInstalling: boolean;

  openPreferences: (target?: OpenTarget) => void;
  closePreferences: () => void;
  setPage: (page: SettingsPageId) => void;
  setQuery: (query: string) => void;
  setChangedOnly: (on: boolean) => void;
  clearFocus: () => void;
  /**
   * Change one setting: validate, write, confirm it was saved, and record it
   * for undo. Returns the validation or save error, or null. `label`
   * replaces the undo toast's "Name: old → new" (e.g. "Add Track: ⌘K").
   */
  applySetting: (id: string, value: unknown, opts?: { record?: boolean; label?: string }) => Promise<string | null>;
  /**
   * Show a value in this window without saving it (a slider being dragged).
   * The next `applySetting` of the same setting saves and records one change
   * from the value before the first preview; `cancelPreview` puts that value
   * back.
   */
  previewSetting: (id: string, value: unknown) => void;
  cancelPreview: (id: string) => void;
  /** Change several at once as one undo step (page reset, Reset all). */
  applyMany: (changes: { id: string; value: unknown }[], label: string) => Promise<void>;
  undo: () => Promise<void>;
  retrySave: () => void;
  dismissToast: () => void;
  hideRestartBanner: () => void;
  restartNow: () => Promise<void>;
}

const LAST_PAGE_KEY = "sleap-app-preferences-window";

function loadLastPage(): SettingsPageId {
  try {
    const v = localStorage.getItem(LAST_PAGE_KEY);
    // Another version of SLEAP may have saved a page this one doesn't have.
    if (isSettingsPageId(v)) return v;
  } catch {
    /* storage blocked: start on Display */
  }
  return "display";
}

function saveLastPage(page: SettingsPageId) {
  try {
    localStorage.setItem(LAST_PAGE_KEY, page);
  } catch {
    /* not worth reporting: it's only where the window reopens */
  }
}

/**
 * Whether a change really reached storage: storage must accept writes, and
 * the setting's saved copy must now equal its live value. Returns why not, or
 * null. Settings without a `persisted` description are only checked for
 * storage being writable.
 */
export function verifySaved(def: SettingDef, storage: Storage = localStorage): string | null {
  try {
    const probe = "__sleap_pref_probe";
    storage.setItem(probe, "1");
    storage.removeItem(probe);
  } catch {
    return "This browser isn't letting SLEAP save (private browsing, or storage is full or blocked).";
  }
  const p = def.persisted;
  if (!p) return null;
  try {
    const raw = storage.getItem(p.storageKey);
    if (raw == null) return "The saved copy wasn't written.";
    const saved = (JSON.parse(raw) as { state?: Record<string, unknown> })?.state?.[p.path];
    return valuesEqual(saved, p.live()) ? null : "The saved copy doesn't match the new value.";
  } catch {
    return "The saved copy couldn't be read back.";
  }
}

/**
 * The settings being previewed: the value each had before, and how to let its
 * live value be saved again.
 */
const previews = new Map<string, { value: unknown; release: () => void }>();

/** Stop previewing a setting, leaving its live value as it is. */
function endPreview(id: string) {
  const preview = previews.get(id);
  previews.delete(id);
  preview?.release();
  return preview;
}

/** Whether a setting is being previewed (its slider is being dragged). */
export function isPreviewing(id: string): boolean {
  return previews.has(id);
}

/** A setting's value as last saved: `current`, unless that is a preview. */
export function savedValue(id: string, current: unknown): unknown {
  const preview = previews.get(id);
  return preview ? preview.value : current;
}

/** Value captured the first time a restart-only setting changes, so going back to it clears the banner. */
const valueAtLaunch = new Map<string, unknown>();

function describe(def: SettingDef, prev: unknown, next: unknown): string {
  const fmt = (v: unknown) => (def.format ? def.format(v) : typeof v === "boolean" ? (v ? "On" : "Off") : String(v));
  return `${def.label}: ${fmt(prev)} → ${fmt(next)}`;
}

/**
 * How this store finds a setting by id. The registry registers itself here
 * when it loads (registry.ts), rather than this store importing it: panels
 * import `openPreferences` from here, and must not pull every setting's
 * page — and the stores and dialogs those pages reach — into their own
 * imports just to show a link. The Preferences window imports the registry,
 * so it is always registered by the time anything is applied.
 */
let lookupSetting: (id: string) => SettingDef | undefined = () => undefined;

export function registerSettingsLookup(lookup: (id: string) => SettingDef | undefined): void {
  lookupSetting = lookup;
}

const getSetting = (id: string) => lookupSetting(id);

/** Like `getSetting`, but loads the registry first if nothing has yet. */
export async function findSetting(id: string): Promise<SettingDef | undefined> {
  const hit = lookupSetting(id);
  if (hit) return hit;
  await import("@/lib/settings/registry");
  return lookupSetting(id);
}

export const usePreferencesStore = create<PreferencesState>()((set, get) => {
  /** Write one value; returns an error message or null. Records nothing. */
  const write = async (def: SettingDef, value: unknown): Promise<string | null> => {
    if (!isValueSetting(def)) return null;
    const invalid = def.validate?.(value);
    if (invalid) return invalid;
    endPreview(def.id);
    const prev = def.get();
    if (def.apply === "restart" && !valueAtLaunch.has(def.id)) valueAtLaunch.set(def.id, prev);
    try {
      await def.set(value);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    if (def.apply === "restart") {
      const back = valuesEqual(def.get(), valueAtLaunch.get(def.id));
      set((s) => ({
        pendingRestart: back
          ? s.pendingRestart.filter((id) => id !== def.id)
          : s.pendingRestart.includes(def.id)
            ? s.pendingRestart
            : [...s.pendingRestart, def.id],
        restartBannerHidden: back ? s.restartBannerHidden : false,
      }));
    }
    return verifySaved(def);
  };

  const markSaved = (id: string, error: string | null) =>
    set({
      flash: { id, ok: error === null, at: Date.now() },
      ...(error === null ? { lastSavedAt: Date.now(), saveError: null } : { saveError: error }),
    });

  return {
    open: false,
    page: loadLastPage(),
    query: "",
    changedOnly: false,
    openRequest: 0,
    focusId: null,
    lastSavedAt: null,
    saveError: null,
    flash: null,
    history: [],
    pendingRestart: [],
    restartBannerHidden: false,
    toast: null,
    appUpdateInstalling: false,

    openPreferences: (target) => {
      const def = target?.id ? getSetting(target.id) : undefined;
      // Ids are `<page>.<name>`, so the page is known even before the
      // registry has loaded.
      const idPage = target?.id?.split(".")[0];
      const fromId = isSettingsPageId(idPage) ? idPage : undefined;
      const page = def?.page ?? fromId ?? target?.page ?? get().page;
      saveLastPage(page);
      set({
        open: true,
        openRequest: get().openRequest + 1,
        page,
        query: target?.query ?? (target ? "" : get().query),
        focusId: def?.id ?? (fromId ? (target?.id ?? null) : null),
        changedOnly: target ? false : get().changedOnly,
      });
    },
    closePreferences: () => set({ open: false, toast: null }),
    setPage: (page) => {
      saveLastPage(page);
      set({ page, query: "", focusId: null });
    },
    setQuery: (query) => set({ query }),
    setChangedOnly: (changedOnly) => set({ changedOnly }),
    clearFocus: () => set({ focusId: null }),

    applySetting: async (id, value, opts = {}) => {
      // Before anything is awaited: the end of a drag would cancel its preview.
      const preview = endPreview(id);
      const def = await findSetting(id);
      if (!def || !isValueSetting(def)) return `Unknown setting: ${id}`;
      const prev = preview ? preview.value : def.get();
      const invalid = def.locked?.() ?? def.validate?.(value);
      if (valuesEqual(prev, value) || invalid) {
        // No change after all: take back what the preview showed.
        if (preview) await def.set(prev);
        return valuesEqual(prev, value) ? null : (invalid ?? null);
      }
      const error = await write(def, value);
      markSaved(id, error);
      countPreference(id);
      if (opts.record !== false) {
        const label = opts.label ?? describe(def, prev, def.get());
        set((s) => ({
          history: [...s.history, { label, changes: [{ id, prev, next: def.get() }] }].slice(-100),
          toast: { text: label, undo: true, at: Date.now() },
        }));
      }
      return error;
    },

    previewSetting: (id, value) => {
      const def = getSetting(id);
      if (!def || !isValueSetting(def) || !def.persisted || def.validate?.(value)) return;
      if (!previews.has(id)) {
        const { storageKey, path, live } = def.persisted;
        previews.set(id, { value: def.get(), release: holdSaved(storageKey, path, live()) });
      }
      void def.set(value);
      // Dragged back to where it started: the slider reports no change.
      if (valuesEqual(previews.get(id)?.value, value)) endPreview(id);
    },
    cancelPreview: (id) => {
      const preview = previews.get(id);
      if (!preview) return;
      previews.delete(id);
      const def = getSetting(id);
      if (def && isValueSetting(def)) void def.set(preview.value);
      preview.release();
    },

    applyMany: async (changes, label) => {
      const recorded: SettingChange[] = [];
      let error: string | null = null;
      for (const { id, value } of changes) {
        const def = await findSetting(id);
        if (!def || !isValueSetting(def) || def.locked?.()) continue;
        get().cancelPreview(id);
        const prev = def.get();
        if (valuesEqual(prev, value)) continue;
        error = (await write(def, value)) ?? error;
        recorded.push({ id, prev, next: def.get() });
      }
      if (recorded.length === 0) return;
      set((s) => ({
        history: [...s.history, { label, changes: recorded }].slice(-100),
        toast: { text: label, undo: true, at: Date.now() },
        flash: null,
        ...(error === null ? { lastSavedAt: Date.now(), saveError: null } : { saveError: error }),
      }));
    },

    undo: async () => {
      const entry = get().history.at(-1);
      if (!entry) {
        set({ toast: { text: "Nothing to undo.", undo: false, at: Date.now() } });
        return;
      }
      for (const c of entry.changes) {
        const reason = getSetting(c.id)?.locked?.();
        if (reason) {
          set({ toast: { text: reason, undo: false, at: Date.now() } });
          return;
        }
      }
      set((s) => ({ history: s.history.slice(0, -1) }));
      let error: string | null = null;
      for (const c of [...entry.changes].reverse()) {
        const def = await findSetting(c.id);
        if (def) error = (await write(def, c.prev)) ?? error;
      }
      const only = entry.changes.length === 1 ? getSetting(entry.changes[0].id) : undefined;
      set({
        toast: { text: `Undone: ${entry.label}`, undo: false, at: Date.now() },
        flash: only ? { id: only.id, ok: error === null, at: Date.now() } : null,
        ...(error === null ? { lastSavedAt: Date.now(), saveError: null } : { saveError: error }),
      });
    },

    retrySave: () => {
      // Every setting is saved by its own store on each change, so trying
      // again means checking storage works now and re-saving the last one.
      const last = get().history.at(-1)?.changes.at(-1);
      const def = last ? getSetting(last.id) : undefined;
      const error = def ? verifySaved(def) : verifySaved({ id: "", page: "advanced", label: "", description: "", control: { kind: "toggle" } });
      set(error === null ? { saveError: null, lastSavedAt: Date.now() } : { saveError: error });
      // Desktop: write the preferences file again too (a failure comes back
      // through onPreferencesFileStatus below).
      if (error === null) void retryPreferencesFile();
    },

    dismissToast: () => set({ toast: null }),
    hideRestartBanner: () => set({ restartBannerHidden: true }),
    restartNow: async () => {
      if (isTauri) {
        const { relaunch } = await import("@tauri-apps/plugin-process");
        await relaunch();
      } else {
        window.location.reload();
      }
    },
  };
});

const FILE_ERROR_PREFIX = `Not written to ${PREFERENCES_FILE_PATH}: `;

/** The footer's message when the desktop preferences file can't be written. */
export function preferencesFileError(error: string): string {
  return `${FILE_ERROR_PREFIX}${error}`;
}

/**
 * Whether `saveError` is only about the desktop preferences file: the change
 * is saved in this app's storage, but a new localhost port would lose it.
 */
export function isPreferencesFileError(saveError: string | null): boolean {
  return !!saveError && saveError.startsWith(FILE_ERROR_PREFIX);
}

// Desktop: the copy in ~/.sleap/app/preferences.json is part of saving, so a
// failed write is a save error in the footer, cleared by the next good write.
onPreferencesFileStatus((error) => {
  const current = usePreferencesStore.getState().saveError;
  if (error) {
    // A storage error says more; don't replace it.
    if (current === null || isPreferencesFileError(current)) {
      usePreferencesStore.setState({ saveError: preferencesFileError(error) });
    }
  } else if (isPreferencesFileError(current)) {
    usePreferencesStore.setState({ saveError: null, lastSavedAt: Date.now() });
  }
});

/** Open the Preferences window, optionally at a page or a specific setting. */
export function openPreferences(target?: OpenTarget): void {
  usePreferencesStore.getState().openPreferences(target);
}
