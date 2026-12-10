/**
 * Preferences with several windows open, and the desktop preferences file:
 *
 *   - saves merge with what other windows saved (no stale overwrites)
 *   - a window adopts another window's saves (`storage` events)
 *   - nothing writes in a loop
 *   - the preferences file is restored into an empty origin, once, and a
 *     failed write is retried and shows as a save error in the Preferences
 *     footer
 *
 * Two windows are simulated with two stores persisted under the same key:
 * each has its own in-memory state, they share localStorage, and a
 * `storage` event is what the browser would deliver to the other window.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows, mergeSaved, sameValue } from "@/lib/settings/crossWindowStorage";
import {
  configurePreferencesFile,
  flushPreferencesFile,
  folderOf,
  parsePreferencesFile,
  preferencesFilePath,
  PREFERENCES_PATH_GLOBAL,
  registerPreferenceStore,
  restorePreferencesFromFile,
  RESTORE_MARKER_KEY,
  type StoredBlob,
} from "@/lib/settings/preferencesFile";
import { useAppStore, PREFERENCES_STORAGE_KEY } from "@/stores/appStore";
import { isPreferencesFileError, usePreferencesStore } from "@/stores/preferencesStore";

const warnings: string[] = [];
vi.mock("@/lib/notify", () => ({
  toast: Object.assign(() => {}, {
    warning: (title: string, opts?: { description?: string }) => warnings.push(`${title}\n${opts?.description}`),
    success: () => {},
    error: () => {},
    info: () => {},
  }),
}));

const KEY = "sleap-test-prefs";

interface Prefs {
  size: number;
  color: string;
  /** What's open in this window (kept per window). */
  panel: string;
  /** Not saved. */
  busy: boolean;
  set: (patch: Partial<Prefs>) => void;
}

const stops: (() => void)[] = [];

/** One "window": its own store over the shared localStorage. */
function openWindow() {
  const store = create<Prefs>()(
    persist(
      (set) => ({ size: 4, color: "red", panel: "a", busy: false, set: (patch) => set(patch) }),
      {
        name: KEY,
        storage: crossWindowStorage<Partial<Prefs>>(),
        partialize: (s) => ({ size: s.size, color: s.color, panel: s.panel }),
      },
    ),
  );
  stops.push(followOtherWindows(store, { localOnly: ["panel"] }));
  return store;
}

/** What the browser does in every OTHER window after a save. */
function deliver(key = KEY) {
  window.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }));
}

function saved(key = KEY): Record<string, unknown> {
  return (JSON.parse(localStorage.getItem(key) ?? "null") as { state: Record<string, unknown> }).state;
}

/** Counts localStorage writes to `key`. */
function countWrites(key = KEY) {
  const original = localStorage.setItem.bind(localStorage);
  const define = (value: Storage["setItem"]) =>
    Object.defineProperty(localStorage, "setItem", { value, configurable: true, writable: true });
  const counter = { n: 0, stop: () => define(original) };
  define((k: string, v: string) => {
    if (k === key) counter.n++;
    original(k, v);
  });
  return counter;
}

async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(done()).toBe(true);
}

const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  localStorage.clear();
  configurePreferencesFile({ writer: null, debounceMs: 500 });
});
afterEach(() => {
  while (stops.length) stops.pop()!();
  configurePreferencesFile({ writer: null, debounceMs: 500 });
});

