/**
 * Video-overlay settings for projects with several skeletons: whether each
 * skeleton gets its own colour, and whether the skeleton legend shows.
 * Persisted; single-skeleton projects never read them.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows } from "@/lib/settings/crossWindowStorage";

export interface SkeletonOverlayState {
  /** Draw each skeleton in its own colour (off: marker shapes only). */
  colorBySkeleton: boolean;
  /** Show the skeleton legend on the video. */
  showLegend: boolean;
  set: (patch: Partial<Pick<SkeletonOverlayState, "colorBySkeleton" | "showLegend">>) => void;
}

export const useSkeletonOverlayStore = create<SkeletonOverlayState>()(
  persist(
    (set) => ({
      colorBySkeleton: true,
      showLegend: true,
      set: (patch) => set(patch),
    }),
    {
      name: "sleap-app-skeleton-overlay",
      version: 1,
      storage: crossWindowStorage<SkeletonOverlayState>(),
      partialize: (s) => ({ colorBySkeleton: s.colorBySkeleton, showLegend: s.showLegend }) as SkeletonOverlayState,
    },
  ),
);

followOtherWindows(useSkeletonOverlayStore);
