/**
 * Instance placement algorithms for initializing new instance node positions.
 *
 * Ports the six placement methods from SLEAP's PyQt GUI:
 * best, template, force_directed, random, prior_frame, prediction.
 */

import { Instance, PredictedInstance } from "@talmolab/sleap-io.js";
import type { Labels, Skeleton, Video, LabeledFrame, InstancePlacementMethod } from "../types";
import { toSourceCoords } from "@/lib/cropTransform";
import {
  copyMetadata,
  copyPointMetadata,
  copyPoint,
  copyPointLabeled,
  copySourceMark,
  isUnlabeledPoint,
  markPointLabeled,
  type PointLike,
} from "@/lib/slpFormat";

/** A captured drawn node layout in IMAGE space, index-aligned to skeleton.nodes. */
export type TemplateLayout = ({ x: number; y: number } | null)[];

/** Default frame dimensions when video shape is unknown. */
const DEFAULT_WIDTH = 800;
const DEFAULT_HEIGHT = 600;

/** Get frame width/height from video shape or use defaults. */
function getFrameDims(video: Video | null): [number, number] {
  if (video?.shape) {
    const w = video.shape[2] ?? DEFAULT_WIDTH;
    const h = video.shape[1] ?? DEFAULT_HEIGHT;
    return [w, h];
  }
  return [DEFAULT_WIDTH, DEFAULT_HEIGHT];
}

/** Compute the centroid of an instance's placed (non-NaN) points. */
function computeCentroid(inst: Instance): [number, number] | null {
  const placed = inst.points.filter(
    (p) => !isNaN(p.xy[0]) && !isNaN(p.xy[1])
  );
  if (placed.length === 0) return null;
  const cx = placed.reduce((s, p) => s + p.xy[0], 0) / placed.length;
  const cy = placed.reduce((s, p) => s + p.xy[1], 0) / placed.length;
  return [cx, cy];
}

/** Check if an instance has any placed (non-NaN) points. */
function hasPlacedPoints(inst: Instance): boolean {
  return inst.points.some((p) => !isNaN(p.xy[0]) && !isNaN(p.xy[1]));
}

/**
 * Translate an instance's placed (non-NaN) points so their centroid lands at
 * `target` -- used so "Add Instance" from the right-click context menu lands
 * where the user actually clicked, rather than wherever the configured
 * placement method (random/template/etc.) would otherwise put it. Ports the
 * click-location offset PyQt SLEAP applies for its "best" placement method
 * (see `AddInstance.set_visible_nodes`'s `location` handling in
 * ../sleap/sleap/gui/commands.py), generalized to any placement method here.
 */
export function centerInstanceAt(instance: Instance, target: [number, number]): void {
  const centroid = computeCentroid(instance);
  if (!centroid) return;
  const dx = target[0] - centroid[0];
  const dy = target[1] - centroid[1];
  for (const point of instance.points) {
    if (!isNaN(point.xy[0]) && !isNaN(point.xy[1])) {
      point.xy = [point.xy[0] + dx, point.xy[1] + dy];
    }
  }
}

/**
 * Place instance at center with small per-node spread.
 * Returns the instance with points set.
 */
function placeAtCenter(
  instance: Instance,
  width: number,
  height: number
): Instance {
  const cx = width / 2;
  const cy = height / 2;
  const nodeCount = instance.points.length;

  for (let i = 0; i < nodeCount; i++) {
    // Spread nodes in a small circle around center
    const angle = (2 * Math.PI * i) / Math.max(nodeCount, 1);
    const radius = Math.min(width, height) * 0.05;
    instance.points[i].xy = [
      cx + radius * Math.cos(angle),
      cy + radius * Math.sin(angle),
    ];
    instance.points[i].visible = true;
    // Auto-placed, not yet user-confirmed -- starts red, matching PyQt's
    // default `mark_complete=False` for a freshly created instance.
    instance.points[i].complete = false;
  }
  return instance;
}

