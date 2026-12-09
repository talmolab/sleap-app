/**
 * Preferences that stay right with several windows open.
 *
 * Every window (desktop windows, browser tabs) keeps its own copy of each
 * persisted store, and zustand's `persist` rewrites the whole saved blob on
 * every change. With the default storage a second window overwrites the
 * first one's preferences with whatever it loaded at startup. This storage,
 * modelled on Connect's (`sharedConnectStorage` in connectStore), fixes both
 * halves of that:
 *
 *   - **Saving is a merge, not an overwrite.** A save compares this window's
 *     values with the ones it had at its last save: fields it changed are
 *     written, every other field keeps what's stored (another window's newer
 *     value, or a field this build doesn't know). If the stored copy held
 *     another window's changes this window hadn't seen yet, it takes them.
 *   - **Windows follow each other.** `followOtherWindows(store)` listens for
 *     `storage` events (fired in every other same-origin window when one
 *     saves) and adopts the saved values through the store's own `merge`, so
 *     sanitizing and migrations apply exactly as on launch.
 *
 * No write loops: a save is skipped when it wouldn't change the stored text,
 * and adopting only sets the fields that differ — so the save it triggers
 * writes nothing new and fires no event back.
 *
 * A field can be held while its value is only being tried out (a slider being
 * dragged): `holdSaved` keeps the old value in the saved copy, so nothing is
 * written and no other window follows along until it's released.
 *
 * Each storage also registers its key with the desktop preferences file
 * (`preferencesFile.ts`) and marks it dirty after every save that changed it.
 *
 * Usage, in a store's persist options and right after the store:
 *
 *     storage: crossWindowStorage<Saved>(),
 *     …
 *     followOtherWindows(useMyStore);
 */

import type { PersistOptions, PersistStorage, StorageValue } from "zustand/middleware";
import {
  notePreferenceStoreChanged,
  notePreferenceStoreRemoved,
  registerPreferenceStore,
} from "@/lib/settings/preferencesFile";

type Fields = Record<string, unknown>;

export interface CrossWindowStorageOptions {
  /** Also keep this store in the desktop preferences file. Default true. */
  file?: boolean;
}

interface Controller {
  file: boolean;
  /** The stored text as this window last read or wrote it. */
  lastRaw: string | null;
  /** `lastRaw`'s state, when it was this build's version. */
  lastStored: Fields | null;
  /** This window's saved fields as of its last save or adoption. */
  mine: Fields | null;
  /** Take another window's saved state (set by `followOtherWindows`). */
  adopt: ((stored: Fields) => void) | null;
}

const controllers = new WeakMap<object, Controller>();

/** Held fields by storage key: the value to save instead of the live one. */
const held = new Map<string, Fields>();

/**
 * Keep saving `value` for one field, whatever the store's live value, until
 * the returned function is called.
 */
export function holdSaved(name: string, field: string, value: unknown): () => void {
  held.set(name, { ...held.get(name), [field]: value });
  return () => {
    const rest = { ...held.get(name) };
    delete rest[field];
    held.set(name, rest);
  };
}

function withHeld(name: string, state: Fields): Fields {
  return { ...state, ...held.get(name) };
}

function localStore(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function isFields(v: unknown): v is Fields {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Structural equality for saved (JSON) values; key order doesn't matter. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => sameValue(v, bb[i]));
  }
  const ak = Object.keys(a).filter((k) => (a as Fields)[k] !== undefined);
  const bk = Object.keys(b).filter((k) => (b as Fields)[k] !== undefined);
  return ak.length === bk.length && ak.every((k) => sameValue((a as Fields)[k], (b as Fields)[k]));
}

function parse(raw: string | null): StorageValue<Fields> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StorageValue<unknown>;
    return isFields(parsed) && isFields(parsed.state) ? (parsed as StorageValue<Fields>) : null;
  } catch {
    return null;
  }
}

/**
 * Three-way merge of one save: `mine` (this window's fields now), `prev`
 * (this window's fields at its last save), `theirs` (what's stored now).
 * Exported for tests.
 */
export function mergeSaved(mine: Fields, prev: Fields | null, theirs: Fields | null): Fields {
  if (!theirs) return mine;
  const base = prev ?? theirs;
  const merged: Fields = { ...theirs };
  for (const key of Object.keys(mine)) {
    if (!(key in theirs) || !sameValue(mine[key], base[key])) merged[key] = mine[key];
  }
  return merged;
}

