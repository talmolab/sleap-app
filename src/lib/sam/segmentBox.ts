/**
 * Segment a box on the displayed frame with SAM, and add the mask.
 *
 * The frame's pixels come from the video player, which registers what it is
 * showing with {@link setDisplayedFrameSource}. The box is in source
 * coordinates; the frame image (and so SAM's mask) is the displayed frame,
 * which a cropped video offsets by its crop origin.
 */
import type { BoundingBox, Video } from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands/CommandContext";
import { SegmentBoxWithSAM } from "@/commands/maskCommands";
import { cropOrigin } from "@/lib/cropTransform";
import { toast } from "@/lib/notify";
import { useAppStore } from "@/stores/appStore";
import { samFrameKey, segmentWithSam } from "./samClient";
import { SAM_NO_WEBGPU, clampBox, type SamBox } from "./samMask";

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

/** Boxes being segmented, so a second request for the same one waits. */
const inFlight = new WeakSet<BoundingBox>();

/**
 * Segment `box` (on the current frame) with SAM and add the mask to that
 * frame. Does nothing, with a note, if the frame changes before SAM answers.
 */
export async function segmentBoxWithSam(box: BoundingBox): Promise<void> {
  const st = useAppStore.getState();
  const video = st.video;
  const frameIdx = st.frameIdx;
  const shown = displayedFrame();
  if (!video || !shown || shown.video !== video || shown.frameIdx !== frameIdx) {
    // Still loading, or this frame has no image (a package may embed only
    // its labeled frames, and the player then shows an earlier one faded).
    toast.info("SAM needs this frame's image, which isn't loaded (or isn't in this file).");
    return;
  }
  if (inFlight.has(box)) return;
  const { width, height } = shown.image;
  const [ox, oy] = cropOrigin(video) ?? [0, 0];
  const region = clampBox([box.x1 - ox, box.y1 - oy, box.x2 - ox, box.y2 - oy] as SamBox, width, height);
  if (!region) {
    toast.info("That box is outside the frame.");
    return;
  }
  const ctx2d = shown.image.getContext("2d") as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (!ctx2d) return;
  const image = ctx2d.getImageData(0, 0, width, height);

  inFlight.add(box);
  try {
    const r = await segmentWithSam(samFrameKey(video, frameIdx, width, height), image, region);
    const now = useAppStore.getState();
    if (now.video !== video || now.frameIdx !== frameIdx) {
      toast.info(`SAM finished after you left frame ${frameIdx + 1}; go back and segment the box again.`);
      return;
    }
    await commandContext.execute(SegmentBoxWithSAM, {
      box,
      raster: r.mask,
      height: r.height,
      width: r.width,
      offset: [ox, oy],
      score: r.score,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    toast.error(message.startsWith("SAM ") ? message : `SAM failed: ${message}`);
    // Without WebGPU every new box would fail the same way: stop trying.
    if (message === SAM_NO_WEBGPU) useAppStore.getState().set("samForBoxes", false);
  } finally {
    inFlight.delete(box);
  }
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
  void segmentBoxWithSam(box);
}
