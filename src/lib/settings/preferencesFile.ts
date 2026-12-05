/**
 * Desktop: a copy of every preference store in `~/.sleap/app/preferences.json`.
 *
 * Preferences live in the WebView's localStorage, which the WebView keys by
 * origin — `http://localhost:<port>` on desktop. The port is pinned in
 * `~/.sleap/app/localhost-port`, but when it's taken at launch a new one is
 * picked and the new origin starts with empty storage: every preference
 * would be gone. This file is what brings them back.
 *
 * **Writing.** Each store that saves through `crossWindowStorage` registers
 * its localStorage key here; after a save that changed the stored copy, the
 * key is marked dirty and, debounced, the Rust command
 * `preferences_file_update` replaces just those stores' entries in the file
 * (read-modify-write under a lock, written to a temp file and renamed over
 * the old one). Every window writes the keys it knows, so a window that never
 * loaded a store can't drop it from the file. A failed write is reported to
 * `onPreferencesFileStatus` listeners (the Preferences footer shows it).
 *
 * **Restoring (launch).** The Rust side reads the file when it builds the main
 * window and injects its text as `window.__SLEAP_PREFERENCES_FILE__` before any
 * page script runs; `restorePreferences.ts` (the second import in `main.tsx`,
 * so it runs before any store is created and hydrates) calls
 * `restorePreferencesFromFile`. Disagreements are resolved like this:
 *
 *   - localStorage is the primary copy. The file is a mirror, rewritten from
 *     localStorage after every save.
 *   - The file is only consulted once per origin: the first time an origin
 *     starts (a new port, or a cleared WebView), `RESTORE_MARKER_KEY` is
 *     absent. Then every store the file has and localStorage lacks is copied
 *     in; a store localStorage already has wins, whole, over the file's copy.
 *     The marker is then set, so later launches, reloads and new windows never
 *     restore again — a store removed on purpose stays removed.
 *   - Nothing is merged field by field on launch: the stores' own `merge` /
 *     `migrate` already fill in and upgrade whatever they hydrate from.
 *
 * Credentials and caches are not stores here: sign-ins live in the system
 * keychain, the Connect identity in `~/.sleap/app` already, and AI-app
 * approvals (`sleap-ai-connector`) are deliberately left out — anything that
 * can write a plain file shouldn't be able to grant an app control of SLEAP.
 *
 * This module must not import any store: `restorePreferences.ts` runs it
 * before the stores exist.
 */

import { invoke } from "@tauri-apps/api/core";
import { sleapCmd } from "@/lib/sleapPlugin";
import { isTauri } from "@/platform/index";

/** Global the desktop shell injects with the file's text (absent = no file). */
export const PREFERENCES_FILE_GLOBAL = "__SLEAP_PREFERENCES_FILE__";

/**
 * Set in localStorage once this origin has been checked against the file, so
 * the file is only restored into a fresh origin.
 */
export const RESTORE_MARKER_KEY = "sleap-app-preferences-file-checked";

/** Shown in the footer and docs. */
export const PREFERENCES_FILE_PATH = "~/.sleap/app/preferences.json";

/** One store's entry: exactly what persist keeps in localStorage, parsed. */
export interface StoredBlob {
  state: Record<string, unknown>;
  version?: number;
}

/** The file's shape (written by Rust: `src-tauri/src/preferences_file.rs`). */
export interface PreferencesFile {
  format: number;
  stores: Record<string, StoredBlob>;
}

/** Store keys the file may hold. Anything else in a hand-edited file is ignored. */
export function isPreferenceStoreKey(key: string): boolean {
  return /^sleap[A-Za-z0-9._-]{0,120}$/.test(key) && key !== RESTORE_MARKER_KEY;
}

function isBlob(v: unknown): v is StoredBlob {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const state = (v as { state?: unknown }).state;
  return !!state && typeof state === "object" && !Array.isArray(state);
}

/** The stores in the file's text, or null if it isn't a preferences file. */
export function parsePreferencesFile(text: string | null | undefined): Record<string, StoredBlob> | null {
  if (!text) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const stores = (doc as { stores?: unknown } | null)?.stores;
  if (!stores || typeof stores !== "object" || Array.isArray(stores)) return null;
  const out: Record<string, StoredBlob> = {};
  for (const [key, blob] of Object.entries(stores)) {
    if (isPreferenceStoreKey(key) && isBlob(blob)) out[key] = blob;
  }
  return out;
}

/**
 * Copy the file's stores into a fresh origin's localStorage (see the module
 * comment for the rules). Returns the keys it restored. Never throws.
 */
