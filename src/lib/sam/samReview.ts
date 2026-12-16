/**
 * Reviewing SAM's masks frame by frame (the AI labeling panel's Segmentation
 * mode), as the panel reviews an AI app's poses: the frames with SAM masks
 * still predicted, going to the next or previous one, and deciding a frame at
 * once. Accept & next turns the frame's ticked SAM masks into user masks and
 * deletes the unticked ones (one undo step); Reject & next deletes them all.
 * The A / X keys do the same while the panel is open on a frame with SAM masks.
 *
 * A SAM mask is a predicted mask with source "sam3" (SegmentBoxWithSAM). Each
 * starts ticked unless SAM's score is below {@link SAM_UNSURE}; one corrected
 * with the brush or eraser (still in review, marked edited) starts ticked.
 */
import { create } from "zustand";
import { PredictedSegmentationMask, type Labels, type LabeledFrame, type SegmentationMask, type Video } from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands/CommandContext";
import { ReviewSamMasks } from "@/commands/maskCommands";
import { useAppStore } from "@/stores/appStore";
import { AI_LABELING_PANEL_ID } from "@/lib/aiReview";
import { isSamMaskEdited } from "./samEdits";

/** The `source` SAM masks carry. */
export const SAM_SOURCE = "sam3";

/** Below this SAM score a mask starts unticked (SAM3's predicted-IoU is usually ~0.9 on a good box). */
export const SAM_UNSURE = 0.8;

type Spot = { video: Video; frameIdx: number };

/** Whether `m` is a SAM mask waiting for review. */
export function isSamMask(m: SegmentationMask): m is PredictedSegmentationMask {
  return m instanceof PredictedSegmentationMask && m.source === SAM_SOURCE;
}

/** Indices of the SAM masks waiting for review on `lf`. */
export function samMasksOn(lf: LabeledFrame | null | undefined): number[] {
  return (lf?.masks ?? []).flatMap((m, i) => (isSamMask(m) ? [i] : []));
}

/** The frames with SAM masks to review, in video then frame order. */
export function samReviewFrames(labels: Labels | null): Spot[] {
  if (!labels) return [];
  const order = (s: Spot) => [labels.videos.indexOf(s.video), s.frameIdx] as const;
  return labels.labeledFrames
    .filter((lf) => samMasksOn(lf).length > 0)
    .map((lf) => ({ video: lf.video, frameIdx: lf.frameIdx }))
    .sort((a, b) => order(a)[0] - order(b)[0] || order(a)[1] - order(b)[1]);
}

/** The frame with SAM masks after (dir 1) or before (dir -1) `here`, wrapping; null with none elsewhere. */
export function neighbourSamFrame(labels: Labels | null, here: Spot | null, dir: 1 | -1): Spot | null {
  const frames = samReviewFrames(labels);
  if (frames.length === 0) return null;
  if (!here) return dir === 1 ? frames[0] : frames[frames.length - 1];
  const videos = labels?.videos ?? [];
  const cmp = (a: Spot, b: Spot) => videos.indexOf(a.video) - videos.indexOf(b.video) || a.frameIdx - b.frameIdx;
  const others = frames.filter((f) => cmp(f, here) !== 0);
  if (others.length === 0) return null;
  if (dir === 1) return others.find((f) => cmp(f, here) > 0) ?? others[0];
  return [...others].reverse().find((f) => cmp(f, here) < 0) ?? others[others.length - 1];
}

/** Which SAM masks the user ticked or unticked (others follow their score). */
export const useSamReviewStore = create<{
  picks: ReadonlyMap<SegmentationMask, boolean>;
  setPicked: (m: SegmentationMask, on: boolean) => void;
}>((set) => ({
  picks: new Map(),
  setPicked: (m, on) => set((s) => ({ picks: new Map(s.picks).set(m, on) })),
}));

/** Whether a SAM mask is kept on Accept & next: as ticked, else sure or corrected by the user. */
export function isPicked(m: PredictedSegmentationMask, picks = useSamReviewStore.getState().picks): boolean {
  return picks.get(m) ?? (isSamMaskEdited(m) || !(m.score < SAM_UNSURE));
}

const here = (): Spot | null => {
  const { video, frameIdx } = useAppStore.getState();
  return video ? { video, frameIdx } : null;
};

function goTo(spot: Spot | null): void {
  if (!spot) return;
  const app = useAppStore.getState();
  if (!app.labels?.videos.includes(spot.video)) return;
  if (app.video !== spot.video) app.setVideo(spot.video);
  useAppStore.getState().setFrameIdx(spot.frameIdx);
}

/** Go to the next (or previous) frame with SAM masks to review. */
export function goToSamNeighbour(dir: 1 | -1): void {
  goTo(neighbourSamFrame(useAppStore.getState().labels, here(), dir));
}

/**
 * Decide the SAM masks on the frame on screen, then go to the next frame with
 * some. Returns whether there was anything to decide.
 */
export async function decideSamFrameAndNext(action: "accept" | "reject"): Promise<boolean> {
  const { labels, labeledFrame } = useAppStore.getState();
  const idx = samMasksOn(labeledFrame);
  if (!labeledFrame || idx.length === 0) return false;
  const at = here();
  const picks = useSamReviewStore.getState().picks;
  const accept = action === "accept" ? idx.filter((i) => isPicked(labeledFrame.masks[i] as PredictedSegmentationMask, picks)) : [];
  const reject = idx.filter((i) => !accept.includes(i));
  await commandContext.execute(ReviewSamMasks, { accept, reject });
  goTo(neighbourSamFrame(labels, at, 1));
  return true;
}

/** A / X: Accept & next / Reject & next, while the AI labeling panel is open on a frame with SAM masks. */
export function handleSamReviewKey(key: "accept" | "reject"): boolean {
  const st = useAppStore.getState();
  if (!st.sidebarOpenPanels?.includes(AI_LABELING_PANEL_ID)) return false;
  if (samMasksOn(st.labeledFrame).length === 0) return false;
  void decideSamFrameAndNext(key);
  return true;
}
