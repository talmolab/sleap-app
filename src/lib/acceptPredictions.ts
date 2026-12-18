/**
 * Accepting predictions: a predicted pose or box becomes a user one.
 *
 * The prediction stays in the frame, hidden behind the label made from it, as
 * in PyQt SLEAP (see lib/usedPredictions): its score stays on record.
 *
 * A pose and the box linked to it are one detection, so accepting either one
 * accepts both: accepting a pose gives the predicted box linked to it a user
 * copy, and accepting a predicted box accepts the predicted pose it is linked
 * to. Boxes linked to poses that are already user poses (e.g. Detect Boxes'
 * boxes around labeled animals) are left alone.
 */
import {
  BoundingBox,
  Instance,
  PredictedBoundingBox,
  PredictedInstance,
  UserBoundingBox,
  type LabeledFrame,
} from "@talmolab/sleap-io.js";
import { clonePredictedPoints, fillMissingPredictedNodes } from "@/lib/instancePlacement";
import { usedPredictedBoxes, usedPredictions } from "@/lib/usedPredictions";
import { copyMetadata, copyPointMetadata, copySourceMark } from "@/lib/slpFormat";

/**
 * A user pose made from a prediction: its points, its track, its metadata and
 * per-point metadata (copies; the points keep their order, so the columns
 * follow them), its source mark, and `fromPredicted` pointing at the
 * prediction. Missing nodes are not filled here (see
 * `fillMissingPredictedNodes`). Every path that turns a prediction into a
 * user pose builds it here.
 */
export function userInstanceFromPrediction(predicted: PredictedInstance): Instance {
  const user = new Instance({
    skeleton: predicted.skeleton,
    points: clonePredictedPoints(predicted.points),
    track: predicted.track,
    fromPredicted: predicted,
  });
  copyMetadata(predicted, user);
  copyPointMetadata(predicted, user);
  copySourceMark(predicted, user);
  return user;
}

/** A user box with everything a predicted box carries except its score. */
export function toUserBbox(box: BoundingBox): UserBoundingBox {
  const user = new UserBoundingBox({
    x1: box.x1,
    y1: box.y1,
    x2: box.x2,
    y2: box.y2,
    angle: box.angle,
    track: box.track,
    trackingScore: box.trackingScore,
    instance: box.instance,
    category: box.category,
    name: box.name,
    source: box.source,
  });
  user.identity = box.identity ?? null;
  user.identityScore = box.identityScore ?? null;
  user.categoryScore = box.categoryScore ?? null;
  const srcEmb = box as BoundingBox & {
    identityEmbedding?: unknown;
    categoryEmbedding?: unknown;
  };
  const dstEmb = user as UserBoundingBox & {
    identityEmbedding?: unknown;
    categoryEmbedding?: unknown;
  };
  if (srcEmb.identityEmbedding !== undefined) {
    dstEmb.identityEmbedding = srcEmb.identityEmbedding;
  }
  if (srcEmb.categoryEmbedding !== undefined) {
    dstEmb.categoryEmbedding = srcEmb.categoryEmbedding;
  }
  copyMetadata(box, user);
  copySourceMark(box, user);
  return user;
}

/**
 * Accept the predicted poses `poses` on `lf`, keeping each prediction in the
 * frame (hidden behind its label, as in PyQt SLEAP; see lib/usedPredictions):
 * a user pose made from each (`fromPredicted`, missing nodes filled) goes in
 * right before it. Predictions a user pose already took over are skipped.
 * Their predicted boxes are accepted with them. Returns the user poses made,
 * by prediction.
 */
export function acceptPredictedPoses(
  lf: LabeledFrame,
  poses: Iterable<PredictedInstance>,
  make: (p: PredictedInstance) => Instance = (p) => {
    const user = userInstanceFromPrediction(p);
    fillMissingPredictedNodes(user);
    return user;
  },
): Map<PredictedInstance, Instance> {
  const used = usedPredictions(lf);
  // Boxes a label already took over, before these poses are (after, every box
  // of theirs would count as taken).
  const takenBoxes = usedPredictedBoxes(lf);
  const made = new Map<PredictedInstance, Instance>();
  for (const p of poses) {
    if (made.has(p) || used.has(p) || !lf.instances.includes(p)) continue;
    made.set(p, make(p));
  }
  if (made.size === 0) return made;
  lf.instances = lf.instances.flatMap((inst) => {
    const user = inst instanceof PredictedInstance ? made.get(inst) : undefined;
    return user ? [user, inst] : [inst];
  });
  acceptBoxesOfPoses(lf, made, takenBoxes);
  return made;
}

/**
 * After the predictions in `made` were accepted: each of their predicted boxes
 * gets a user copy linked to the user pose, right before it, and is kept
 * (hidden behind the copy). Returns how many boxes were accepted.
 */
export function acceptBoxesOfPoses(
  lf: LabeledFrame,
  made: ReadonlyMap<Instance, Instance>,
  taken: ReadonlySet<BoundingBox> = usedPredictedBoxes(lf),
): number {
  if (made.size === 0) return 0;
  let n = 0;
  lf.bboxes = lf.bboxes.flatMap((b) => {
    const user = b instanceof PredictedBoundingBox && b.instance ? made.get(b.instance) : undefined;
    if (!user || taken.has(b)) return [b];
    const copy = toUserBbox(b);
    copy.instance = user;
    n++;
    return [copy, b];
  });
  return n;
}

/**
 * Accept the predicted boxes `boxes` on `lf`, keeping each in the frame (hidden
 * behind its user copy): a user copy goes in right before it. A box and the
 * pose linked to it are one detection, so that predicted pose is accepted too
 * and the copy links to its user pose. Returns the user boxes made.
 */
export function acceptPredictedBoxes(lf: LabeledFrame, boxes: Iterable<BoundingBox>): UserBoundingBox[] {
  const want = new Set<BoundingBox>([...boxes].filter((b) => b instanceof PredictedBoundingBox));
  const taken = usedPredictedBoxes(lf);
  const made: UserBoundingBox[] = [];
  lf.bboxes = lf.bboxes.flatMap((b) => {
    if (!want.has(b) || taken.has(b)) return [b];
    const copy = toUserBbox(b);
    made.push(copy);
    return [copy, b];
  });
  // Their poses: accept the predictions, and point each copy at the user pose
  // (or the one that already took the prediction over).
  const poses = made.map((c) => c.instance).filter((i): i is PredictedInstance => i instanceof PredictedInstance);
  const userOf = acceptPredictedPoses(lf, poses);
  for (const c of made) {
    const p = c.instance;
    if (!(p instanceof PredictedInstance)) continue;
    c.instance = userOf.get(p) ?? lf.userInstances.find((u) => u.fromPredicted === p) ?? null;
  }
  // acceptPredictedPoses gave these poses' other predicted boxes copies; the
  // boxes accepted here, overlapped by their copies, count as taken.
  return made;
}