describe("mergeSaved", () => {
  it("writes the fields this window changed and keeps everything else stored", () => {
    const prev = { size: 4, color: "red" };
    const mine = { size: 6, color: "red" };
    const theirs = { size: 4, color: "blue", newer: true };
    expect(mergeSaved(mine, prev, theirs)).toEqual({ size: 6, color: "blue", newer: true });
  });

  it("writes this window's copy when nothing is stored", () => {
    expect(mergeSaved({ size: 6 }, { size: 4 }, null)).toEqual({ size: 6 });
  });

  it("compares saved values by content, not key order", () => {
    expect(sameValue({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(sameValue({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
  });
});

describe("two windows", () => {
  it("a stale window doesn't overwrite what another window saved", async () => {
    const a = openWindow();
    const b = openWindow();
    a.getState().set({ size: 6 });
    // B hasn't heard about it yet and changes something else.
    b.getState().set({ color: "blue" });
    expect(saved()).toEqual({ size: 6, color: "blue", panel: "a" });
    // ...and takes A's change while saving.
    await flushMicrotasks();
    expect(b.getState().size).toBe(6);
  });

  it("follows another window's saves", () => {
    const a = openWindow();
    const b = openWindow();
    a.getState().set({ size: 8, color: "green" });
    deliver();
    expect(b.getState().size).toBe(8);
    expect(b.getState().color).toBe("green");
  });

  it("keeps window-local fields to itself, but still saves them", () => {
    const a = openWindow();
    const b = openWindow();
    a.getState().set({ panel: "z" });
    deliver();
    expect(b.getState().panel).toBe("a");
    expect(saved().panel).toBe("z");
    // B saving something else doesn't put its own panel back.
    b.getState().set({ size: 5 });
    expect(saved()).toEqual({ size: 5, color: "red", panel: "z" });
  });

  it("doesn't write in a loop", async () => {
    const a = openWindow();
    const b = openWindow();
    a.getState().set({ size: 7 });
    // (The counter does see writes.)
    const probe = countWrites();
    localStorage.setItem(KEY, localStorage.getItem(KEY)!);
    probe.stop();
    expect(probe.n).toBe(1);
    const writes = countWrites();
    try {
      // Both windows hear the save (A's own copy is a no-op), twice over.
      deliver();
      deliver();
      await flushMicrotasks();
      // Unsaved changes still go through persist, but the stored text is the same.
      b.getState().set({ busy: true });
      a.getState().set({ busy: true });
    } finally {
      writes.stop();
    }
    expect(writes.n).toBe(0);
    expect(b.getState().size).toBe(7);
  });

  it("ignores a save in another build's format", () => {
    openWindow();
    const b = openWindow();
    localStorage.setItem(KEY, JSON.stringify({ state: { size: 99 }, version: 5 }));
    deliver();
    expect(b.getState().size).toBe(4);
  });
});

describe("app preferences across windows", () => {
  it("adopts another window's display settings and recent projects, not its open panels", () => {
    const before = useAppStore.getState();
    const theirs = {
      ...JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY) ?? '{"state":{}}').state,
      markerSize: before.markerSize + 3,
      recentProjects: [{ path: "/data/other.slp", openedAt: 1 }],
      sidebarOpenPanels: ["nonexistent-panel-from-other-window"],
    };
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: PREFERENCES_STORAGE_KEY,
        newValue: JSON.stringify({ state: theirs, version: 0 }),
      }),
    );
    const after = useAppStore.getState();
    expect(after.markerSize).toBe(before.markerSize + 3);
    expect(after.recentProjects.map((p) => p.path)).toEqual(["/data/other.slp"]);
    expect(after.sidebarOpenPanels).toEqual(before.sidebarOpenPanels);
  });
});

describe("desktop preferences file: restoring", () => {
  const file = (stores: Record<string, StoredBlob>) => JSON.stringify({ format: 1, stores });

  it("restores every store into an empty origin", () => {
    const text = file({
      "sleap-app-preferences": { state: { markerSize: 9 }, version: 0 },
      "sleap-app-environment": { state: { sleapNnChannel: "stable" }, version: 1 },
    });
    expect(restorePreferencesFromFile(text, localStorage).sort()).toEqual([
      "sleap-app-environment",
      "sleap-app-preferences",
    ]);
    expect(JSON.parse(localStorage.getItem("sleap-app-preferences")!)).toEqual({ state: { markerSize: 9 }, version: 0 });
    expect(localStorage.getItem(RESTORE_MARKER_KEY)).not.toBeNull();
  });

  it("leaves stores this origin already has alone", () => {
    localStorage.setItem("sleap-app-preferences", JSON.stringify({ state: { markerSize: 2 }, version: 0 }));
    const text = file({
      "sleap-app-preferences": { state: { markerSize: 9 }, version: 0 },
      "sleap-app-environment": { state: { sleapNnChannel: "stable" }, version: 1 },
    });
    expect(restorePreferencesFromFile(text, localStorage)).toEqual(["sleap-app-environment"]);
    expect(JSON.parse(localStorage.getItem("sleap-app-preferences")!).state.markerSize).toBe(2);
  });

  it("restores only once per origin, so a removed store stays removed", () => {
    const text = file({ "sleap-app-preferences": { state: { markerSize: 9 }, version: 0 } });
    restorePreferencesFromFile(text, localStorage);
    localStorage.removeItem("sleap-app-preferences");
    expect(restorePreferencesFromFile(text, localStorage)).toEqual([]);
    expect(localStorage.getItem("sleap-app-preferences")).toBeNull();
  });

  it("marks the origin checked even without a file, and ignores junk", () => {
    expect(restorePreferencesFromFile(null, localStorage)).toEqual([]);
    expect(localStorage.getItem(RESTORE_MARKER_KEY)).not.toBeNull();
    expect(parsePreferencesFile("not json")).toBeNull();
    expect(
      parsePreferencesFile(
        JSON.stringify({ stores: { "other-site": { state: {} }, "sleap-x": { state: [] }, "sleap-ok": { state: {} } } }),
      ),
    ).toEqual({ "sleap-ok": { state: {} } });
  });

  it("looks again next launch when there's a file it can't use", () => {
    for (const unusable of ["", "{ not json", "[]"]) {
      expect(restorePreferencesFromFile(unusable, localStorage)).toEqual([]);
      expect(localStorage.getItem(RESTORE_MARKER_KEY)).toBeNull();
    }
    const text = file({ "sleap-app-preferences": { state: { markerSize: 9 }, version: 0 } });
    expect(restorePreferencesFromFile(text, localStorage)).toEqual(["sleap-app-preferences"]);
  });

  it("a restored origin hydrates the stores from the file", () => {
    restorePreferencesFromFile(file({ [KEY]: { state: { size: 11, color: "teal", panel: "q" } } }), localStorage);
    const w = openWindow();
    expect(w.getState().size).toBe(11);
    expect(w.getState().color).toBe("teal");
  });
});

describe("desktop preferences file: writing", () => {
  it("writes changed stores once per burst of changes, and a failure is a save error", async () => {
    const calls: Record<string, StoredBlob | null>[] = [];
    let fail: string | null = null;
    configurePreferencesFile({
      debounceMs: 5,
      writer: async (stores) => {
        if (fail) throw new Error(fail);
        calls.push(stores);
      },
    });
    const a = openWindow();
    registerPreferenceStore(KEY);
    a.getState().set({ size: 5 });
    a.getState().set({ size: 6 });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.length).toBe(1);
    expect(calls[0][KEY]).toEqual({ state: { size: 6, color: "red", panel: "a" }, version: 0 });

    usePreferencesStore.setState({ saveError: null });
    fail = "disk full";
    a.getState().set({ size: 7 });
    expect(await flushPreferencesFile()).toBe("disk full");
    const err = usePreferencesStore.getState().saveError;
    expect(isPreferencesFileError(err)).toBe(true);
    expect(err).toContain("disk full");

    // The next good write clears it, and includes the store that failed.
    fail = null;
    expect(await flushPreferencesFile()).toBeNull();
    expect(usePreferencesStore.getState().saveError).toBeNull();
    expect(calls.at(-1)![KEY]).toEqual({ state: { size: 7, color: "red", panel: "a" }, version: 0 });
  });

  it("never drops a store from the file just because this origin hasn't saved it", async () => {
    const calls: Record<string, StoredBlob | null>[] = [];
    configurePreferencesFile({ debounceMs: 5, writer: async (stores) => void calls.push(stores) });
    registerPreferenceStore("sleap-never-saved");
    expect(await flushPreferencesFile()).toBeNull();
    expect(calls).toEqual([]);
  });

  it("tries a failed write again by itself, a few times", async () => {
    const tries: number[] = [];
    let fail = true;
    configurePreferencesFile({
      debounceMs: 1,
      retryMs: [5, 5, 5],
      writer: async () => {
        tries.push(1);
        if (fail) throw new Error("in use");
      },
    });
    const a = openWindow();
    registerPreferenceStore(KEY);
    a.getState().set({ size: 5 });
    await waitFor(() => tries.length === 4);
    await new Promise((r) => setTimeout(r, 30));
    expect(tries).toHaveLength(4);
    // A new change starts over, and a try that works is the last one.
    a.getState().set({ size: 6 });
    await waitFor(() => tries.length === 5);
    fail = false;
    await waitFor(() => tries.length === 6);
    await new Promise((r) => setTimeout(r, 30));
    expect(tries).toHaveLength(6);
    expect(usePreferencesStore.getState().saveError).toBeNull();
  });

  it("says where a damaged file was kept", async () => {
    warnings.length = 0;
    configurePreferencesFile({ debounceMs: 1, writer: async () => "/home/me/preferences-unreadable-1.json" });
    const a = openWindow();
    registerPreferenceStore(KEY);
    a.getState().set({ size: 5 });
    await waitFor(() => warnings.length > 0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("/home/me/preferences-unreadable-1.json");
  });

  it("is shown at its real path", () => {
    const w = window as unknown as Record<string, unknown>;
    expect(preferencesFilePath()).toBe("~/.sleap/app/preferences.json");
    w[PREFERENCES_PATH_GLOBAL] = "D:\\sleap\\app\\preferences.json";
    try {
      expect(preferencesFilePath()).toBe("D:\\sleap\\app\\preferences.json");
    } finally {
      delete w[PREFERENCES_PATH_GLOBAL];
    }
    expect(folderOf("D:\\sleap\\app\\preferences.json")).toBe("D:\\sleap\\app");
    expect(folderOf("~/.sleap/app/preferences.json")).toBe("~/.sleap/app");
  });

  it("isn't written at all in the browser", async () => {
    configurePreferencesFile({ writer: null });
    const a = openWindow();
    a.getState().set({ size: 5 });
    expect(await flushPreferencesFile()).toBeNull();
  });
});
