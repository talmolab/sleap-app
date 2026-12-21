/**
 * Reviewing the AI app's proposed poses frame by frame (the AI labeling
 * panel): which frames have some, going to the next or previous one, and
 * deciding a whole frame at once — Accept & next keeps each proposal's picked
 * nodes (one with none picked is rejected) as one undo step, Reject & next
 * drops them all. ⌘Z after Accept & next takes the frame back for review. The
 * A / X keys do the same while the AI labeling panel is open.
 *
 * Box labeling (the panel's "boxes" mode) reviews proposed boxes the same
 * way: Accept selected & next adds the ticked boxes as one undo step and drops
 * the unticked ones.
 */
import { useAppStore } from "@/stores/appStore";
import { boxPicked, pendingBoxes, pendingInstances, pickedNodes, useAiChangeStore, waitsOnCategory, type AiChange } from "@/stores/aiChangeStore";
import { toast } from "@/lib/notify";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { refuseEditIfViewOnly } from "@/lib/slpAccess";
import { mergeSuggestions } from "@/lib/suggestionEdits";
import { SuggestionFrame } from "@talmolab/sleap-io.js";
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

/** Go to the first suggested frame with no user labels, for the user to label (false when there is none). */
export function goToFirstUnlabeledSuggestion(): boolean {
  const labels = useAppStore.getState().labels;
  const sf = labels?.suggestions.find((s) => !(labels.find({ video: s.video, frameIdx: s.frameIdx })[0]?.userInstances.length ?? 0));
  if (!sf) return false;
  goTo({ video: sf.video, frameIdx: sf.frameIdx });
  return true;
}

/** Go to the next (or previous) frame with proposals. */
export function goToNeighbour(dir: 1 | -1): void {
  goTo(neighbourFrame(useAiChangeStore.getState().changes, here(), dir));
}

/** The frames with pending proposed boxes, in video then frame order (each once). */
export function boxReviewFrames(changes: readonly AiChange[]): Spot[] {
  const out: Spot[] = [];
  for (const c of pendingBoxes(changes)) {
    const last = out[out.length - 1];
    if (!last || last.video !== c.video || last.frameIdx !== c.frameIdx) out.push({ video: c.video!, frameIdx: c.frameIdx });
  }
  return out;
}

/** The pending proposed boxes on (video, frame). */
export function boxProposalsOn(changes: readonly AiChange[], video: Video | null, frameIdx: number): AiChange[] {
  return pendingBoxes(changes).filter((c) => c.video === video && c.frameIdx === frameIdx);
}

/** The frame with proposed boxes after (dir 1) or before (dir -1) `here`, wrapping; null with none elsewhere. */
export function neighbourBoxFrame(changes: readonly AiChange[], at: Spot | null, dir: 1 | -1): Spot | null {
  const frames = boxReviewFrames(changes);
  if (frames.length === 0) return null;
  const videos = useAppStore.getState().labels?.videos ?? [];
  const cmp = (a: Spot, b: Spot) => videos.indexOf(a.video) - videos.indexOf(b.video) || a.frameIdx - b.frameIdx;
  if (!at) return dir === 1 ? frames[0] : frames[frames.length - 1];
  const others = frames.filter((f) => cmp(f, at) !== 0);
  if (others.length === 0) return null;
  if (dir === 1) return others.find((f) => cmp(f, at) > 0) ?? others[0];
  return [...others].reverse().find((f) => cmp(f, at) < 0) ?? others[others.length - 1];
}

/** Go to the next (or previous) frame with proposed boxes. */
export function goToBoxNeighbour(dir: 1 | -1): void {
  goTo(neighbourBoxFrame(useAiChangeStore.getState().changes, here(), dir));
}

/** Start reviewing boxes: open the AI labeling panel in Box labeling and go to the first frame with proposed boxes (if this one has none). */
export function startBoxReview(): void {
  const st = useAiChangeStore.getState();
  st.setOpen(false);
  st.setLabelingMode("boxes");
  useAppStore.getState().openPanel(AI_LABELING_PANEL_ID);
  const at = here();
  if (at && boxProposalsOn(st.changes, at.video, at.frameIdx).length > 0) return;
  goTo(neighbourBoxFrame(st.changes, null, 1));
}

/**
 * Decide every proposed box on the frame on screen, then go to the next frame
 * with some. Accept adds the ticked ones (one undo step) and drops the rest;
 * a box waiting on a new category the user hasn't accepted is left as is.
 * Returns whether there was anything to decide.
 */
