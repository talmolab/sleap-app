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
  /**
   * Also count points marked labeled but not visible (an occluded node with
   * an estimated position, SLP format 3.0), as sleap-nn 0.4 does for
   * `bbox_source: instances`. Off for older files: sleap-nn 0.4 clears the
   * coordinates of their hidden points before it boxes them (see
   * `poseBoxesUseLabeledPoints`).
   */
  labeledPoints?: boolean;
}

/**
 * Whether boxes around poses count labeled-but-hidden points, as sleap-nn 0.4
 * does for an SLP 3.0 file (its points carry separate `labeled` / `visible`
 * flags). In an older file a hidden point is only hidden, and sleap-nn 0.4
 * clears its coordinates, so only visible points count.
 */
export function poseBoxesUseLabeledPoints(labels: { sourceFormat?: { formatId?: number } | null } | null | undefined): boolean {
  return (labels?.sourceFormat?.formatId ?? 0) >= 3;
}

/** The tight box of an instance's visible points plus its labeled hidden ones, padded; null when it has no extent. */
function labeledPointsBox(instance: Instance, padding: number): BoundingBox | null {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const p of instance.points) {
    const [x, y] = p.xy;
    if (!(p.visible || p.labeled) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y);
  }
  if (!(x2 - x1 > 0 || y2 - y1 > 0) && !(padding > 0 && Number.isFinite(x1))) return null;
  // Same box type and link as `toBbox` gives (user box for a user instance).
  const box = instance.toBbox({ mode: "tight", padding: 0 });
  box.x1 = x1 - padding;
  box.y1 = y1 - padding;
  box.x2 = x2 + padding;
  box.y2 = y2 + padding;
  return box;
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
    if (instance.isEmpty && !opts.labeledPoints) continue;
    const box = opts.labeledPoints ? labeledPointsBox(instance, padding) : instance.toBbox({ mode: "tight", padding });
    if (!box || box.isEmpty || !(box.width > 0) || !(box.height > 0)) continue;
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
export function drawnBoxCoverage(
  labels: { labeledFrames: readonly LabeledFrame[] },
  opts: {
    /** The ignore-region category (#659): its boxes aren't animals, so they don't count. */
    ignoreCategory?: string | null;
    /** A detector with fixed classes counts only boxes of those categories (sleap-nn 0.4 skips the rest; no category = "object"). */
    classes?: readonly string[] | null;
  } = {},
): DrawnBoxCoverage {
  let hasDrawnBoxes = false;
  let posesWithoutBoxes = 0;
  let partlyBoxed = 0;
  const counts = (b: LabeledFrame["bboxes"][number]) =>
    !(opts.ignoreCategory && b.category === opts.ignoreCategory) &&
    (!opts.classes || opts.classes.length === 0 || opts.classes.includes(b.category || "object"));
  for (const lf of labels.labeledFrames) {
    const boxes = lf.bboxes.filter((b) => !b.isPredicted && !b.isEmpty && b.width > 0 && b.height > 0 && counts(b)).length;
    const poses = lf.instances.filter((i) => !(i instanceof PredictedInstance) && !i.isEmpty).length;
    if (boxes > 0) hasDrawnBoxes = true;
    if (poses > 0 && boxes === 0) posesWithoutBoxes++;
    else if (boxes > 0 && boxes < poses) partlyBoxed++;
  }
  return { hasDrawnBoxes, posesWithoutBoxes, partlyBoxed };
}
