/**
 * Reviewing the AI app's proposed poses frame by frame (the AI labeling
 * panel): which frames have some, going to the next or previous one, and
 * deciding a whole frame at once — Accept & next keeps each proposal's picked
 * nodes (one with none picked is rejected), Reject & next drops them all. The
 * A / X keys do the same while the AI labeling panel is open.
 */
import { useAppStore } from "@/stores/appStore";
import { pendingInstances, pickedNodes, useAiChangeStore, type AiChange } from "@/stores/aiChangeStore";
import { toast } from "@/lib/notify";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { refuseEditIfViewOnly } from "@/lib/slpAccess";
import { mergeSuggestions } from "@/lib/suggestionEdits";
import { runSuggestionGeneration } from "@/lib/suggestionStrategies";
import type { Video } from "@/types";

export const AI_LABELING_PANEL_ID = "ai-labeling";

type Spot = { video: Video; frameIdx: number };

/** The frames with pending proposals, in video then frame order (each once). */
export function reviewFrames(changes: readonly AiChange[]): Spot[] {
  const out: Spot[] = [];
  for (const c of pendingInstances(changes)) {
    const last = out[out.length - 1];
    if (!last || last.video !== c.video || last.frameIdx !== c.frameIdx) out.push({ video: c.video!, frameIdx: c.frameIdx });
  }
  return out;
}

/** The pending proposals on (video, frame). */
export function proposalsOn(changes: readonly AiChange[], video: Video | null, frameIdx: number): AiChange[] {
  return pendingInstances(changes).filter((c) => c.video === video && c.frameIdx === frameIdx);
}

/** The frame with proposals after (dir 1) or before (dir -1) the one on screen, wrapping; null with none elsewhere. */
export function neighbourFrame(changes: readonly AiChange[], here: Spot | null, dir: 1 | -1): Spot | null {
  const frames = reviewFrames(changes);
  if (frames.length === 0) return null;
  const videos = useAppStore.getState().labels?.videos ?? [];
  const key = (s: Spot) => [videos.indexOf(s.video), s.frameIdx] as const;
  const cmp = (a: Spot, b: Spot) => key(a)[0] - key(b)[0] || key(a)[1] - key(b)[1];
  if (!here) return dir === 1 ? frames[0] : frames[frames.length - 1];
  const others = frames.filter((f) => cmp(f, here) !== 0);
  if (others.length === 0) return null;
  if (dir === 1) return others.find((f) => cmp(f, here) > 0) ?? others[0];
  return [...others].reverse().find((f) => cmp(f, here) < 0) ?? others[others.length - 1];
}

function goTo(spot: Spot | null): void {
  if (!spot) return;
  const app = useAppStore.getState();
  if (!app.labels?.videos.includes(spot.video)) return;
  if (app.video !== spot.video) app.setVideo(spot.video);
  useAppStore.getState().setFrameIdx(spot.frameIdx);
}

const here = (): Spot | null => {
  const { video, frameIdx } = useAppStore.getState();
  return video ? { video, frameIdx } : null;
};

/** Go to the next (or previous) frame with proposals. */
export function goToNeighbour(dir: 1 | -1): void {
  goTo(neighbourFrame(useAiChangeStore.getState().changes, here(), dir));
}

/** Start reviewing: open the AI labeling panel and go to the first frame with proposals (if this one has none). */
export function startReview(): void {
  const st = useAiChangeStore.getState();
  st.setOpen(false);
  useAppStore.getState().openPanel(AI_LABELING_PANEL_ID);
  const at = here();
  if (at && proposalsOn(st.changes, at.video, at.frameIdx).length > 0) return;
  goTo(neighbourFrame(st.changes, null, 1));
}

/**
 * Decide every proposal on the frame on screen, then go to the next frame with
 * some. Accept keeps each one's picked nodes (none picked = rejected).
 * Returns whether there was anything to decide.
 */
export async function decideFrameAndNext(action: "accept" | "reject"): Promise<boolean> {
  const st = useAiChangeStore.getState();
  const at = here();
  const list = at ? proposalsOn(st.changes, at.video, at.frameIdx) : [];
  if (list.length === 0) return false;
  for (const c of list) {
    const keep = pickedNodes(c, st.threshold, st.picks);
    try {
      if (action === "reject" || keep.length === 0) st.reject(c.id);
      else await st.accept(c.id, undefined, { nodes: keep });
    } catch (e) {
      toast.error((e as Error).message);
      return true;
    }
  }
  goTo(neighbourFrame(useAiChangeStore.getState().changes, at, 1));
  return true;
}

/** A / X: Accept & next / Reject & next, while the AI labeling panel is open and the frame has proposals. */
export function handleAiReviewKey(key: "accept" | "reject"): boolean {
  if (!useAppStore.getState().sidebarOpenPanels?.includes(AI_LABELING_PANEL_ID)) return false;
  const at = here();
  if (!at || proposalsOn(useAiChangeStore.getState().changes, at.video, at.frameIdx).length === 0) return false;
  void decideFrameAndNext(key);
  return true;
}

/** How many frames "Generate frames" adds for the AI app to label. */
export const FRAMES_TO_GENERATE = 20;

/** `total` split over `n` videos as evenly as possible (the first ones get the remainder). */
export function splitEvenly(total: number, n: number): number[] {
  return Array.from({ length: n }, (_, i) => Math.floor(total / n) + (i < total % n ? 1 : 0));
}

/**
 * Add `total` frames to the suggestions list for the AI app to label: spread
 * evenly over each video (the Suggestions panel's default "stride" picker),
 * skipping frames already suggested. Returns how many were added.
 */
export async function generateFramesToLabel(total = FRAMES_TO_GENERATE): Promise<number> {
  const labels = useAppStore.getState().labels;
  if (!labels || labels.videos.length === 0) return 0;
  if (refuseEditIfViewOnly()) return 0;
  const counts = splitEvenly(total, labels.videos.length);
  let next = labels.suggestions;
  for (let i = 0; i < labels.videos.length; i++) {
    if (counts[i] === 0) continue;
    const made = await runSuggestionGeneration(labels, { method: "stride", videos: [labels.videos[i]], perVideo: counts[i] });
    next = mergeSuggestions(next, made);
  }
  const added = next.length - labels.suggestions.length;
  if (added > 0) {
    labels.suggestions = next;
    useAppStore.getState().markChanged();
    // Project-level suggestions aren't in the frame journal → structural.
    dirtyFrameTracker.markStructural();
  }
  return added;
}
