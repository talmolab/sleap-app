/**
 * The copy of the project a training run reads when frames are marked done
 * for its target (doneFrames.ts), or null when it reads the project as is.
 *
 *  - one skeleton's run of a several-skeleton queue: always its own copy
 *    (`labelsForSkeleton`), keeping only frames done for that skeleton once
 *    any frame is marked done for it;
 *  - a detector: frames done for every class of it that has marks
 *    (`labelsForBoxDetector`);
 *  - a pose run of a one-skeleton project: frames done for that skeleton,
 *    once any frame is marked done for it.
 *
 * Pure (no store / Tauri imports).
 */
import yaml from "js-yaml";
import type { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { detectorCategoriesOf, isBboxHeadKey } from "@/lib/bboxModels";
import { detectorClassesFromBoxes } from "@/lib/boxCategories";
import { hasMarksFor, labelsForBoxDetector, skeletonTargetName } from "@/lib/doneFrames";
import { labelsForSkeleton } from "@/lib/multiSkeletonInference";

/** What {@link createJobLabelsCopy} writes for a run, and how its log names it. */
export interface TrainingLabelsSubset {
  labels: Labels;
  /** The target, for the job's log. */
  name: string;
  /** How the log describes the copy ("only “mouse” instances"). */
  what: string;
}

/** A run's configs, as far as this needs them. */
export interface RunConfigLike {
  modelType: string;
  configs: readonly { modelType: string; content: string }[];
}

/** A detector config's fixed classes (`categories` in its YAML), or [] when sleap-nn fills them. */
function fixedDetectorClasses(content: string): string[] {
  try {
    return detectorCategoriesOf(yaml.load(content));
  } catch {
    return [];
  }
}

/**
 * The copy a run trains on, or null for the project itself. `skeleton` is the
 * skeleton of a several-skeleton queue's run (null for a single run).
 */
export function trainingLabelsSubset(
  labels: Labels | null | undefined,
  config: RunConfigLike,
  skeleton: Skeleton | null = null,
): TrainingLabelsSubset | null {
  if (!labels) return null;
  if (skeleton) {
    const name = skeleton.name ?? "skeleton";
    return { labels: labelsForSkeleton(labels, skeleton, { doneOnly: true }), name, what: `only “${name}” instances` };
  }
  const detector = config.configs.find((c) => isBboxHeadKey(c.modelType));
  if (detector || isBboxHeadKey(config.modelType)) {
    const fixed = detector ? fixedDetectorClasses(detector.content) : [];
    const classes = fixed.length > 0 ? fixed : detectorClassesFromBoxes(labels);
    const copy = labelsForBoxDetector(labels, classes);
    if (!copy) return null;
    const name = classes.join(", ");
    return { labels: copy, name, what: `only frames done for ${classes.map((c) => `“${c}”`).join(", ")}` };
  }
  // One skeleton in use: a copy only once frames are marked done for it.
  const sk = labels.skeletons.length === 1 ? labels.skeletons[0] : null;
  const name = skeletonTargetName(sk);
  if (!sk || !name || !hasMarksFor(labels, { kind: "skeleton", name })) return null;
  return { labels: labelsForSkeleton(labels, sk, { doneOnly: true }), name, what: `only frames done for “${name}”` };
}
