/**
 * Tracking a target's post-training predictions with its Re-ID model (a
 * training queue row with a Re-ID run, lib/skeletonTrainingQueue.ts).
 *
 * sleap-nn's embedding route embeds the detections already in a .slp and
 * tracks them by appearance (`sleap-nn predict -i <predictions.slp> -m
 * <embedding model> --tracking`, sleap-nn >= 0.3.4): no pose model runs
 * again, and with no `--appearance_weight` it tracks by appearance alone
 * (`--features embeddings --scoring_method cosine_sim`, its defaults there).
 * Frame scoping, crop and channel options are refused on that route, so the
 * argv carries only what it honors.
 *
 * Pure (no store / Tauri imports).
 */
import type { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { sameSkeletonStructure } from "@/lib/skeletonStructure";

/** Post-training targets whose frames run on in time, so tracking means something. */
const CONTIGUOUS_TARGETS = new Set(["video", "all_videos"]);

/**
 * Why a post-training target's predictions aren't tracked with the Re-ID
 * model, or null when they are: only frames that run on in time (Entire
 * current video, All videos, a Selected clip) can be tracked.
 */
export function reidTrackingSkipReason(frameRange: unknown): string | null {
  if (typeof frameRange === "object" && frameRange !== null && "start" in frameRange) return null;
  if (typeof frameRange === "string" && CONTIGUOUS_TARGETS.has(frameRange)) return null;
  return "Re-ID tracking needs frames in a row: pick Entire current video, All videos or Selected clip as the Post-Training Inference Target. The predictions were merged untracked.";
}

/**
 * How many tracks the tracker may keep: the most distinct tracks `skeleton`'s
 * user instances use in any one video (the animals the Re-ID model learned),
 * or null when none are tracked (no cap).
 */
export function reidMaxTracks(labels: Pick<Labels, "labeledFrames">, skeleton: Skeleton): number | null {
  const perVideo = new Map<unknown, Set<unknown>>();
  for (const lf of labels.labeledFrames) {
    for (const inst of lf.userInstances) {
      if (!inst.track || !sameSkeletonStructure(inst.skeleton, skeleton)) continue;
      let tracks = perVideo.get(lf.video);
      if (!tracks) perVideo.set(lf.video, (tracks = new Set()));
      tracks.add(inst.track.name);
    }
  }
  let max = 0;
  for (const t of perVideo.values()) max = Math.max(max, t.size);
  return max > 0 ? max : null;
}

/** Where the tracked copy of a predictions file goes: `<name>.reid_tracked.slp` beside it. */
export function reidTrackedOutputPath(predictionsPath: string): string {
  return predictionsPath.replace(/(\.slp)?$/i, ".reid_tracked.slp");
}

export interface ReidTrackArgsOptions {
  /** The predictions .slp to track (a post-training inference output). */
  predictionsPath: string;
  /** The trained Re-ID (embedding) model folder. */
  embeddingModelDir: string;
  outputPath: string;
  /** "auto" leaves the choice to sleap-nn. */
  device?: string;
  /** Cap on tracks (`reidMaxTracks`); null: none. */
  maxTracks?: number | null;
}

/** The `sleap-nn` argv (without the program) that embeds and tracks a predictions file. */
export function buildReidTrackArgs(opts: ReidTrackArgsOptions): string[] {
  const args = [
    "predict",
    "--gui",
    "--data_path",
    opts.predictionsPath,
    "--model_paths",
    opts.embeddingModelDir,
    "--output_path",
    opts.outputPath,
    "--tracking",
  ];
  if (opts.maxTracks != null && opts.maxTracks > 0) args.push("--max_tracks", String(opts.maxTracks));
  if (opts.device && opts.device !== "auto") args.push("--device", opts.device);
  return args;
}
