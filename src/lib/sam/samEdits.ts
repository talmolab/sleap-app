/**
 * SAM masks the user corrected with the brush or eraser before reviewing them.
 * A SAM mask stays a prediction while it waits for review, so a correction
 * keeps it in the review list (marked "edited", and kept on Accept & next)
 * instead of quietly making it a user mask. Session-only: after a reload an
 * edited mask is still in review, just no longer marked.
 */
import type { SegmentationMask } from "@talmolab/sleap-io.js";

const edited = new WeakSet<SegmentationMask>();

/** Mark `mask` as corrected by the user. */
export function markSamMaskEdited(mask: SegmentationMask): void {
  edited.add(mask);
}

/** Whether the user corrected `mask` (this session). */
export function isSamMaskEdited(mask: SegmentationMask): boolean {
  return edited.has(mask);
}