/**
 * Seed an instance's node geometry from a captured "template layout" -- the
 * node positions the user DREW in the visual skeleton builder, index-aligned
 * to `skeleton.nodes`. The layout is stored in IMAGE (scene) space; each drawn
 * position is converted to SOURCE coordinates via `toSourceCoords` (identity on
 * an uncropped video) before it's written onto the matching point. Placed nodes
 * are marked visible + not-yet-complete, exactly like {@link placeAtCenter}, so
 * they start red (auto-placed, pending user confirmation).
 *
 * Nodes whose layout entry is `null`/missing (e.g. builder nodes the user never
 * clicked, or an "Edit existing" session whose `builderPositions` were seeded
 * all-null) are filled with the SAME center-circle default {@link placeAtCenter}
 * would use, rather than left at their initial NaN coordinate. This keeps a
 * template-seeded instance FULLY placed -- matching the pre-builder Best/Template
 * behavior -- so `AddInstance` never sees a NaN point and never drops into
 * keypoint-placement mode after the builder has captured a layout.
 *
 * Writes points the same way `placeAtCenter` does (in-place mutation of
 * `instance.points[i].xy` / `.visible` / `.complete`), which is the pattern the
 * sleap-io 0.5.x columnar point model expects here.
 */
function applyTemplateLayout(
  instance: Instance,
  layout: TemplateLayout,
  video: Video | null
): Instance {
  const nodeCount = instance.points.length;
  // Center-circle fallback geometry, identical to `placeAtCenter`, for any
  // unplaced (null/missing) layout entry.
  const [width, height] = getFrameDims(video);
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.05;
  for (let i = 0; i < nodeCount; i++) {
    const entry = layout[i];
    if (entry) {
      instance.points[i].xy = toSourceCoords(video, entry.x, entry.y);
    } else {
      const angle = (2 * Math.PI * i) / Math.max(nodeCount, 1);
      instance.points[i].xy = [
        cx + radius * Math.cos(angle),
        cy + radius * Math.sin(angle),
      ];
    }
    instance.points[i].visible = true;
    // Auto-placed, not yet user-confirmed -- starts red (mark_complete=False).
    instance.points[i].complete = false;
  }
  return instance;
}

/** True when a template layout has at least one entry to seed from. */
function hasTemplateLayout(layout?: TemplateLayout | null): layout is TemplateLayout {
  return !!layout && layout.length > 0;
}

/**
 * Offset an instance so its centroid moves away from existing instance centroids.
 * Finds the direction that maximizes distance from existing centroids and
 * shifts the instance by 50px in that direction.
 */
function offsetFromExisting(
  instance: Instance,
  existingInstances: Instance[]
): Instance {
  const centroids = existingInstances
    .map(computeCentroid)
    .filter((c): c is [number, number] => c !== null);

  if (centroids.length === 0) return instance;

  const myCentroid = computeCentroid(instance);
  if (!myCentroid) return instance;

  // Try 8 directions, pick the one that maximizes minimum distance to existing centroids
  let bestDx = 0;
  let bestDy = 0;
  let bestMinDist = -Infinity;

  for (let a = 0; a < 8; a++) {
    const angle = (2 * Math.PI * a) / 8;
    const dx = 50 * Math.cos(angle);
    const dy = 50 * Math.sin(angle);
    const newCx = myCentroid[0] + dx;
    const newCy = myCentroid[1] + dy;

    let minDist = Infinity;
    for (const c of centroids) {
      const dist = Math.hypot(newCx - c[0], newCy - c[1]);
      minDist = Math.min(minDist, dist);
    }

    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      bestDx = dx;
      bestDy = dy;
    }
  }

  // Apply offset to all points
  for (const point of instance.points) {
    if (!isNaN(point.xy[0]) && !isNaN(point.xy[1])) {
      point.xy = [point.xy[0] + bestDx, point.xy[1] + bestDy];
    }
  }

  return instance;
}

