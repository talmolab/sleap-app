/**
 * Queue a box on the displayed frame for a SAM mask.
 *
 * The box is in source coordinates. A backend that reads frames itself
 * (sleap-nn) needs nothing more. The in-app WebGPU worker needs the frame's
 * pixels: they come from the video player, which registers what it is showing
 * with {@link setDisplayedFrameSource}, and the frame image (and so SAM's mask)
 * is the displayed frame, which a cropped video offsets by its crop origin.
 */
import type { BoundingBox, Video } from "@talmolab/sleap-io.js";
import { cropOrigin } from "@/lib/cropTransform";
import { toast } from "@/lib/notify";
import { useAppStore } from "@/stores/appStore";
import { samFrameKey } from "./samClient";
import { enqueueSamBox, samBackend, useSamQueueStore, wasSegmented } from "./samQueue";

/** What the video player is showing: the decoded frame and which one it is. */
export interface DisplayedFrame {
  image: OffscreenCanvas | HTMLCanvasElement;
  video: Video;
  frameIdx: number;
}

const noFrame = () => null;
let displayedFrame: () => DisplayedFrame | null = noFrame;

/**
 * Called by the video player, so SAM can read the frame it shows. Returns the
 * unregister call, which leaves a newer player's registration alone (an old
 * player can unmount after its replacement mounted).
 */
export function setDisplayedFrameSource(source: () => DisplayedFrame | null): () => void {
  displayedFrame = source;
  return () => {
    if (displayedFrame === source) displayedFrame = noFrame;
  };
}

/** The last frame image read, so several boxes on one frame share one copy. */
let lastImage: { frameKey: string; image: ImageData } | null = null;

/**
 * Queue `box` (on the frame on screen) for a SAM mask. Returns at once: the box
 * shows as pending, and the mask lands on this frame when SAM answers, even if
 * the user has moved on (see samQueue.ts). The frame's pixels are copied now,
 * while it is displayed.
 */
export function segmentBoxWithSam(box: BoundingBox): boolean {
  const st = useAppStore.getState();
  const video = st.video;
  const frameIdx = st.frameIdx;
  if (!video) return false;
  if (!samBackend().needsImage) {
    // sleap-nn reads the frame from the video (or the project's embedded copy).
    return enqueueSamBox(box, { video, frameIdx, frameKey: `${frameIdx}`, image: null, offset: [0, 0] });
  }
  const shown = displayedFrame();
  if (!video || !shown || shown.video !== video || shown.frameIdx !== frameIdx) {
    // Still loading, or this frame has no image (a package may embed only
    // its labeled frames, and the player then shows an earlier one faded).
    toast.info("SAM needs this frame's image, which isn't loaded (or isn't in this file).");
    return false;
  }
  const { width, height } = shown.image;
  const frameKey = samFrameKey(video, frameIdx, width, height);
  let image = lastImage?.frameKey === frameKey ? lastImage.image : null;
  if (!image) {
    const ctx2d = shown.image.getContext("2d") as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!ctx2d) return false;
    image = ctx2d.getImageData(0, 0, width, height);
    lastImage = { frameKey, image };
  }
  return enqueueSamBox(box, { video, frameIdx, frameKey, image, offset: cropOrigin(video) ?? [0, 0] });
}

/** Segment the selected box on the current frame. */
export function segmentSelectedBoxWithSam(): void {
  const st = useAppStore.getState();
  const idx = st.selectedBboxIdx;
  const box = idx !== null ? st.labeledFrame?.bboxes[idx] : undefined;
  if (!box) {
    toast.info("Select a box first (click it).");
    return;
  }
  segmentBoxWithSam(box);
}

/** Whether `box` can be added to the queue: not queued or sent, and not segmented already. */
function addable(box: BoundingBox): boolean {
  return !useSamQueueStore.getState().pending.has(box) && !wasSegmented(box);
}

/** The boxes on the frame on screen that can be added to the SAM queue (drawn or predicted). */
export function addableBoxesOnFrame(): BoundingBox[] {
  return (useAppStore.getState().labeledFrame?.bboxes ?? []).filter(addable);
}

/**
 * The boxes on every frame that can be added to the SAM queue, with their
 * frames. Only for a backend that reads frames itself (sleap-nn): the WebGPU
 * worker needs the frame on screen.
 */
export function addableBoxesOnAllFrames(): { box: BoundingBox; video: Video; frameIdx: number }[] {
  const labels = useAppStore.getState().labels;
  if (!labels || samBackend().needsImage) return [];
  return labels.labeledFrames.flatMap((lf) =>
    lf.bboxes.filter(addable).map((box) => ({ box, video: lf.video, frameIdx: lf.frameIdx })),
  );
}

/** Queue every addable box on the frame on screen. Returns how many were queued. */
export function queueBoxesOnFrame(): number {
  return addableBoxesOnFrame().filter((b) => segmentBoxWithSam(b)).length;
}

/** Queue every addable box on every frame (sleap-nn only). Returns how many were queued. */
export function queueBoxesOnAllFrames(): number {
  let n = 0;
  for (const { box, video, frameIdx } of addableBoxesOnAllFrames()) {
    if (enqueueSamBox(box, { video, frameIdx, frameKey: `${frameIdx}`, image: null, offset: [0, 0] })) n++;
  }
  return n;
}
