/**
 * Take the evaluation window from numbers to the video: open a matched
 * instance's frame with the model's prediction drawn over the labels, and count
 * frames where the model predicted fewer or more animals than were labeled.
 *
 * Both use the files sleap-nn writes next to a run's metrics:
 * `labels_gt.{split}.{idx}.slp` (the ground truth it evaluated against) and
 * `labels_pr.{split}.{idx}.slp` (the model's predictions on those frames).
 */
import { PredictedInstance, type Labels, type Video } from "@talmolab/sleap-io.js";
import { joinPath } from "./loadModelMetrics";
import { normalizePath, pathBaseName, targetFromVideo, videoPath } from "@/lib/modelOverlay/core";
import { loadAndAnalyze, type LoadDeps } from "@/lib/modelOverlay/load";
import { poseCountOn, type PoseFrames } from "@/lib/modelOverlay/poseStore";

/** The ground-truth and prediction files for one evaluated split of a run. */
export function runSplitFiles(runDir: string, split: string, idx = 0): { gt: string; pr: string } {
  return {
    gt: joinPath(runDir, `labels_gt.${split}.${idx}.slp`),
    pr: joinPath(runDir, `labels_pr.${split}.${idx}.slp`),
  };
}

const parts = (p: string) => normalizePath(p).split("/").filter(Boolean);

/**
 * The project video a path from the metrics (or a run's .slp) refers to: the one
 * at that exact path, else the one sharing the most trailing path components
 * (so `/mnt/lab/day2/cam.mp4` finds `/data/day2/cam.mp4` next to
 * `/data/day1/cam.mp4`). Null when no video shares even the file name, or when
 * two share it equally.
 */
export function projectVideoFor(path: string, videos: readonly Video[]): Video | null {
  const want = normalizePath(path);
  const exact = videos.find((v) => normalizePath(videoPath(v)) === want);
  if (exact) return exact;
  const wanted = parts(path);
  let best: Video | null = null;
  let bestScore = 0;
  let tie = false;
  for (const v of videos) {
    const have = parts(videoPath(v));
    let score = 0;
    while (score < wanted.length && score < have.length && wanted[wanted.length - 1 - score] === have[have.length - 1 - score]) {
      score++;
    }
    if (score > bestScore) {
      best = v;
      bestScore = score;
      tie = false;
    } else if (score === bestScore && score > 0) {
      tie = true;
    }
  }
  return bestScore > 0 && !tie ? best : null;
}

/** Frames where a model predicted a different number of animals than were labeled. */
export interface CoverageFrame {
  videoPath: string;
  frameIdx: number;
  labeled: number;
  predicted: number;
}

export interface FrameCoverage {
  /** Labeled frames compared. */
  frames: number;
  /** Labeled animals with no prediction, summed over frames. */
  missing: number;
  /** Predictions beyond the labeled count, summed over frames. */
  extra: number;
  /** Frames whose counts differ, most different first. */
  mismatches: CoverageFrame[];
}

/**
 * Compare animal counts on every frame of the ground truth that has labeled
 * instances. Missing and extra are what distance, PCK and OKS can't show: they
 * only score instances that were matched.
 */
export function frameCoverage(gt: Labels, pr: Labels): FrameCoverage {
  const prVideoFor = new Map<Video, Video | null>();
  for (const v of gt.videos) prVideoFor.set(v, projectVideoFor(videoPath(v), pr.videos));
  const predicted = new Map<Video, Map<number, number>>();
  for (const lf of pr.labeledFrames) {
    const n = lf.instances.filter((i) => i instanceof PredictedInstance).length;
    if (!predicted.has(lf.video)) predicted.set(lf.video, new Map());
    const byFrame = predicted.get(lf.video)!;
    byFrame.set(lf.frameIdx, (byFrame.get(lf.frameIdx) ?? 0) + n);
  }
  let frames = 0;
  let missing = 0;
  let extra = 0;
  const mismatches: CoverageFrame[] = [];
  for (const lf of gt.labeledFrames) {
    const labeled = lf.instances.filter((i) => !(i instanceof PredictedInstance)).length;
    if (labeled === 0) continue;
    frames++;
    const prVideo = prVideoFor.get(lf.video) ?? null;
    const n = prVideo ? (predicted.get(prVideo)?.get(lf.frameIdx) ?? 0) : 0;
    if (n < labeled) missing += labeled - n;
    if (n > labeled) extra += n - labeled;
    if (n !== labeled) mismatches.push({ videoPath: videoPath(lf.video), frameIdx: lf.frameIdx, labeled, predicted: n });
  }
  mismatches.sort(
    (a, b) => Math.abs(b.predicted - b.labeled) - Math.abs(a.predicted - a.labeled) || a.frameIdx - b.frameIdx,
  );
  return { frames, missing, extra, mismatches };
}

/** File access for reading a run's .slp files (injectable for tests). */
export interface RunFileDeps extends LoadDeps {
  exists: (path: string) => Promise<boolean>;
}

export async function defaultRunFileDeps(): Promise<RunFileDeps> {
  const [{ loadLabelsFromSlpPath, loadLabelsFromSlpFile }, { getPlatform }] = await Promise.all([
    import("@/lib/loadProject"),
    import("@/platform/index"),
  ]);
  const platform = await getPlatform();
  return {
    loadPath: (p) => loadLabelsFromSlpPath(p, platform.readFile),
    loadFile: (f) => loadLabelsFromSlpFile(f),
    exists: async (p) => {
      const { exists } = await import("@tauri-apps/plugin-fs");
      return exists(p);
    },
  };
}

