/**
 * The worker file browser's remembered settings (`RemoteFileBrowser`): one
 * view + sort for every folder and worker, the window's size, and per-worker
 * Favorites and Recents. Recents double as "Date Last Opened" — the worker
 * has no idea what this app opened.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows } from "@/lib/settings/crossWindowStorage";
import { DEFAULT_SORT, type BrowserView, type SortSpec } from "@/lib/remoteBrowser";

export interface RecentItem {
  path: string;
  isDir: boolean;
  /** `Date.now()` when it was last picked. */
  openedAt: number;
}

export const MAX_RECENTS = 10;

interface RemoteBrowserState {
  view: BrowserView;
  sort: SortSpec;
  /** Last dragged-to window size, px; null = the default size. */
  size: { width: number; height: number } | null;
  /**
   * Window sizes of the browsers that aren't a worker's (the Locate window,
   * by its source key): they hold more, so they don't share the worker
   * browser's size.
   */
  sizes: Record<string, { width: number; height: number }>;
  /** Columns view: the last width a column was dragged to — new columns open at it. Null = default. */
  columnWidth: number | null;
  /** Width of the sidebar, px; null = default. */
  sidebarWidth: number | null;
  /** Width of the inspector pane (where a browser has one), px; null = default. */
  inspectorWidth: number | null;
  /** Whether the inspector pane is showing. */
  inspectorOpen: boolean;
  /** Pinned folders, per worker key. */
  favorites: Record<string, string[]>;
  /** Newest first, per worker key, at most `MAX_RECENTS`. */
  recents: Record<string, RecentItem[]>;

  setView: (view: BrowserView) => void;
  setSort: (sort: SortSpec) => void;
  setSize: (size: { width: number; height: number }) => void;
  setSizeFor: (key: string, size: { width: number; height: number }) => void;
  setColumnWidth: (width: number) => void;
  setSidebarWidth: (width: number) => void;
  setInspectorWidth: (width: number) => void;
  setInspectorOpen: (open: boolean) => void;
  toggleFavorite: (workerKey: string, path: string) => void;
  removeFavorite: (workerKey: string, path: string) => void;
  addRecent: (workerKey: string, path: string, isDir: boolean) => void;
}

export const useRemoteBrowserStore = create<RemoteBrowserState>()(
  persist(
    (set) => ({
      view: "list",
      sort: DEFAULT_SORT,
      size: null,
      sizes: {},
      columnWidth: null,
      sidebarWidth: null,
      inspectorWidth: null,
      inspectorOpen: true,
      favorites: {},
      recents: {},

      setView: (view) => set({ view }),
      setSort: (sort) => set({ sort }),
      setSize: (size) => set({ size }),
      setSizeFor: (key, size) => set((s) => ({ sizes: { ...s.sizes, [key]: size } })),
      setColumnWidth: (columnWidth) => set({ columnWidth }),
      setSidebarWidth: (sidebarWidth) => set({ sidebarWidth }),
      setInspectorWidth: (inspectorWidth) => set({ inspectorWidth }),
      setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
      toggleFavorite: (workerKey, path) =>
        set((s) => {
          const current = s.favorites[workerKey] ?? [];
          const next = current.includes(path) ? current.filter((p) => p !== path) : [...current, path];
          return { favorites: { ...s.favorites, [workerKey]: next } };
        }),
      removeFavorite: (workerKey, path) =>
        set((s) => ({
          favorites: { ...s.favorites, [workerKey]: (s.favorites[workerKey] ?? []).filter((p) => p !== path) },
        })),
      addRecent: (workerKey, path, isDir) =>
        set((s) => {
          const rest = (s.recents[workerKey] ?? []).filter((r) => r.path !== path);
          const next = [{ path, isDir, openedAt: Date.now() }, ...rest].slice(0, MAX_RECENTS);
          return { recents: { ...s.recents, [workerKey]: next } };
        }),
    }),
    { name: "sleap-app-remote-browser", version: 1, storage: crossWindowStorage<RemoteBrowserState>() },
  ),
);
followOtherWindows(useRemoteBrowserStore);
