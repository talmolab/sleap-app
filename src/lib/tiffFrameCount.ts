/**
 * The viewer's side of a TIFF stack that turns out shorter than its metadata
 * says. The reader takes the frame count from there when counting the pages
 * would be slow, and corrects it when a read runs past the last one.
 */

import type { TiffVideoBackend, Video } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { ellipsizeMiddle } from "@/lib/ellipsize";
import { toast } from "@/lib/notify";
import { syncTiffFrameCount, tiffBackendOf } from "@/lib/videoPixelInfo";

/** The frame count last seen of each open stack. */
const seen = new WeakMap<TiffVideoBackend, number>();

/**
 * Call after a frame of `video` was read. If it is a TIFF stack that lost frames,
 * shows the last one when the current frame is past it, updates the seekbar and
 * says so (once). `framesBefore` is the video's frame count before that read,
 * and before its file was opened.
 */
export function followTiffFrameCount(video: Video, framesBefore: number | null): void {
  const tiff = tiffBackendOf(video.backend);
  if (!tiff) return;
  syncTiffFrameCount(video);
  const frames = video.shape?.[0];
  if (!frames) return;
  const before = seen.get(tiff) ?? framesBefore ?? frames;
  seen.set(tiff, frames);

  const state = useAppStore.getState();
  if (state.video === video && state.frameIdx >= frames) state.setFrameIdx(frames - 1);
  if (frames >= before) return;
  state.markVideoUpdated();
  const name = String(video.filename).split(/[\\/]/).pop() ?? "";
  toast.warning(`${ellipsizeMiddle(name)} is shorter than expected`, {
    description: `It has ${frames} ${frames === 1 ? "frame" : "frames"}, not ${before}.`,
  });
}