/** Load a run's ground truth and predictions for a split; null (with why) when they're missing. */
export async function loadRunCoverage(
  runDir: string,
  split: string,
  deps: RunFileDeps,
): Promise<{ ok: true; coverage: FrameCoverage } | { ok: false; reason: string }> {
  const { gt, pr } = runSplitFiles(runDir, split);
  try {
    if (!(await deps.exists(gt))) return { ok: false, reason: `No ${pathBaseName(gt)} in the run folder` };
    if (!(await deps.exists(pr))) return { ok: false, reason: `No ${pathBaseName(pr)} in the run folder` };
    const [gtLabels, prLabels] = await Promise.all([deps.loadPath(gt), deps.loadPath(pr)]);
    return { ok: true, coverage: frameCoverage(gtLabels, prLabels) };
  } catch (e) {
    return { ok: false, reason: `Couldn't read the run's files: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** What the app needs to show an instance: the project and ways to move to it and draw over it. */
export interface ShowOnVideoTarget {
  labels: Labels | null;
  /** The project skeleton's node names (the overlay draws in this order). */
  nodeNames: string[];
  goTo: (video: Video, frameIdx: number) => void;
  /** This file's poses for this video when the overlay already has them, else null. */
  overlayFrames: (source: string, video: Video) => PoseFrames | null;
  addOverlay: (labels: Labels, model: { name: string; source: string; video: Video; frames: PoseFrames }) => void;
}

/** One evaluated run whose predictions can be drawn on the video. */
export interface RunOnVideo {
  runDir: string;
  split: string;
  modelName: string;
  /**
   * A centroid model: its predictions are single points on a one-node
   * skeleton, which the predictions overlay (poses in the project
   * skeleton's nodes) can't draw.
   */
  centroid?: boolean;
}

/** "A's", "A's and B's", "A's, B's and C's". */
function possessives(names: readonly string[]): string {
  const p = names.map((n) => `${n}'s`);
  return p.length <= 1 ? (p[0] ?? "") : `${p.slice(0, -1).join(", ")} and ${p[p.length - 1]}`;
}

/**
 * Add one run's predictions for `video` to the overlay (once per run and
 * video). Returns its poses for the video, or why they can't be drawn.
 */
async function drawRun(
  run: RunOnVideo,
  video: Video,
  labels: Labels,
  target: ShowOnVideoTarget,
  deps: RunFileDeps,
): Promise<{ frames: PoseFrames } | { why: string }> {
  if (run.centroid) return { why: `${run.modelName} predicts centroids, which can't be drawn over the poses.` };
  const { pr } = runSplitFiles(run.runDir, run.split);
  const existing = target.overlayFrames(pr, video);
  if (existing) return { frames: existing };
  try {
    if (!(await deps.exists(pr))) {
      return { why: `${pathBaseName(pr)} isn't in ${run.modelName}'s run folder, so its predictions can't be shown.` };
    }
  } catch {
    // Can't check (no filesystem): try to read it anyway.
  }
  const a = await loadAndAnalyze(pr, targetFromVideo(video), target.nodeNames, deps);
  if (!a.ok) return { why: `${run.modelName}'s predictions can't be shown: ${a.reason}.` };
  target.addOverlay(labels, { name: run.modelName, source: pr, video, frames: a.frames });
  return { frames: a.frames };
}

/**
 * Open `frameIdx` of the project video matching `metricsVideoPath`, and draw
 * every compared run's predictions for that video over it, so the models can
 * be told apart on the frame (`runs[0]` is the one the instance came from).
 * Returns what to tell the user: the frame always opens when the video is
 * found; the predictions are best effort.
 */
export async function showOnVideo(
  opts: { runs: readonly RunOnVideo[]; metricsVideoPath: string; frameIdx: number },
  target: ShowOnVideoTarget,
  deps: RunFileDeps,
): Promise<{ ok: boolean; message: string }> {
  const { labels } = target;
  const name = pathBaseName(opts.metricsVideoPath);
  if (!labels) return { ok: false, message: "Open the project these models were trained on first." };
  const video = projectVideoFor(opts.metricsVideoPath, labels.videos);
  if (!video) return { ok: false, message: `This project has no video matching ${name}.` };
  target.goTo(video, opts.frameIdx);

  const drawn: string[] = [];
  const notHere: string[] = [];
  const notes: string[] = [];
  for (const run of opts.runs) {
    const r = await drawRun(run, video, labels, target, deps);
    if ("why" in r) notes.push(r.why);
    // A run's labels_pr only covers the frames it was evaluated on: models
    // evaluated on different frames often have nothing on each other's.
    else if (poseCountOn(r.frames, opts.frameIdx) > 0) drawn.push(run.modelName);
    else notHere.push(run.modelName);
  }
  if (notHere.length > 0) {
    const one = notHere.length === 1;
    notes.unshift(
      `${notHere.join(" and ")} ${one ? "has" : "have"} no prediction on this frame: ${one ? "its" : "their"} labels_pr only covers the frames ${one ? "it was" : "they were"} evaluated on.`,
    );
  }
  const head = `Frame ${opts.frameIdx} of ${name}${drawn.length > 0 ? `, with ${possessives(drawn)} predictions` : ""}.`;
  return { ok: true, message: [head, ...notes].join(" ") };
}
