/**
 * The copy of the project one target's run trains on (skeletonTrainingQueue.ts):
 *  - a skeleton row: only that skeleton's instances (`labelsForSkeleton`);
 *  - the box row: only the drawn boxes of its classes, on the frames holding
 *    one of them (and frame-wide negatives), with no poses.
 *
 * TODO(batch 4, per-target "done" frames — sleap-app branch feat/done-frames):
 * once that lands, this is the one place its training rule plugs in:
 *  - skeleton row: `labelsForSkeleton(labels, skeleton, { doneOnly: true })`
 *    (once any frame is marked done for the skeleton, keep only done frames;
 *    a done frame with none of it becomes a negative frame in the copy);
 *  - box row: keep a frame when it is negative or done for every class that
 *    has marks (doneFrames.ts `labelsForBoxDetector`), a kept frame with no
 *    box of the row's classes becomes a negative frame;
 *  - `boxTargetCounts` / `buildSkeletonTrainingQueue` count done frames only
 *    once marked (`targetDoneSummary`), and the queue row shows them.
 * Batch 4's `trainingLabelsSubset` (doneTrainingCopy.ts) then routes a queue
 * row here instead of calling `labelsForSkeleton` itself.
 *
 * Pure (no store / Tauri imports).
 */
import { LabeledFrame, Labels, type BoundingBox, type Skeleton } from "@talmolab/sleap-io.js";
import { DEFAULT_DETECTOR_CLASS, detectorClassesFromBoxes, ignoreCategory, isCrowdBox } from "@/lib/boxCategories";
import { labelsForSkeleton } from "@/lib/multiSkeletonInference";
import { copyMetadata, copySourceMark } from "@/lib/slpFormat";

/** The box row's classes: the drawn boxes' categories, first seen, minus the ignore one ("object" for none). */
export function boxTargetClasses(labels: Labels | null): string[] {
  return detectorClassesFromBoxes(labels);
}

/** The detector class a drawn box trains as (its category, or "object"), or null when it trains as none. */
function boxClass(box: BoundingBox, ignore: string | null): string | null {
  if (box.isPredicted || !(box.width > 0 && box.height > 0) || isCrowdBox(box)) return null;
  if (ignore && box.category === ignore) return null;
  return box.category || DEFAULT_DETECTOR_CLASS;
}

/** Drawn boxes of `classes`, and the frames holding them. */
export function boxTargetCounts(labels: Labels, classes: readonly string[]): { boxes: number; frames: number } {
  const ignore = ignoreCategory(labels);
  let boxes = 0;
  let frames = 0;
  for (const lf of labels.labeledFrames) {
    const here = lf.bboxes.filter((b) => {
      const c = boxClass(b, ignore);
      return c !== null && classes.includes(c);
    }).length;
    boxes += here;
    if (here > 0) frames++;
  }
  return { boxes, frames };
}

/**
 * The box row's copy: frames holding a drawn box of `classes` (null = every
 * class), with only those boxes, plus frame-wide negative frames; no poses or
 * predictions. The ignore category's boxes stay (DETR reads them as ignore
 * regions). Videos, skeletons, tracks, suggestions and the category list are
 * shared, so video indexes mean the same as in the project.
 */
export function labelsForBoxTarget(labels: Labels, classes: readonly string[] | null): Labels {
  const ignore = ignoreCategory(labels);
  const wanted = classes ?? boxTargetClasses(labels);
  const frames: LabeledFrame[] = [];
  for (const lf of labels.labeledFrames) {
    const boxes = lf.bboxes.filter((b) => {
      const c = boxClass(b, ignore);
      return c !== null && wanted.includes(c);
    });
    if (boxes.length === 0 && !lf.isNegative) continue;
    const regions = ignore ? lf.bboxes.filter((b) => !b.isPredicted && b.category === ignore) : [];
    const frame = new LabeledFrame({
      video: lf.video,
      frameIdx: lf.frameIdx,
      instances: [],
      isNegative: lf.isNegative,
      bboxes: [...boxes, ...regions].map((b) => {
        // A box linked to a pose would point at an instance the copy lacks.
        const copy = Object.assign(Object.create(Object.getPrototypeOf(b)), b) as BoundingBox;
        copy.instance = null;
        copy._instanceIdx = null;
        return copy;
      }),
    });
    copyMetadata(lf, frame);
    copySourceMark(lf, frame);
    frames.push(frame);
  }
  return new Labels({
    videos: labels.videos,
    skeletons: labels.skeletons,
    tracks: labels.tracks,
    suggestions: labels.suggestions,
    labeledFrames: frames,
    categories: labels.categories,
  });
}

/** What a target's run trains on, as far as its copy goes. */
export interface TrainingTarget {
  kind: "skeleton" | "boxes";
  skeleton: Skeleton | null;
  /** Box row: its classes (null = every drawn class). */
  categories: string[] | null;
}

/** The copy of the project `target`'s run trains on (see the file comment's batch 4 TODO). */
export function trainingCopyForTarget(labels: Labels, target: TrainingTarget): Labels {
  if (target.kind === "boxes") return labelsForBoxTarget(labels, target.categories);
  if (!target.skeleton) throw new Error("A skeleton row needs its skeleton.");
  return labelsForSkeleton(labels, target.skeleton);
}