/**
 * Seed a fresh instance's geometry: from the captured drawn template layout
 * when one exists, otherwise the scrambled-circle default. Shared by the three
 * center-based placement methods so each keeps identical no-template behavior.
 */
function seedGeometry(
  instance: Instance,
  video: Video | null,
  templateLayout?: TemplateLayout | null
): void {
  if (hasTemplateLayout(templateLayout)) {
    applyTemplateLayout(instance, templateLayout, video);
  } else {
    const [width, height] = getFrameDims(video);
    placeAtCenter(instance, width, height);
  }
}

/** "best" — centered template offset to avoid overlapping existing instances. */
function placeBest(
  skeleton: Skeleton,
  video: Video | null,
  existingInstances: Instance[],
  templateLayout?: TemplateLayout | null
): Instance {
  const instance = Instance.empty({ skeleton });
  seedGeometry(instance, video, templateLayout);
  offsetFromExisting(instance, existingInstances);
  return instance;
}

/** "template" — center all points at frame center with small index-based spread. */
function placeTemplate(
  skeleton: Skeleton,
  video: Video | null,
  templateLayout?: TemplateLayout | null
): Instance {
  const instance = Instance.empty({ skeleton });
  seedGeometry(instance, video, templateLayout);
  return instance;
}

/** "force_directed" — center + iterative repulsion from existing instances. */
function placeForceDirected(
  skeleton: Skeleton,
  video: Video | null,
  existingInstances: Instance[],
  templateLayout?: TemplateLayout | null
): Instance {
  const instance = Instance.empty({ skeleton });
  seedGeometry(instance, video, templateLayout);

  const centroids = existingInstances
    .map(computeCentroid)
    .filter((c): c is [number, number] => c !== null);

  if (centroids.length === 0) return instance;

  // Run 5 iterations of repulsive force simulation
  for (let iter = 0; iter < 5; iter++) {
    const myCentroid = computeCentroid(instance);
    if (!myCentroid) break;

    let fx = 0;
    let fy = 0;

    for (const c of centroids) {
      const dx = myCentroid[0] - c[0];
      const dy = myCentroid[1] - c[1];
      const dist = Math.hypot(dx, dy);
      if (dist < 1) {
        // Nearly overlapping — push in a consistent direction
        fx += 50;
        fy += 50;
      } else {
        // Repulsive force inversely proportional to distance
        const force = 5000 / (dist * dist);
        fx += (dx / dist) * force;
        fy += (dy / dist) * force;
      }
    }

    // Apply force as displacement to all points
    for (const point of instance.points) {
      if (!isNaN(point.xy[0]) && !isNaN(point.xy[1])) {
        point.xy = [point.xy[0] + fx, point.xy[1] + fy];
      }
    }
  }

  return instance;
}

/**
 * "random" — each node gets its own independent random position within the
 * currently-visible portion of the frame (falling back to the full frame if
 * the viewport isn't known yet, e.g. before the canvas has real dimensions).
 * Ports PyQt SLEAP's `AddMissingInstanceNodes.get_xy_in_rect`, called once per
 * node against `QtVideoPlayer.getVisibleRect()` -- nodes land scattered across
 * the visible view, not clustered around one shared point, and can't end up
 * off-screen when zoomed into part of a larger frame.
 */
function placeRandom(
  skeleton: Skeleton,
  video: Video | null,
  visibleRect: [number, number, number, number] | null
): Instance {
  const instance = Instance.empty({ skeleton });

  let x1: number, y1: number, w: number, h: number;
  if (visibleRect) {
    [x1, y1] = visibleRect;
    w = visibleRect[2] - visibleRect[0];
    h = visibleRect[3] - visibleRect[1];
  } else {
    const [width, height] = getFrameDims(video);
    x1 = 0;
    y1 = 0;
    w = width;
    h = height;
  }

  for (let i = 0; i < instance.points.length; i++) {
    // Matches get_xy_in_rect: uniform within an inset 80%-of-rect box.
    instance.points[i].xy = [
      x1 + w * 0.1 + Math.random() * w * 0.8,
      y1 + h * 0.1 + Math.random() * h * 0.8,
    ];
    instance.points[i].visible = true;
    // Auto-placed, not yet user-confirmed -- starts red (mark_complete=False).
    instance.points[i].complete = false;
  }

  return instance;
}

