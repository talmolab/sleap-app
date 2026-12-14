/**
 * Keep bounding boxes' `instance` and `track` references valid when commands
 * remove, replace or retrack instances. (Deleting tracks clears box tracks
 * through `unassignTracks` in trackCommands.ts.)
 *
 * A box links to a pose instance (`box.instance`) and may carry a track. The
 * link is saved as an index into the frame's instances, so a link to an
 * instance that is no longer on the frame is written as -1: the pose and its
 * box are no longer paired. sleap-nn's `topdown_bbox` pipeline then crops that
 * instance from its keypoints instead of from its box.
 */
import { PredictedInstance, type Instance, type Labels, type LabeledFrame } from "@talmolab/sleap-io.js";

/**
 * Fix links on `lf` after instances were removed or replaced. A box linked to
 * an instance that is gone moves to the user instance made from it
 * (`fromPredicted`), for example after a prediction is converted, and
 * otherwise loses its link. Returns how many boxes changed.
 */
export function repairBboxLinks(lf: LabeledFrame): number {
  if (lf.bboxes.length === 0) return 0;
  const present = new Set(lf.instances);
  let changed = 0;
  for (const box of lf.bboxes) {
    const linked = box.instance;
    if (!linked || present.has(linked)) continue;
    box.instance =
      lf.instances.find(
        (inst) => !(inst instanceof PredictedInstance) && inst.fromPredicted === linked,
      ) ?? null;
    changed++;
  }
  return changed;
}

/** Whether two instances hold the same points (NaN equals NaN) and score. */
function sameInstanceData(a: Instance, b: Instance): boolean {
  if (a.constructor !== b.constructor || a.points.length !== b.points.length) return false;
  if (a instanceof PredictedInstance && a.score !== (b as PredictedInstance).score) return false;
  const same = (u: number, v: number) => u === v || (Number.isNaN(u) && Number.isNaN(v));
  return a.points.every((p, i) => same(p.xy[0], b.points[i].xy[0]) && same(p.xy[1], b.points[i].xy[1]));
}

/**
 * After `Labels.merge`: point boxes and centroids that came in with a merged
 * pose at that pose's copy in the frame. The merge copies every merged-in
 * instance but leaves the annotations linked to the originals, which are not
 * in the project (fixed in sleap-io.js by remapping `instance` in merge; this
 * covers released versions without it). A link whose original has no copy
 * with the same points and score is left for {@link repairBboxLinks}.
 * Returns how many links moved.
 */
export function relinkMergedAnnotations(labels: Labels): number {
  let moved = 0;
  for (const lf of labels.labeledFrames) {
    if (lf.bboxes.length === 0 && lf.centroids.length === 0) continue;
    const present = new Set<Instance>(lf.instances);
    const taken = new Set<Instance>();
    for (const ann of [...lf.bboxes, ...lf.centroids]) {
      const linked = ann.instance;
      if (!linked || present.has(linked)) continue;
      const copy = lf.instances.find((inst) => !taken.has(inst) && sameInstanceData(inst, linked));
      if (!copy) continue;
      ann.instance = copy;
      taken.add(copy);
      moved++;
    }
  }
  return moved;
}

/** {@link repairBboxLinks} on every frame of the project. */
export function repairAllBboxLinks(labels: Labels): number {
  let changed = 0;
  for (const lf of labels.labeledFrames) changed += repairBboxLinks(lf);
  return changed;
}

/** Boxes on `lf` that are linked to an instance take that instance's track. */
export function syncLinkedBboxTracks(lf: LabeledFrame): void {
  for (const box of lf.bboxes) {
    if (box.instance) box.track = box.instance.track ?? null;
  }
}
