/**
 * "Poses on Boxes" (#659): run a box-crop pose model on boxes given to it,
 * with no detector (sleap-nn 0.4 `predict --boxes`).
 *
 * sleap-nn takes `--boxes gt` (a box around each labeled pose) or a `.slp`
 * whose PREDICTED boxes seed the crops (user boxes count as ground truth and
 * are skipped). So the app writes the project to a temporary `.slp` read as
 * both data and boxes: as it is for predicted boxes, or with a score-1
 * predicted copy of each drawn box. After the run, poses seeded by drawn boxes
 * are linked to those drawn boxes, and the seed copies are dropped.
 *
 * Pure (no store / Tauri imports).
 */
import {
  LabeledFrame,
  Labels,
  PredictedBoundingBox,
  type BoundingBox,
  type Video,
} from "@talmolab/sleap-io.js";
import type { InferenceConfig } from "@/stores/inferenceStore";
import { isSleapNnBelow, MIN_SLEAP_NN_A3_VERSION } from "@/lib/sleapNnVersion";

export type GivenBoxes = NonNullable<InferenceConfig["givenBoxes"]>;

/** Boxes of `mode` on a frame, as the predicted boxes sleap-nn reads (no instance links). */
function seedBoxesOf(lf: LabeledFrame, mode: Exclude<GivenBoxes, "gt">): PredictedBoundingBox[] {
  const out: PredictedBoundingBox[] = [];
  for (const b of lf.bboxes) {
    if (b.isPredicted !== (mode === "predicted")) continue;
    if (!(b.width > 0 && b.height > 0)) continue;
    out.push(
      new PredictedBoundingBox({
        x1: b.x1,
        y1: b.y1,
        x2: b.x2,
        y2: b.y2,
        angle: b.angle,
        category: b.category,
        score: b.isPredicted ? (b as PredictedBoundingBox).score : 1,
      }),
    );
  }
  return out;
}

/**
 * The labels a "Poses on Boxes" run reads, as both `--data_path` and
 * `--boxes`: the project, with (for "drawn") a predicted copy of each drawn
 * box added, so the drawn boxes seed the crops. One file for both keeps
 * sleap-nn's video matching trivial: the seed boxes' videos ARE the data's
 * (a separate boxes-only file can't name an embedded `.pkg.slp` video in a
 * way sleap-nn matches). "predicted" is the project as it is.
 *
 * The frames are new objects sharing the project's instances and other
 * annotations (sleap-io's frames hold no back-references), so the project
 * itself is never changed.
 */
export function projectWithSeedBoxes(labels: Labels, mode: Exclude<GivenBoxes, "gt">): Labels {
  if (mode === "predicted") return labels;
  const frames = labels.labeledFrames.map((lf) => {
    const seeds = seedBoxesOf(lf, "drawn");
    return new LabeledFrame({
      video: lf.video,
      frameIdx: lf.frameIdx,
      instances: lf.instances,
      isNegative: lf.isNegative,
      centroids: lf.centroids,
      masks: lf.masks,
      labelImages: lf.labelImages,
      rois: lf.rois,
      metadata: lf.metadata,
      // Only the drawn boxes seed: the project's own predicted boxes stay out.
      bboxes: [...lf.bboxes.filter((b) => !b.isPredicted), ...seeds],
    });
  });
  return new Labels({
    labeledFrames: frames,
    videos: labels.videos,
    skeletons: labels.skeletons,
    tracks: labels.tracks,
    suggestions: labels.suggestions,
    sessions: labels.sessions,
    provenance: labels.provenance,
    rois: labels.rois,
    identities: labels.identities,
    categories: labels.categories,
  });
}

/**
 * What a seeded copy embeds: the frames of videos whose images live in the
 * project (`.pkg.slp`), which a copy can't reference; videos with a file of
 * their own stay references. `false` when nothing needs embedding.
 */
export function seedEmbedPairs(labels: Labels): false | Array<[Video, number]> {
  const pairs: Array<[Video, number]> = [];
  for (const lf of labels.labeledFrames) {
    if (lf.video.hasEmbeddedImages) pairs.push([lf.video, lf.frameIdx]);
  }
  return pairs.length > 0 ? pairs : false;
}

/** How many seed boxes `mode` has in the project (for the panel). */
export function seedBoxCount(labels: Labels | null, mode: GivenBoxes): number {
  if (!labels) return 0;
  if (mode === "gt") return labels.labeledFrames.reduce((n, lf) => n + lf.userInstances.length, 0);
  return labels.labeledFrames.reduce((n, lf) => n + seedBoxesOf(lf, mode).length, 0);
}

const near = (a: BoundingBox, b: BoundingBox) =>
  Math.abs(a.x1 - b.x1) < 0.01 && Math.abs(a.y1 - b.y1) < 0.01 && Math.abs(a.x2 - b.x2) < 0.01 && Math.abs(a.y2 - b.y2) < 0.01;

/**
 * After a drawn-boxes run is merged: each predicted box that is a copy of a
 * drawn box (same corners) hands its pose to the drawn box (when the drawn
 * box has no pose of its own) and is removed. Returns how many poses were
 * linked.
 */
export function linkPosesToDrawnBoxes(labels: Labels): number {
  let linked = 0;
  for (const lf of labels.labeledFrames) {
    const drawn = lf.bboxes.filter((b) => !b.isPredicted);
    if (drawn.length === 0) continue;
    const keep: BoundingBox[] = [];
    for (const b of lf.bboxes) {
      const twin = b.isPredicted ? drawn.find((d) => near(d, b)) : undefined;
      if (!twin) {
        keep.push(b);
        continue;
      }
      if (b.instance && !twin.instance) {
        twin.instance = b.instance;
        linked++;
      }
    }
    lf.bboxes = keep;
  }
  return linked;
}

/**
 * Why a "Poses on Boxes" run (or a box pipeline option) can't start, or null.
 * `sleapNnVersion` is the local install's (null when unknown).
 */
export function boxInferenceProblem(
  config: Pick<InferenceConfig, "pipeline" | "trimInstances" | "givenBoxes">,
  opts: { remote: boolean; sleapNnVersion: string | null; seedCount?: number | null },
): string | null {
  if (config.pipeline === "pose-from-boxes") {
    if (opts.remote) return "Poses on Boxes runs on this computer for now: turn off the Connect worker for this run.";
    if (opts.seedCount === 0) {
      return config.givenBoxes === "gt"
        ? "There are no labeled poses to take boxes from."
        : config.givenBoxes === "drawn"
          ? "There are no drawn boxes to run the pose model on."
          : "There are no predicted boxes: run a box detector first, or pick Drawn boxes.";
    }
  }
  if (config.trimInstances === false && !opts.remote && isSleapNnBelow(opts.sleapNnVersion, MIN_SLEAP_NN_A3_VERSION)) {
    return `Turning off "Trim unused instance slots" needs sleap-nn ${MIN_SLEAP_NN_A3_VERSION} or newer (installed: ${opts.sleapNnVersion}).`;
  }
  return null;
}