/**
 * Whether `inst`'s points can be copied positionally into a new instance of
 * `skeleton`: same skeleton object, or one with the same nodes in the same
 * order. In a project with several skeletons this keeps a new mouse from being
 * seeded from a pellet (and vice versa).
 */
function sameSkeletonLayout(inst: Instance, skeleton: Skeleton): boolean {
  if (inst.skeleton === skeleton) return true;
  // Defensive: a skeleton-less instance (test doubles) keeps the old behavior.
  if (!inst.skeleton || typeof inst.skeleton.matches !== "function") return true;
  return inst.skeleton.matches(skeleton, { requireSameOrder: true });
}

/** "prior_frame" — copy points from same-track instance on the previous frame. */
function placePriorFrame(
  skeleton: Skeleton,
  video: Video | null,
  existingInstances: Instance[],
  priorFrame: LabeledFrame | null
): Instance {
  if (priorFrame && priorFrame.instances.length > 0) {
    const sameSkeleton = priorFrame.instances.filter((inst) =>
      sameSkeletonLayout(inst, skeleton)
    );
    const userInstances = sameSkeleton.filter(
      (inst) => !(inst instanceof PredictedInstance) && hasPlacedPoints(inst)
    );
    const candidates = userInstances.length > 0
      ? userInstances
      : sameSkeleton.filter((inst) => hasPlacedPoints(inst));

    if (candidates.length > 0) {
      const usedTracks = new Set(
        existingInstances
          .filter((inst) => inst.track !== null)
          .map((inst) => inst.track)
      );

      const source = candidates.find(
        (inst) => !inst.track || !usedTracks.has(inst.track)
      ) ?? candidates[0];

      const instance = Instance.empty({ skeleton });
      for (let i = 0; i < instance.points.length && i < source.points.length; i++) {
        instance.points[i].xy = [source.points[i].xy[0], source.points[i].xy[1]];
        instance.points[i].visible = source.points[i].visible;
        instance.points[i].complete = source.points[i].complete;
        // A node not labelled on the prior frame stays not labelled.
        copyPointLabeled(source.points[i], instance.points[i]);
      }
      copySourceMark(source, instance);
      if (source.track) instance.track = source.track;
      return instance;
    }
  }

  // Fall back to "best"
  return placeBest(skeleton, video, existingInstances);
}

/**
 * Clone a predicted instance's points for conversion to a user Instance,
 * forcing `visible` to match sleap_io's canonical rule (`visible = !isNaN(x)`)
 * rather than trusting the model's `visible` flag as-is. A model can emit
 * `visible: true` for a keypoint it failed to place (`xy: [NaN, NaN]`); left
 * uncorrected, the renderer tries to draw a filled marker at NaN and nothing
 * appears at all, instead of the hollow "invisible node" marker it draws for
 * genuinely non-visible points.
 */
export function clonePredictedPoints(points: Instance["points"]): Instance["points"] {
  // A predicted node not labelled stays so (and hidden) in the user instance.
  return points.map((p) =>
    copyPoint(p, { visible: isUnlabeledPoint(p) ? false : !Number.isNaN(p.xy[0]) }),
  );
}

/**
 * "prediction" — copy from an unused predicted instance on the current frame,
 * linking the copy to it (`fromPredicted`), as PyQt SLEAP does. A prediction
 * is used once a user instance on the frame was made from it, or (tracked)
 * once a user instance holds its track.
 */
