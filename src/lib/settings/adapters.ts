/**
 * Point a setting at the store field that already holds it. These return the
 * `get`/`set`/`subscribe`/`default`/`persisted` part of a `SettingDef`; the
 * page files add the label, description and control.
 */

import type { StoreApi, UseBoundStore } from "zustand";
import { useAppStore, PREFERENCES_STORAGE_KEY, type AppState } from "@/stores/appStore";
import type { SettingDef } from "./types";

type Binding<T> = Required<Pick<SettingDef<T>, "default" | "get" | "set" | "subscribe">> &
  Pick<SettingDef<T>, "persisted">;

/**
 * A field of the main app store (`sleap-app-preferences`). `write` replaces
 * the plain `set(key, value)` when the store has a setter with side effects
 * (navigation scope, QC display mode, …). Display settings pass `redraw` so
 * the canvas repaints, as the View panel's controls do.
 */
export function appSetting<K extends keyof AppState>(
  key: K,
  opts: { write?: (value: AppState[K]) => void | Promise<void>; redraw?: boolean } = {},
): Binding<AppState[K]> {
  return {
    default: useAppStore.getInitialState()[key],
    get: () => useAppStore.getState()[key],
    set: async (value) => {
      if (opts.write) await opts.write(value);
      else useAppStore.getState().set(key, value);
      if (opts.redraw) useAppStore.getState().bumpOverlayVersion();
    },
    subscribe: (onChange) => useAppStore.subscribe((s) => s[key], onChange),
    persisted: { storageKey: PREFERENCES_STORAGE_KEY, path: String(key), live: () => useAppStore.getState()[key] },
  };
}

/**
 * A field of another zustand store with its own persist key (environment,
 * connect, managed worker, AI connector). `write` is that store's setter.
 */
export function storeSetting<S extends object, K extends keyof S>(
  store: UseBoundStore<StoreApi<S>>,
  key: K,
  write: (value: S[K]) => void | Promise<void>,
  storageKey?: string,
): Binding<S[K]> {
  return {
    default: store.getInitialState()[key],
    get: () => store.getState()[key],
    set: write,
    subscribe: (onChange) => {
      let prev = store.getState()[key];
      return store.subscribe((s) => {
        if (s[key] !== prev) {
          prev = s[key];
          onChange();
        }
      });
    },
    persisted: storageKey ? { storageKey, path: String(key), live: () => store.getState()[key] } : undefined,
  };
}
