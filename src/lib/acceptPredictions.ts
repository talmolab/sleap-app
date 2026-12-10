/**
 * Accepting predictions: a predicted pose or box becomes a user one.
 *
 * A pose and the box linked to it are one detection, so accepting either one
 * accepts both: accepting a pose turns the predicted box linked to it into a
 * user box, and accepting a predicted box turns the predicted pose it is
 * linked to into a user pose. Boxes linked to poses that are already user
 * poses (e.g. Detect Boxes' boxes around labeled animals) are left alone.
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
import { repairBboxLinks } from "@/lib/bboxLinks";
import { copyMetadata, copySourceMark } from "@/lib/slpFormat";

/**
 * A user pose made from a prediction: its points (missing nodes filled), its
 * track, its source mark, and `fromPredicted` pointing at the prediction.
 */
export function userInstanceFromPrediction(predicted: PredictedInstance): Instance {
  const user = new Instance({
    skeleton: predicted.skeleton,
    points: clonePredictedPoints(predicted.points),
    track: predicted.track,
    fromPredicted: predicted,
  });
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
 * After `poses` (predictions on `lf`) were accepted: their predicted boxes
 * become user boxes too. Call before `repairBboxLinks`, which then moves each
 * box's link to the user pose made from its prediction. Returns how many
 * boxes were accepted.
 */
export function acceptBoxesOfPoses(lf: LabeledFrame, poses: ReadonlySet<Instance>): number {
  if (poses.size === 0) return 0;
  let n = 0;
  lf.bboxes = lf.bboxes.map((b) => {
    if (!(b instanceof PredictedBoundingBox) || !b.instance || !poses.has(b.instance)) return b;
    n++;
    return toUserBbox(b);
  });
  return n;
}

/**
 * After `boxes` on `lf` were accepted: the predicted poses they're linked to
 * become user poses (missing nodes filled, as when a pose is accepted) and the
 * boxes link to them. Returns how many poses were accepted.
 */
export function acceptPosesOfBoxes(lf: LabeledFrame, boxes: Iterable<BoundingBox>): number {
  const poses = new Set<PredictedInstance>();
  for (const b of boxes) if (b.instance instanceof PredictedInstance && lf.instances.includes(b.instance)) poses.add(b.instance);
  if (poses.size === 0) return 0;
  lf.instances = lf.instances.map((inst) => {
    if (!(inst instanceof PredictedInstance) || !poses.has(inst)) return inst;
    const user = userInstanceFromPrediction(inst);
    fillMissingPredictedNodes(user);
    return user;
  });
  repairBboxLinks(lf);
  return poses.size;
}