function placePrediction(
  skeleton: Skeleton,
  video: Video | null,
  existingInstances: Instance[]
): Instance {
  const userInstances = existingInstances.filter(
    (inst) => !(inst instanceof PredictedInstance)
  );
  const linked = new Set(userInstances.map((u) => u.fromPredicted));
  const userTracks = new Set(userInstances.map((u) => u.track).filter(Boolean));

  const source = existingInstances.find(
    (inst): inst is PredictedInstance =>
      inst instanceof PredictedInstance &&
      hasPlacedPoints(inst) &&
      sameSkeletonLayout(inst, skeleton) &&
      !linked.has(inst) &&
      !(inst.track && userTracks.has(inst.track))
  );

  if (source) {
    const instance = new Instance({
      skeleton,
      points: clonePredictedPoints(source.points),
      track: source.track,
      fromPredicted: source,
    });
    copyMetadata(source, instance);
    copyPointMetadata(source, instance);
    copySourceMark(source, instance);
    return instance;
  }

  // Fall back to "best"
  return placeBest(skeleton, video, existingInstances);
}

/**
 * Create and place a new instance using the specified placement method.
 *
 * @param method - Placement algorithm to use
 * @param skeleton - Skeleton for the new instance
 * @param video - Current video (used for frame dimensions)
 * @param existingInstances - Instances already on the current frame
 * @param priorFrame - The labeled frame from frameIdx-1 (for prior_frame method)
 * @param visibleRect - Current visible scene rect (for the random method)
 * @param templateLayout - Optional drawn skeleton-builder layout (IMAGE space).
 *   When provided, the center-based methods (best / template / force_directed)
 *   seed their geometry from this drawn layout instead of the scrambled circle,
 *   then apply their own extra behavior. `random` / `prior_frame` / `prediction`
 *   ignore it.
 * @returns A new Instance with points positioned according to the method
 */
/**
 * Give any NaN-coordinate ("undetected") points in a converted-from-prediction
 * Instance a random position near the instance's own detected keypoints,
 * marked not-visible. A model leaves occluded/undetected keypoints at NaN;
 * left as NaN, the renderer can't draw anything there at all -- not even the
 * hollow "invisible node" marker it uses for genuinely non-visible points --
 * so the point silently disappears instead of showing up as an invisible
 * (but draggable) marker.
 *
 * Anchored on this instance's own detected-point centroid/extent (a
 * uniform-random point within that radius) rather than a full force-directed
 * skeleton layout, but for the same reason PyQt SLEAP does: so missing nodes
 * land on the animal instead of somewhere unrelated in the frame. Ports the
 * centroid/extent anchoring from `AddUserInstancesFromPredictions
 * .fill_missing_predicted_nodes` (see ../sleap/sleap/gui/commands.py) without
 * porting its networkx spring-layout step. No-op if every node is detected,
 * or if none are (no anchor to place around). Detected points, track, and
 * fromPredicted are left untouched.
 */
