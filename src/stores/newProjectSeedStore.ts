/**
 * Transient handoff store for seeding `NewProjectDialog` with videos dropped
 * onto the Welcome screen (before any project is loaded).
 *
 * Kept separate from `appStore.ts` so the drop-to-new-project flow stays
 * decoupled from the core persisted store.
 */

import { create } from "zustand";
import type { PickedVideoFile } from "@/lib/resolveVideos";

interface NewProjectSeedStore {
  /** Videos queued to pre-populate `NewProjectDialog` when it opens. */
  pendingVideos: PickedVideoFile[];
  /** Queue videos for `NewProjectDialog` (replaces any unconsumed seed). */
  seedNewProjectWithVideos: (videos: PickedVideoFile[]) => void;
  /** Take and clear any pending videos (returns [] if none are queued). */
  consumePendingVideos: () => PickedVideoFile[];
}

export const useNewProjectSeedStore = create<NewProjectSeedStore>(
  (set, get) => ({
    pendingVideos: [],
    seedNewProjectWithVideos: (videos) =>
      set({ pendingVideos: videos.slice() }),
    consumePendingVideos: () => {
      const pending = get().pendingVideos;
      if (pending.length > 0) set({ pendingVideos: [] });
      return pending;
    },
  }),
);

/** Queue videos to pre-populate `NewProjectDialog` on open. */
export function seedNewProjectWithVideos(videos: PickedVideoFile[]): void {
  useNewProjectSeedStore.getState().seedNewProjectWithVideos(videos);
}

/** Drain any queued videos for `NewProjectDialog`. */
export function consumePendingVideos(): PickedVideoFile[] {
  return useNewProjectSeedStore.getState().consumePendingVideos();
}