export async function decideBoxFrameAndNext(action: "accept" | "reject"): Promise<boolean> {
  const st = useAiChangeStore.getState();
  const at = here();
  const list = at ? boxProposalsOn(st.changes, at.video, at.frameIdx) : [];
  if (list.length === 0) return false;
  try {
    const keep: string[] = [];
    for (const c of list) {
      // Accepting leaves a box that waits on its new category for later.
      if (action === "accept" && waitsOnCategory(c)) continue;
      if (action === "accept" && boxPicked(c, st.threshold, st.boxPicks)) keep.push(c.id);
      else st.reject(c.id);
    }
    if (keep.length > 0) await st.acceptBoxes(keep);
  } catch (e) {
    toast.error((e as Error).message);
    return true;
  }
  goTo(neighbourBoxFrame(useAiChangeStore.getState().changes, at, 1));
  return true;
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
  try {
    const keep = list.map((c) => ({ id: c.id, nodes: pickedNodes(c, st.threshold, st.picks) }));
    // Dropped: rejected, or none of its nodes picked.
    for (const k of keep) if (action === "reject" || k.nodes.length === 0) st.reject(k.id);
    // The rest: one undo step for the frame, so ⌘Z brings them all back for review.
    if (action === "accept") await st.acceptFrame(keep.filter((k) => k.nodes.length > 0));
  } catch (e) {
    toast.error((e as Error).message);
    return true;
  }
  goTo(neighbourFrame(useAiChangeStore.getState().changes, at, 1));
  return true;
}

/** A / X: Accept & next / Reject & next, while the AI labeling panel is open and the frame has proposals. */
export function handleAiReviewKey(key: "accept" | "reject"): boolean {
  if (!useAppStore.getState().sidebarOpenPanels?.includes(AI_LABELING_PANEL_ID)) return false;
  if (useAiChangeStore.getState().labelingMode === "boxes") {
    const spot = here();
    if (!spot || boxProposalsOn(useAiChangeStore.getState().changes, spot.video, spot.frameIdx).length === 0) return false;
    void decideBoxFrameAndNext(key);
    return true;
  }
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
 * `count` frames of a video `length` frames long, as far as possible from the
 * frames it already has (`taken`: suggested or labeled) and from each other.
 * With nothing taken, evenly spaced from frame 0 (frame i·length/count, as the
 * Suggestions panel's stride picker does); otherwise each pick is the middle
 * of the widest gap left (a video's ends count as edges), so a second batch
 * lands halfway between the first instead of right next to it. Stops early
 * when no gap is left. Pure; returns the picks ascending.
 */
export function spreadFrames(length: number, taken: readonly number[], count: number): number[] {
  if (length <= 0 || count <= 0) return [];
  const points = [...new Set(taken.filter((f) => Number.isInteger(f) && f >= 0 && f < length))].sort((a, b) => a - b);
  if (points.length === 0) {
    const out = Array.from({ length: Math.min(count, length) }, (_, i) => Math.floor((i * length) / Math.min(count, length)));
    return [...new Set(out)];
  }
  const picks: number[] = [];
  for (let n = 0; n < count; n++) {
    // The best spot: the video's first or last frame, or the middle of a gap,
    // scored by its distance to the nearest taken frame.
    let best = -1;
    let bestScore = 0;
    if (points[0] > 0 && points[0] > bestScore) {
      best = 0;
      bestScore = points[0];
    }
    for (let i = 0; i + 1 < points.length; i++) {
      const mid = Math.floor((points[i] + points[i + 1]) / 2);
      const score = Math.min(mid - points[i], points[i + 1] - mid);
      if (score > bestScore) {
        best = mid;
        bestScore = score;
      }
    }
    const last = points[points.length - 1];
    if (length - 1 - last > bestScore) {
      best = length - 1;
      bestScore = length - 1 - last;
    }
    if (best < 0 || bestScore < 1) break;
    picks.push(best);
    const at = points.findIndex((p) => p > best);
    points.splice(at === -1 ? points.length : at, 0, best);
  }
  return picks.sort((a, b) => a - b);
}

/**
 * Add `total` frames to the suggestions list for the AI app to label, split
 * evenly over the videos and spread out within each (spreadFrames): away from
 * frames already suggested or labeled, so clicking again fills the gaps.
 * Returns how many were added.
 */
export async function generateFramesToLabel(total = FRAMES_TO_GENERATE): Promise<number> {
  const labels = useAppStore.getState().labels;
  if (!labels || labels.videos.length === 0) return 0;
  if (refuseEditIfViewOnly()) return 0;
  const counts = splitEvenly(total, labels.videos.length);
  const made: SuggestionFrame[] = [];
  labels.videos.forEach((video, i) => {
    const taken = [
      ...labels.suggestions.filter((s) => s.video === video).map((s) => s.frameIdx),
      ...labels.labeledFrames.filter((f) => f.video === video && f.userInstances.length > 0).map((f) => f.frameIdx),
    ];
    for (const frameIdx of spreadFrames(video.shape?.[0] ?? 0, taken, counts[i])) made.push(new SuggestionFrame({ video, frameIdx }));
  });
  const next = mergeSuggestions(labels.suggestions, made);
  const added = next.length - labels.suggestions.length;
  if (added > 0) {
    labels.suggestions = next;
    useAppStore.getState().markChanged();
    // Project-level suggestions aren't in the frame journal → structural.
    dirtyFrameTracker.markStructural();
  }
  return added;
}