export function fillMissingPredictedNodes(instance: Instance): void {
  const missing: number[] = [];
  const detected: [number, number][] = [];
  instance.points.forEach((p, i) => {
    // A node not labelled is not a missing one: leave it as it is.
    if (isUnlabeledPoint(p)) return;
    if (isNaN(p.xy[0]) || isNaN(p.xy[1])) missing.push(i);
    else detected.push(p.xy);
  });
  if (missing.length === 0 || detected.length === 0) return;

  const cx = detected.reduce((s, p) => s + p[0], 0) / detected.length;
  const cy = detected.reduce((s, p) => s + p[1], 0) / detected.length;
  const xs = detected.map((p) => p[0]);
  const ys = detected.map((p) => p[1]);
  const extent = Math.hypot(
    Math.max(...xs) - Math.min(...xs),
    Math.max(...ys) - Math.min(...ys)
  );
  const scale = Math.max(extent / 2, 5);

  for (const idx of missing) {
    const angle = Math.random() * 2 * Math.PI;
    const r = Math.random() * scale;
    instance.points[idx].xy = [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
    instance.points[idx].visible = false;
    instance.points[idx].complete = false;
  }
}

/** Find the nearest labeled frame before `frameIdx` for the given video. */
export function findNearestPriorFrame(
  labels: Labels,
  video: Video,
  frameIdx: number
): LabeledFrame | null {
  if (frameIdx <= 0) return null;
  let best: LabeledFrame | null = null;
  let bestIdx = -1;
  for (const lf of labels.labeledFrames) {
    if (lf.video === video && lf.frameIdx < frameIdx && lf.frameIdx > bestIdx) {
      bestIdx = lf.frameIdx;
      best = lf;
    }
  }
  return best;
}

export function placeInstance(
  method: InstancePlacementMethod,
  skeleton: Skeleton,
  video: Video | null,
  existingInstances: Instance[],
  priorFrame: LabeledFrame | null,
  visibleRect: [number, number, number, number] | null = null,
  templateLayout: TemplateLayout | null = null
): Instance {
  switch (method) {
    case "best":
      return placeBest(skeleton, video, existingInstances, templateLayout);
    case "template":
      return placeTemplate(skeleton, video, templateLayout);
    case "force_directed":
      return placeForceDirected(skeleton, video, existingInstances, templateLayout);
    case "random":
      return placeRandom(skeleton, video, visibleRect);
    case "prior_frame":
      return placePriorFrame(skeleton, video, existingInstances, priorFrame);
    case "prediction":
      return placePrediction(skeleton, video, existingInstances);
    default:
      return placeBest(skeleton, video, existingInstances, templateLayout);
  }
}

/** Max reference instances {@link fillMissingUserNodes} aligns per call. */
const MAX_TEMPLATE_REFERENCES = 50;

/**
 * A node with a position. A node not labelled (SLP format 3.0) counts as
 * missing whatever its stored coordinates: it was never annotated.
 */
const isPlaced = (p: PointLike) =>
  Number.isFinite(p.xy[0]) && Number.isFinite(p.xy[1]) && !isUnlabeledPoint(p);

/**
 * Give a user instance's missing (NaN) nodes a position, as non-visible and
 * not complete, so they show as hollow markers you can drag into place.
 * Returns how many nodes it filled (0 = nothing was missing).
 *
 * Ports PyQt SLEAP's `AddMissingInstanceNodes` (double-click a user instance;
 * ../sleap/sleap/gui/commands.py), which aligns a "template" of the project's
 * other user instances onto the instance's labeled nodes and reads the
 * missing nodes off it, then falls back to random placement for anything the
 * template can't supply. Here each reference instance is aligned on its own
 * (rotation + scale + translation, least squares, on the nodes both have
 * labeled) and the missing node's aligned positions are averaged — same
 * idea, no project-wide template to build first. References nearest in time
 * (same video, closest frame) are used first.
 *
 * Nodes no reference can supply land near the instance's own labeled nodes
 * (as {@link fillMissingPredictedNodes} does). An instance with no labeled
 * node at all is centered on `fallbackCenter` when given, otherwise left as is.
 */
export function fillMissingUserNodes(
  instance: Instance,
  labels: Labels | null,
  currentVideo: Video | null,
  currentFrameIdx: number,
  fallbackCenter: [number, number] | null = null
): number {
  const pts = instance.points;
  const missing: number[] = [];
  const labeled: number[] = [];
  pts.forEach((p, i) => {
    // A node not labelled (SLP format 3.0) is intentionally unannotated, not a
    // missing one: leave it untouched (matching fillMissingPredictedNodes).
    if (isUnlabeledPoint(p)) return;
    (isPlaced(p) ? labeled : missing).push(i);
  });
  if (missing.length === 0) return 0;

  const place = (idx: number, xy: [number, number]) => {
    pts[idx].xy = xy;
    pts[idx].visible = false;
    pts[idx].complete = false;
    // Adding the node labels it (as hidden), so it shows and can be dragged.
    markPointLabeled(pts[idx]);
  };

  if (labeled.length === 0) {
    if (!fallbackCenter) return 0;
    const n = missing.length;
    const r = Math.max(10, 4 * n);
    missing.forEach((idx, k) => {
      const a = (2 * Math.PI * k) / n;
      place(idx, [fallbackCenter[0] + r * Math.cos(a), fallbackCenter[1] + r * Math.sin(a)]);
    });
    return n;
  }

  // Reference instances: user instances (not this one) of the same skeleton
  // (or an identical one), nearest in time first. Matching by node count alone
  // could pick another skeleton that happens to have as many nodes.
  type Ref = { inst: Instance; dist: number };
  const refs: Ref[] = [];
  for (const lf of labels?.labeledFrames ?? []) {
    const sameVideo = lf.video === currentVideo;
    const dist = sameVideo ? Math.abs(lf.frameIdx - currentFrameIdx) : Number.MAX_SAFE_INTEGER;
    for (const inst of lf.instances) {
      if (inst === instance || inst instanceof PredictedInstance) continue;
      if (inst.points.length !== pts.length) continue;
      if (!sameSkeletonLayout(inst, instance.skeleton)) continue;
      if (!missing.some((i) => isPlaced(inst.points[i]))) continue;
      if (!labeled.some((i) => isPlaced(inst.points[i]))) continue;
      refs.push({ inst, dist });
    }
  }
  refs.sort((a, b) => a.dist - b.dist);

  const sums = new Map<number, { x: number; y: number; n: number }>();
  for (const { inst } of refs.slice(0, MAX_TEMPLATE_REFERENCES)) {
    const shared = labeled.filter((i) => isPlaced(inst.points[i]));
    // Similarity transform ref → target in complex form: w ≈ a·(z − z̄) + w̄.
    let zx = 0, zy = 0, wx = 0, wy = 0;
    for (const i of shared) {
      zx += inst.points[i].xy[0];
      zy += inst.points[i].xy[1];
      wx += pts[i].xy[0];
      wy += pts[i].xy[1];
    }
    zx /= shared.length; zy /= shared.length; wx /= shared.length; wy /= shared.length;
    let ar = 1, ai = 0;
    if (shared.length >= 2) {
      let num_r = 0, num_i = 0, den = 0;
      for (const i of shared) {
        const z = [inst.points[i].xy[0] - zx, inst.points[i].xy[1] - zy];
        const w = [pts[i].xy[0] - wx, pts[i].xy[1] - wy];
        // conj(z) · w
        num_r += z[0] * w[0] + z[1] * w[1];
        num_i += z[0] * w[1] - z[1] * w[0];
        den += z[0] * z[0] + z[1] * z[1];
      }
      if (den > 1e-9) {
        ar = num_r / den;
        ai = num_i / den;
      }
    }
    for (const idx of missing) {
      const p = inst.points[idx];
      if (!isPlaced(p)) continue;
      const dx = p.xy[0] - zx;
      const dy = p.xy[1] - zy;
      const x = ar * dx - ai * dy + wx;
      const y = ai * dx + ar * dy + wy;
      const s = sums.get(idx) ?? { x: 0, y: 0, n: 0 };
      s.x += x; s.y += y; s.n += 1;
      sums.set(idx, s);
    }
  }

  // Anything no reference had: near this instance's own labeled nodes.
  const cx = labeled.reduce((s, i) => s + pts[i].xy[0], 0) / labeled.length;
  const cy = labeled.reduce((s, i) => s + pts[i].xy[1], 0) / labeled.length;
  const xs = labeled.map((i) => pts[i].xy[0]);
  const ys = labeled.map((i) => pts[i].xy[1]);
  const radius = Math.max(
    Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) / 2,
    5
  );
  for (const idx of missing) {
    const s = sums.get(idx);
    if (s) {
      place(idx, [s.x / s.n, s.y / s.n]);
    } else {
      const a = Math.random() * 2 * Math.PI;
      const r = Math.random() * radius;
      place(idx, [cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
  }
  return missing.length;
}
