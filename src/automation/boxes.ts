/**
 * Bounding boxes for AI apps: stable ids, how tools report a box, and the
 * project's box categories.
 *
 * A box id is "v0:f120:b2:3fa2c1": the third box on frame 120 of video 0 (user
 * and predicted boxes alike, in the frame's order), then a hash of where the
 * box is and its category, so the id still finds its box after others on the
 * frame are added or removed, and stops working once the box itself is moved
 * or recategorized (the AI app must look again). Positions are frame pixels.
 */
import { PredictedBoundingBox, type BoundingBox } from "@talmolab/sleap-io.js";
import type { Labels, LabeledFrame, Video } from "@/types";
import { categoryColor, categoryCounts, ignoreCategory, projectCategories } from "@/lib/boxCategories";
import { AutomationError } from "./errors";
import { instanceId } from "./instances";
import { poseHash } from "./predictions";

const ID = /^v(\d+):f(\d+):b(\d+):([0-9a-f]{6})$/;

const r3 = (v: number) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : NaN);

/** What a box id's hash covers: its extent, rotation, category and whether it is predicted. */
export function boxFingerprint(box: BoundingBox): string {
  return [r3(box.x1), r3(box.y1), r3(box.x2), r3(box.y2), r3(box.angle ?? 0), box.category ?? "", box.isPredicted ? "p" : "u"].join(",");
}

/** A box's id on its frame. */
export function boxId(videoIdx: number, lf: LabeledFrame, box: BoundingBox): string {
  return `v${videoIdx}:f${lf.frameIdx}:b${lf.bboxes.indexOf(box)}:${poseHash(boxFingerprint(box))}`;
}

export interface BoxTarget {
  /** The id as it is now (its index may have moved). */
  id: string;
  videoIdx: number;
  frameIdx: number;
  video: Video;
  lf: LabeledFrame;
  box: BoundingBox;
}

/** The box an id points at, or UNKNOWN_BOX. */
export function findBox(labels: Labels, id: string): BoxTarget {
  const m = ID.exec(id);
  if (!m) {
    throw new AutomationError("BAD_INPUT", `"${id}" is not a box id. Box ids look like "v0:f120:b2:3fa2c1"; get them from get_frame.`);
  }
  const [videoIdx, frameIdx, idx, hash] = [Number(m[1]), Number(m[2]), Number(m[3]), m[4]];
  const video = labels.videos[videoIdx];
  const lf = video ? labels.find({ video, frameIdx })[0] : undefined;
  const list = lf?.bboxes ?? [];
  const hashOf = (b: BoundingBox) => poseHash(boxFingerprint(b));
  let at = list[idx] && hashOf(list[idx]) === hash ? idx : -1;
  if (at < 0) at = list.findIndex((b) => hashOf(b) === hash);
  if (!lf || !video || at < 0) {
    throw new AutomationError(
      "UNKNOWN_BOX",
      `No box "${id}" any more: it was moved, recategorized or deleted since you looked. Call get_frame(${videoIdx}, ${frameIdx}) again.`,
    );
  }
  return { id: boxId(videoIdx, lf, list[at]), videoIdx, frameIdx, video, lf, box: list[at] };
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/** A box as tools report it: id, kind, [x1, y1, x2, y2] in frame pixels, rotation, category, linked instance. */
export function describeBox(labels: Labels, videoIdx: number, lf: LabeledFrame, box: BoundingBox) {
  const ignore = ignoreCategory(labels);
  const linked = box.instance && lf.instances.includes(box.instance) ? instanceId(videoIdx, lf, box.instance) : null;
  const angle = box.angle ?? 0;
  return {
    id: boxId(videoIdx, lf, box),
    kind: box.isPredicted ? "predicted" : "user",
    box: [round1(box.x1), round1(box.y1), round1(box.x2), round1(box.y2)],
    // The box is drawn turned about its centre by this much (0 = axis-aligned).
    rotation_degrees: Math.abs(angle) > 1e-6 ? round1((angle * 180) / Math.PI) : 0,
    category: box.category || null,
    ignore_region: !!ignore && box.category === ignore ? true : undefined,
    instance: linked,
    track: box.track?.name ?? null,
    score: box instanceof PredictedBoundingBox && Number.isFinite(box.score) ? Math.round(box.score * 1000) / 1000 : undefined,
  };
}

/** The project's box categories, as get_session reports them. */
export function boxCatalog(labels: Labels) {
  const ignore = ignoreCategory(labels);
  const counts = categoryCounts(labels);
  return projectCategories(labels).map((name) => ({
    name,
    color: categoryColor(labels, name),
    ignore_regions: name === ignore ? true : undefined,
    user_boxes: counts.get(name)?.user ?? 0,
    predicted_boxes: counts.get(name)?.predicted ?? 0,
  }));
}