/** A `persist` storage that merges saves across windows (see the module comment). */
export function crossWindowStorage<S>(options: CrossWindowStorageOptions = {}): PersistStorage<S> {
  const c: Controller = { file: options.file !== false, lastRaw: null, lastStored: null, mine: null, adopt: null };
  let registeredName: string | null = null;
  const register = (name: string) => {
    if (registeredName === name) return;
    registeredName = name;
    if (c.file) registerPreferenceStore(name);
  };

  const storage: PersistStorage<S> = {
    getItem: (name) => {
      register(name);
      const raw = localStore()?.getItem(name) ?? null;
      const parsed = parse(raw);
      c.lastRaw = raw;
      c.lastStored = parsed?.state ?? null;
      return parsed as StorageValue<S> | null;
    },
    setItem: (name, value) => {
      register(name);
      const ls = localStore();
      if (!ls) return;
      const mine = withHeld(name, value.state as unknown as Fields);
      const stored = ls.getItem(name);
      const fresh = stored !== c.lastRaw;
      let theirs: Fields | null;
      if (!fresh) {
        theirs = c.lastStored;
      } else {
        const parsed = parse(stored);
        // Another build's format (older or newer): this window's copy wins.
        theirs = parsed && (parsed.version ?? 0) === (value.version ?? 0) ? parsed.state : null;
      }
      const merged = mergeSaved(mine, c.mine, theirs);
      const raw = JSON.stringify({ state: merged, version: value.version });
      if (raw !== stored) {
        try {
          ls.setItem(name, raw);
        } catch (e) {
          // Storage full or blocked: the Preferences footer reports it (verifySaved).
          console.warn(`[preferences] couldn't save ${name}:`, e);
          c.mine = mine;
          return;
        }
        if (c.file) notePreferenceStoreChanged(name);
      }
      c.lastRaw = raw;
      c.lastStored = merged;
      c.mine = mine;
      // The stored copy had another window's changes this one hadn't seen yet.
      if (fresh && theirs && c.adopt && Object.keys(mine).some((k) => !sameValue(merged[k], mine[k]))) {
        const adopt = c.adopt;
        queueMicrotask(() => adopt(merged));
      }
    },
    removeItem: (name) => {
      localStore()?.removeItem(name);
      c.lastRaw = null;
      c.lastStored = null;
      if (c.file) notePreferenceStoreRemoved(name);
    },
  };
  controllers.set(storage, c);
  return storage;
}

/** The bits of a persisted store `followOtherWindows` uses. */
interface PersistedStore<T> {
  getState: () => T;
  setState: (partial: Partial<T>) => void;
  // The saved shape differs per store; only the storage's identity matters here.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  persist: { getOptions: () => Partial<PersistOptions<T, any>> };
}

export interface FollowOptions {
  /**
   * Fields this window keeps when another window changes them (what's open
   * in this window's sidebar). They're still saved, for the next launch.
   */
  localOnly?: readonly string[];
  /**
   * Take another window's saved state yourself instead of the default
   * (adopt every changed field through the store's `merge`).
   */
  adopt?: (stored: Fields) => void;
}

/**
 * Keep `store` in step with the other windows: adopt what they save. Its
 * persist options must use `crossWindowStorage`. Returns a function that
 * stops listening (tests).
 */
export function followOtherWindows<T>(store: PersistedStore<T>, options: FollowOptions = {}): () => void {
  const opts = store.persist.getOptions();
  const c = opts.storage ? controllers.get(opts.storage) : undefined;
  const name = opts.name;
  if (!c || !name) throw new Error("followOtherWindows: the store's persist storage must be crossWindowStorage()");
  const version = opts.version ?? 0;
  const partialize = (s: T): Fields => withHeld(name, (opts.partialize ? opts.partialize(s) : s) as unknown as Fields);
  const localOnly = new Set(options.localOnly ?? []);
  c.mine = partialize(store.getState());

  c.adopt =
    options.adopt ??
    ((stored) => {
      const current = store.getState();
      const merged = opts.merge ? opts.merge(stored, current) : ({ ...current, ...stored } as T);
      const next = partialize(merged);
      const now = partialize(current);
      const patch: Fields = {};
      for (const key of Object.keys(next)) {
        if (!localOnly.has(key) && !sameValue(next[key], now[key])) patch[key] = next[key];
      }
      if (Object.keys(patch).length === 0) return;
      // These are the other window's values, not changes made here.
      c.mine = { ...(c.mine ?? now), ...patch };
      store.setState(patch as Partial<T>);
    });

  if (typeof window === "undefined") return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key !== name) return;
    if (e.storageArea && e.storageArea !== localStore()) return;
    c.lastRaw = e.newValue;
    const parsed = parse(e.newValue);
    // Removed elsewhere, or another build's format: keep this window's values.
    if (!parsed || (parsed.version ?? 0) !== version) {
      c.lastStored = null;
      return;
    }
    c.lastStored = parsed.state;
    c.adopt?.(parsed.state);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
