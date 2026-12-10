/**
 * Video-overlay settings for projects with several skeletons: whether each
 * skeleton gets its own colour, whether the skeleton legend shows, and the
 * colours and node shapes picked per skeleton in the legend (per project, by
 * skeleton name; never written to the .slp). Persisted; single-skeleton
 * projects never read them.
 */
import { create } from "zustand";
import type { SkeletonStyleOverride } from "@/lib/skeletonStyle";
import { persist } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows } from "@/lib/settings/crossWindowStorage";

export interface SkeletonOverlayState {
  /** Draw each skeleton in its own colour (off: marker shapes only). */
  colorBySkeleton: boolean;
  /** Show the skeleton legend on the video. */
  showLegend: boolean;
  /** Picked looks: project key → skeleton name → colour / shape. */
  styleOverrides: Record<string, Record<string, SkeletonStyleOverride>>;
  set: (patch: Partial<Pick<SkeletonOverlayState, "colorBySkeleton" | "showLegend">>) => void;
  /** Merge `patch` into a skeleton's picked look; `null` resets it. */
  setStyleOverride: (projectKey: string, skeletonName: string, patch: SkeletonStyleOverride | null) => void;
}

/** Projects whose picks are kept (most recent last), so storage can't grow without end. */
const MAX_PROJECTS = 50;

/** Stable empty map for a project with no picks. */
export const NO_STYLE_OVERRIDES: Readonly<Record<string, SkeletonStyleOverride>> = Object.freeze({});

export const useSkeletonOverlayStore = create<SkeletonOverlayState>()(
  persist(
    (set) => ({
      colorBySkeleton: true,
      showLegend: true,
      styleOverrides: {},
      set: (patch) => set(patch),
      setStyleOverride: (projectKey, skeletonName, patch) =>
        set((s) => {
          const { [projectKey]: current, ...rest } = s.styleOverrides;
          const project = { ...(current ?? {}) };
          if (patch === null) delete project[skeletonName];
          else project[skeletonName] = { ...project[skeletonName], ...patch };
          // This project becomes the most recent; the oldest beyond the cap go.
          const next = Object.keys(project).length ? { ...rest, [projectKey]: project } : rest;
          const keys = Object.keys(next);
          for (const k of keys.slice(0, Math.max(0, keys.length - MAX_PROJECTS))) delete next[k];
          return { styleOverrides: next };
        }),
    }),
    {
      name: "sleap-app-skeleton-overlay",
      version: 2,
      storage: crossWindowStorage<SkeletonOverlayState>(),
      // v1 had no picks: keep its two switches.
      migrate: (old) => ({ styleOverrides: {}, ...(old as object) }) as SkeletonOverlayState,
      partialize: (s) =>
        ({ colorBySkeleton: s.colorBySkeleton, showLegend: s.showLegend, styleOverrides: s.styleOverrides }) as SkeletonOverlayState,
    },
  ),
);

followOtherWindows(useSkeletonOverlayStore);
