/**
 * Static single-node skeletons → static point ROIs.
 *
 * A 1-node skeleton that never moves (a water spout, a lever, a nose-poke
 * port labeled as a "pose") is really a fixed landmark. This finds such
 * skeletons per video — sampling frames across the video, user and predicted
 * instances alike — and reports where they sit (the median position) and how
 * much they wander (the spread), so the app can offer to keep them as one
 * static point ROI per video instead.
 *
 * Pure: reads labels, changes nothing.
 */
import type { Instance, Labels, LabeledFrame, PredictedInstance, Skeleton, Video } from "@talmolab/sleap-io.js";

/** How one 1-node skeleton behaves on one video. */
export interface StaticNodeCandidate {
  skeleton: Skeleton;
  video: Video;
  /** Frames of this video holding an instance of the skeleton. */
  frames: number;
  /** Instances of the skeleton on this video (all frames, user + predicted). */
  instances: number;
  /** Positions the stats were computed from (sampled frames, placed points only). */
  samples: number;
  /** Median position (source px). */
  median: [number, number];
  /** 95th percentile distance from the median (px): how far it wanders. */
  spread: number;
  /** Largest distance from the median (px). */
  maxDistance: number;
  /** The spread the "barely moves" call used (px). */
  tolerance: number;
  /** Barely moves: at least {@link MIN_SAMPLES} samples and spread ≤ tolerance. */
  isStatic: boolean;
}

export interface StaticNodeOptions {
  /** Frames sampled per video, evenly across it (default 2000). */
  maxFrames?: number;
  /** Spread (px) under which a node counts as static; default {@link defaultTolerance}. */
  tolerance?: number;
}

/** Fewest placed positions to call a node static. */
export const MIN_SAMPLES = 3;

/**
 * Default "barely moves" tolerance for a video: 1% of the frame diagonal, at
 * least 3 px (5 px when the frame size is unknown). Labeling jitter on a fixed
 * object is a few px; anything that actually moves goes well past this.
 */
export function defaultTolerance(video: Video): number {
  const shape = video.shape;
  const h = shape?.[1];
  const w = shape?.[2];
  if (!h || !w) return 5;
  return Math.max(3, 0.01 * Math.hypot(w, h));
}

/** The `p`-quantile (0–1) of `values` (sorted copy, linear interpolation). */
export function quantile(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Up to `n` items of `items`, evenly spread from first to last. */
export function sampleEvenly<T>(items: readonly T[], n: number): T[] {
  if (items.length <= n) return [...items];
  if (n <= 0) return [];
  if (n === 1) return [items[0]];
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(items[Math.round((i * (items.length - 1)) / (n - 1))]);
  return out;
}

/** The placed position of a 1-node instance, or null. */
function nodeXy(inst: Instance | PredictedInstance): [number, number] | null {
  const p = inst.points[0];
  if (!p || p.visible === false) return null;
  const [x, y] = p.xy;
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

/** Every 1-node skeleton × video pair that has instances, with its stats. */
export function findStaticNodeCandidates(labels: Labels, opts: StaticNodeOptions = {}): StaticNodeCandidate[] {
  const maxFrames = opts.maxFrames ?? 2000;
  const oneNode = labels.skeletons.filter((s) => s.nodes.length === 1);
  if (oneNode.length === 0) return [];
  // One pass: frames per (skeleton, video), in frame order.
  const byKey = new Map<Skeleton, Map<Video, LabeledFrame[]>>();
  const counts = new Map<Skeleton, Map<Video, number>>();
  for (const s of oneNode) {
    byKey.set(s, new Map());
    counts.set(s, new Map());
  }
  for (const lf of labels.labeledFrames) {
    const seen = new Set<Skeleton>();
    for (const inst of lf.instances) {
      const perVideo = byKey.get(inst.skeleton);
      if (!perVideo) continue;
      const c = counts.get(inst.skeleton)!;
      c.set(lf.video, (c.get(lf.video) ?? 0) + 1);
      if (seen.has(inst.skeleton)) continue;
      seen.add(inst.skeleton);
      let list = perVideo.get(lf.video);
      if (!list) perVideo.set(lf.video, (list = []));
      list.push(lf);
    }
  }
  const out: StaticNodeCandidate[] = [];
  for (const skeleton of oneNode) {
    for (const video of labels.videos) {
      const frames = byKey.get(skeleton)!.get(video);
      if (!frames || frames.length === 0) continue;
      frames.sort((a, b) => a.frameIdx - b.frameIdx);
      const xs: number[] = [];
      const ys: number[] = [];
      for (const lf of sampleEvenly(frames, maxFrames)) {
        for (const inst of lf.instances) {
          if (inst.skeleton !== skeleton) continue;
          const xy = nodeXy(inst);
          if (xy) {
            xs.push(xy[0]);
            ys.push(xy[1]);
          }
        }
      }
      const tolerance = opts.tolerance ?? defaultTolerance(video);
      const median: [number, number] = [quantile(xs, 0.5), quantile(ys, 0.5)];
      const dists = xs.map((x, i) => Math.hypot(x - median[0], ys[i] - median[1]));
      const spread = quantile(dists, 0.95);
      out.push({
        skeleton,
        video,
        frames: frames.length,
        instances: counts.get(skeleton)!.get(video) ?? 0,
        samples: xs.length,
        median,
        spread,
        maxDistance: dists.length ? dists.reduce((a, b) => (b > a ? b : a), 0) : Number.NaN,
        tolerance,
        isStatic: xs.length >= MIN_SAMPLES && spread <= tolerance,
      });
    }
  }
  return out;
}
