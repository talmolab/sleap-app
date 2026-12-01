/**
 * Labels ▸ Regions of Interest ▸ Static Node to ROI: keep a 1-node skeleton
 * that doesn't move (a water spout, a lever) as one static point ROI per
 * video, at its median position, optionally removing its instances. One undo
 * step covering every frame and the static ROI list.
 */
import { UserROI, type Instance, type LabeledFrame, type Skeleton, type Track, type Video } from "@talmolab/sleap-io.js";
import { toast } from "@/lib/notify";
import { UpdateTopic } from "../types";
import type { Command } from "./types";
import { frameHasContent } from "@/lib/frameLabeling";
import { trackInUse } from "@/lib/customInstanceDelete";
import { findStaticNodeCandidates } from "@/lib/staticNodeRois";
import { pointGeometry } from "@/lib/roiGeometry";

/** One skeleton on one video to convert. */
export interface StaticNodeTarget {
  skeleton: Skeleton;
  video: Video;
}

/**
 * Params: `targets` ({@link StaticNodeTarget}[]), `removeInstances` (also
 * delete that skeleton's instances, user and predicted, on those videos;
 * frames left empty are dropped and tracks left unused removed, as Custom
 * Instance Delete does). Each new ROI is named after the skeleton and placed
 * at the median of its sampled positions (see `findStaticNodeCandidates`).
 */
export const ConvertStaticNodesToRois: Command = {
  name: "ConvertStaticNodesToRois",
  topics: [UpdateTopic.Labels, UpdateTopic.Frame, UpdateTopic.Instance, UpdateTopic.Tracks],
  skipAutoSnapshot: true,
  execute(ctx, params) {
    const { labels, video: curVideo, frameIdx, instance } = ctx.state;
    const targets = (params?.targets ?? []) as StaticNodeTarget[];
    if (!labels || targets.length === 0) return;
    const wanted = (s: Skeleton, v: Video) => targets.some((t) => t.skeleton === s && t.video === v);
    const found = findStaticNodeCandidates(labels).filter((c) => wanted(c.skeleton, c.video) && c.samples > 0);
    if (found.length === 0) {
      toast.info("Those skeletons have no placed points to turn into ROIs.");
      return;
    }
    const remove = params?.removeInstances === true;
    const snapshot = ctx.withStaticRois(ctx.takeAllFramesSnapshot("ConvertStaticNodesToRois"));
    snapshot.label = "Static node to ROI";

    for (const c of found) {
      labels.addStaticRoi(
        new UserROI({ geometry: pointGeometry(c.median[0], c.median[1]), name: c.skeleton.name, video: c.video }),
      );
    }

    let removed = 0;
    if (remove) {
      const touchedTracks = new Set<Track>();
      const emptied = new Set<LabeledFrame>();
      let removedSelected = false;
      for (const lf of labels.labeledFrames) {
        const doomed = (inst: Instance) => found.some((c) => c.video === lf.video && c.skeleton === inst.skeleton);
        if (!lf.instances.some(doomed)) continue;
        lf.instances = lf.instances.filter((inst) => {
          if (!doomed(inst)) return true;
          removed++;
          if (inst.track) touchedTracks.add(inst.track);
          if (inst === instance) removedSelected = true;
          return false;
        });
        if (!frameHasContent(lf)) emptied.add(lf);
      }
      if (emptied.size > 0) labels.labeledFrames = labels.labeledFrames.filter((lf) => !emptied.has(lf));
      const unused = [...touchedTracks].filter((t) => !trackInUse(labels, t));
      if (unused.length > 0) labels.tracks = labels.tracks.filter((t) => !unused.includes(t));
      labels.reindex();
      if (removedSelected) ctx.state.setInstance(null);
    }

    ctx.pushUndoSnapshot(snapshot);
    ctx.state.set("selectedRoi", null);
    const cur = curVideo ? labels.find({ video: curVideo, frameIdx })[0] ?? null : null;
    ctx.state.setLabeledFrame(cur && frameHasContent(cur) ? cur : null);
    ctx.state.bumpOverlayVersion();
    ctx.state.markChanged();
    const n = found.length;
    toast.success(
      `Added ${n} static point ROI${n === 1 ? "" : "s"}` +
        (remove ? `, removed ${removed} instance${removed === 1 ? "" : "s"}` : ""),
    );
  },
};
