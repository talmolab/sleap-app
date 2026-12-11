/**
 * The way back to the evaluation window after it opened an instance's frame on
 * the video. The Metrics window sets it when it opens a frame and clears it
 * once the evaluation window is open again; the Compare Model Predictions
 * panel shows a "Back to evaluation" button while it is set. Session only.
 */
import { create } from "zustand";

interface EvalReturnState {
  /** Reopen the evaluation window where it was left, or null when there's nothing to go back to. */
  returnToEvaluation: (() => void) | null;
  setReturnToEvaluation: (fn: (() => void) | null) => void;
}

export const useEvalReturnStore = create<EvalReturnState>()((set) => ({
  returnToEvaluation: null,
  setReturnToEvaluation: (fn) => set({ returnToEvaluation: fn }),
}));
