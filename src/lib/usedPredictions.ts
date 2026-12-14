/**
 * Accepted predictions stay in their frame, as in PyQt SLEAP: accepting a
 * predicted pose adds a user pose linked to it (`fromPredicted`) and keeps the
 * prediction, hidden behind the label. The prediction's score stays (the
 * Suggestions table's Mean Score), and its link to the label is saved with it.
 *
 * A "used" prediction is one a user pose took over. Poses follow PyQt's
 * `get_unused_predictions` (see usedPredictions): on a
 * tracked frame, a prediction whose track a user pose has; otherwise one a
 * user pose was made from. Boxes have no such link in the file, so a
 * predicted box is used when its pose is, or when a drawn box overlaps it
 * (IoU ≥ 0.5, the usual match for a box).
 *
 * Used predictions are hidden on the canvas and in the panels, and are never
 * offered to accept again.
 */
import {
  PredictedBoundingBox,
  PredictedInstance,
  type BoundingBox,
  type Instance,
  type LabeledFrame,
} from "@talmolab/sleap-io.js";

/** IoU at which a drawn box takes over a predicted box. */
export const USED_BOX_IOU = 0.5;

type FrameInstances = Pick<LabeledFrame, "instances">;

/**
 * The predicted poses on `lf` that a user pose took over: PyQt SLEAP's rule
 * (`get_unused_predictions`). On a frame with tracks, one whose track a user
 * pose has; otherwise one a user pose was made from (`fromPredicted`). A
 * `fromPredicted` link counts on a tracked frame too (an untracked
 * prediction accepted there).
 *
 * sleap-io.js's `LabeledFrame.unusedPredictions` can't stand in: it takes the
 * tracks of every instance, the predictions' own included, so a tracked
 * prediction with no label counts as used.
 */
export function usedPredictions(lf: FrameInstances): Set<PredictedInstance> {
  const preds = lf.instances.filter((i): i is PredictedInstance => i instanceof PredictedInstance);
  if (preds.length === 0) return new Set();
  const users = lf.instances.filter((i) => !(i instanceof PredictedInstance));
  const linked = new Set(users.map((u) => u.fromPredicted).filter((p) => !!p));
  const tracked = lf.instances.some((i) => !!i.track);
  const userTracks = new Set(users.map((u) => u.track).filter((t) => !!t));
  return new Set(preds.filter((p) => linked.has(p) || (tracked && !!p.track && userTracks.has(p.track))));
}

/** The predicted poses on `lf` no user pose took over yet (still to review). */
export function unusedPredictions(lf: FrameInstances): PredictedInstance[] {
  const used = usedPredictions(lf);
  return lf.instances.filter((i): i is PredictedInstance => i instanceof PredictedInstance && !used.has(i));
}

/** Is `inst` a prediction on `lf` that a user pose took over? */
export function isUsedPrediction(lf: FrameInstances, inst: Instance): boolean {
  return inst instanceof PredictedInstance && usedPredictions(lf).has(inst);
}

/** IoU of two boxes' axis-aligned extents. */
function iou(a: BoundingBox, b: BoundingBox): number {
  const ix = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
  const iy = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
  const inter = ix * iy;
  const area = (r: BoundingBox) => Math.max(0, r.x2 - r.x1) * Math.max(0, r.y2 - r.y1);
  const union = area(a) + area(b) - inter;
  return union > 0 ? inter / union : 0;
}

/** The predicted boxes on `lf` that a label took over (see the module note). */
export function usedPredictedBoxes(lf: Pick<LabeledFrame, "bboxes" | "instances">): Set<BoundingBox> {
  const out = new Set<BoundingBox>();
  const predicted = lf.bboxes.filter((b) => b instanceof PredictedBoundingBox);
  if (predicted.length === 0) return out;
  const usedPoses = usedPredictions(lf);
  const drawn = lf.bboxes.filter((b) => !(b instanceof PredictedBoundingBox));
  for (const b of predicted) {
    if ((b.instance && usedPoses.has(b.instance as PredictedInstance)) || drawn.some((u) => iou(u, b) >= USED_BOX_IOU)) {
      out.add(b);
    }
  }
  return out;
}

/**
 * `lf`'s instances without the predictions a user pose took over: what PyQt
 * SLEAP's `get_instances_to_show` draws (canvas, exported clips).
 */
export function instancesToShow(lf: FrameInstances): Instance[] {
  const used = usedPredictions(lf);
  return used.size === 0 ? [...lf.instances] : lf.instances.filter((i) => !used.has(i as PredictedInstance));
}
