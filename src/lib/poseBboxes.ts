/**
 * Boxes around poses: the tight box around each instance's visible points,
 * padded. Shared by View ▸ Show Boxes Around Poses (drawn, never saved) and the
 * Boxes from Poses command (saved as user boxes).
 *
 * The rules match sleap-nn's `_derived_frame_bboxes` (`sleap_nn/data/bboxes.py`,
 * v0.3.5), which builds a box detector's training boxes from user poses when
 * `data_config.bbox_source` resolves to `instances`:
 *  - `Instance.to_bbox(mode="tight", padding=bbox_padding)` over the visible,
 *    non-NaN points;
 *  - an instance with no visible points is skipped;
 *  - a box with zero width or height (one visible point and no padding) is
 *    skipped.
 * sleap-nn requires `bbox_padding >= 0`, so padding is clamped to 0.
 */
import {
  PredictedInstance,
  type BoundingBox,
  type Instance,
  type LabeledFrame,
} from "@talmolab/sleap-io.js";

export interface PoseBbox {
  instance: Instance;
  /** A `UserBoundingBox` for a user instance, a `PredictedBoundingBox` for a prediction; linked to `instance`. */
  box: BoundingBox;
}

export interface DerivePoseBboxOptions {
  /** Pixels added on every side. Clamped to ≥ 0, as sleap-nn requires. */
  padding: number;
  /** Also box predicted instances. sleap-nn's training boxes come from user instances only. */
  includePredicted?: boolean;
}

/** Padding as sleap-nn accepts it: a finite number ≥ 0. */
export function normalizeBboxPadding(padding: unknown): number {
  const n = Number(padding);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Same extent, to within float32 rounding (a saved and reloaded box). */
function sameExtent(a: BoundingBox, b: BoundingBox): boolean {
  const eq = (x: number, y: number) => Math.abs(x - y) <= 1e-3 * Math.max(1, Math.abs(x), Math.abs(y));
  return eq(a.x1, b.x1) && eq(a.y1, b.y1) && eq(a.x2, b.x2) && eq(a.y2, b.y2) && a.angle === b.angle;
}

/**
 * The box around each instance on `lf` that has no stored box of its own.
 * Skipped: an instance with a linked user box (that box says where it is,
 * and is what sleap-nn trains on), and a prediction whose linked predicted
 * box is this same box (Boxes from Poses already saved it). A box detector's
 * predicted box does not skip its pose: it is the detector's guess, not the
 * box around the pose's points, and on a project predicted by a box
 * detector every prediction has one.
 */
export function derivePoseBboxes(lf: LabeledFrame, opts: DerivePoseBboxOptions): PoseBbox[] {
  const padding = normalizeBboxPadding(opts.padding);
  const userBoxed = new Set<unknown>();
  const predictedBoxes = new Map<unknown, BoundingBox[]>();
  for (const b of lf.bboxes) {
    if (!b.instance) continue;
    if (!b.isPredicted) userBoxed.add(b.instance);
    else predictedBoxes.set(b.instance, [...(predictedBoxes.get(b.instance) ?? []), b]);
  }
  const out: PoseBbox[] = [];
  for (const instance of lf.instances) {
    const predicted = instance instanceof PredictedInstance;
    if (predicted && !opts.includePredicted) continue;
    if (userBoxed.has(instance)) continue;
    if (instance.isEmpty) continue;
    const box = instance.toBbox({ mode: "tight", padding });
    if (box.isEmpty || !(box.width > 0) || !(box.height > 0)) continue;
    if (predicted && predictedBoxes.get(instance)?.some((b) => sameExtent(b, box))) continue;
    out.push({ instance, box });
  }
  return out;
}

/** How well a project's drawn boxes cover its labeled poses, for a box detector's training data. */
export interface DrawnBoxCoverage {
  /** The project has at least one usable drawn (user) box, so sleap-nn's `auto` source trains on drawn boxes only. */
  hasDrawnBoxes: boolean;
  /** Frames with user poses but no drawn box: left out of detector training. */
  posesWithoutBoxes: number;
  /** Frames with drawn boxes but fewer boxes than user poses: the animals without one count as background. */
  partlyBoxed: number;
}

/**
 * Coverage of drawn boxes over user poses. Counts the way sleap-nn does
 * (`frame_user_bboxes`): only user boxes with width and height > 0, and only
 * user instances with a visible point.
 */
export function drawnBoxCoverage(labels: { labeledFrames: readonly LabeledFrame[] }): DrawnBoxCoverage {
  let hasDrawnBoxes = false;
  let posesWithoutBoxes = 0;
  let partlyBoxed = 0;
  for (const lf of labels.labeledFrames) {
    const boxes = lf.bboxes.filter((b) => !b.isPredicted && !b.isEmpty && b.width > 0 && b.height > 0).length;
    const poses = lf.instances.filter((i) => !(i instanceof PredictedInstance) && !i.isEmpty).length;
    if (boxes > 0) hasDrawnBoxes = true;
    if (poses > 0 && boxes === 0) posesWithoutBoxes++;
    else if (boxes > 0 && boxes < poses) partlyBoxed++;
  }
  return { hasDrawnBoxes, posesWithoutBoxes, partlyBoxed };
}