export function restorePreferencesFromFile(fileText: string | null | undefined, storage: Storage): string[] {
  try {
    if (storage.getItem(RESTORE_MARKER_KEY) != null) return [];
    const restored: string[] = [];
    for (const [key, blob] of Object.entries(parsePreferencesFile(fileText) ?? {})) {
      if (storage.getItem(key) != null) continue;
      storage.setItem(key, JSON.stringify(blob));
      restored.push(key);
    }
    storage.setItem(RESTORE_MARKER_KEY, String(Date.now()));
    return restored;
  } catch {
    return [];
  }
}

/** The file text the desktop shell injected into this window, if any. */
export function injectedPreferencesFile(): string | null {
  if (typeof window === "undefined") return null;
  const v = (window as unknown as Record<string, unknown>)[PREFERENCES_FILE_GLOBAL];
  return typeof v === "string" ? v : null;
}

// ── Writing ──────────────────────────────────────────────────────────────

/** Replaces the given stores' entries in the file; `null` removes one. */
export type PreferencesFileWriter = (stores: Record<string, StoredBlob | null>) => Promise<void>;

const tauriWriter: PreferencesFileWriter = async (stores) => {
  await invoke(sleapCmd("preferences_file_update"), { stores });
};

let writer: PreferencesFileWriter | null = isTauri ? tauriWriter : null;
let debounceMs = 500;
const registered = new Set<string>();
const dirty = new Set<string>();
/** Dirty keys deleted on purpose (`removeItem`), as opposed to never saved in this origin. */
const removed = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let lastError: string | null = null;
const listeners = new Set<(error: string | null) => void>();

/** Tests: swap the writer (null = not desktop) and the debounce. Resets pending state. */
export function configurePreferencesFile(opts: { writer?: PreferencesFileWriter | null; debounceMs?: number }): void {
  if ("writer" in opts) writer = opts.writer ?? null;
  if (opts.debounceMs !== undefined) debounceMs = opts.debounceMs;
  if (timer) clearTimeout(timer);
  timer = null;
  dirty.clear();
  removed.clear();
  lastError = null;
}

function schedule(): void {
  if (!writer || timer) return;
  timer = setTimeout(() => {
    timer = null;
    void flushPreferencesFile();
  }, debounceMs);
}

/**
 * A store whose saved copy belongs in the file. Marks it dirty, so every
 * window's first flush brings the file up to date with localStorage (for
 * installs that saved preferences before the file existed).
 */
export function registerPreferenceStore(key: string): void {
  if (!isPreferenceStoreKey(key)) return;
  registered.add(key);
  dirty.add(key);
  schedule();
}

/** A registered store's saved copy changed: write it to the file soon. */
export function notePreferenceStoreChanged(key: string): void {
  if (!registered.has(key)) return;
  removed.delete(key);
  dirty.add(key);
  schedule();
}

/** A registered store's saved copy was deleted on purpose: drop it from the file too. */
export function notePreferenceStoreRemoved(key: string): void {
  if (!registered.has(key)) return;
  removed.add(key);
  dirty.add(key);
  schedule();
}

function readBlob(key: string): StoredBlob | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return null;
    const parsed = JSON.parse(raw) as unknown;
    return isBlob(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Write the dirty stores now. Resolves the error message, or null when the
 * file is up to date (or this isn't the desktop app).
 */
export async function flushPreferencesFile(): Promise<string | null> {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!writer || dirty.size === 0) return null;
  const keys = [...dirty];
  dirty.clear();
  const stores: Record<string, StoredBlob | null> = {};
  for (const key of keys) {
    const blob = readBlob(key);
    // A store this origin never saved (or can't read) leaves the file's copy
    // alone: only a deliberate removal deletes it there.
    if (blob) stores[key] = blob;
    else if (removed.has(key)) stores[key] = null;
  }
  removed.clear();
  if (Object.keys(stores).length === 0) return null;
  try {
    await writer(stores);
    report(null);
    return null;
  } catch (e) {
    // Try these again with the next save (or Try again).
    for (const key of keys) dirty.add(key);
    for (const [key, blob] of Object.entries(stores)) if (blob === null) removed.add(key);
    const message = e instanceof Error ? e.message : String(e);
    report(message);
    return message;
  }
}

/** Write every registered store again (the footer's Try again). */
export function retryPreferencesFile(): Promise<string | null> {
  for (const key of registered) dirty.add(key);
  return flushPreferencesFile();
}

function report(error: string | null): void {
  // Every failure is reported (a later good save may have cleared the footer
  // since); a success only when it ends a failure.
  if (error === null && lastError === null) return;
  lastError = error;
  for (const l of listeners) l(error);
}

/** Called with each failed write's error, and with null when a write succeeds after one. Returns unsubscribe. */
export function onPreferencesFileStatus(listener: (error: string | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

if (typeof window !== "undefined" && isTauri) {
  // Closing the window inside the debounce shouldn't lose the last change.
  window.addEventListener("pagehide", () => void flushPreferencesFile());
}
