/**
 * Label QC facade (Analyze menu, Tier 2). Walks a `Labels` object and applies
 * the pure rules in labelQcRules.ts, producing a flat list of findings tagged
 * with navigation refs (video / frame / instance). This is the only layer that
 * touches sleap-io objects; all thresholds/logic live in the tested core.
 */
import { ignoreCategory } from "@/lib/boxCategories";
import type { Labels, Video } from "@/types";
import {
  detectDuplicates,
  isNegativeFrameWithInstances,
  medianCount,
  isIncompleteFrame,
  isSparseInstance,
  isEmptyInstance,
  visibleNodeCount,
  labeledNodeCount,
  hasNoLabeledNodes,
  hasOutOfRangePoints,
} from "@/lib/analyze/labelQcRules";
import { withUnlabeledNodes } from "@/lib/analyze/qc/util";
import { isUnlabeledPoint, type PointLike } from "@/lib/slpFormat";
import { unbranchedSkeletonChains, chainOrderStats } from "@/lib/analyze/labelQcGeometry";
import {
  buildChiralityModel,
  chiralityWrongFraction,
  inferSymmetryPairsByName,
  type ChiralityModel,
} from "@/lib/analyze/labelQcChirality";
import { runBoxQc, type BoxFrame, type BoxIssueKind, type PlainBox } from "@/lib/analyze/labelQcBoxes";
import { perSkeletonIncomplete } from "@/lib/analyze/labelQcSkeletons";
import { markedTargets } from "@/lib/doneFrames";

export type QcIssueKind =
  | "duplicate"
  | "incomplete_frame"
  | "negative_frame"
  | "sparse_instance"
  | "empty_instance"
  | "out_of_range"
  | "chain_order"
  | "chirality"
  | BoxIssueKind;

/**
 * Rule findings that are only *possible* errors: geometric heuristics that can
 * fire on a correct but unusual pose. They show in the results but don't jump
 * the Label QC review queue the way definite errors (duplicates, out-of-range
 * points, empty instances) do.
 */
/** Display names for each rule. */
export const QC_KIND_LABEL: Record<QcIssueKind, string> = {
  duplicate: "Duplicate",
  incomplete_frame: "Incomplete frame",
  negative_frame: "Negative frame",
  sparse_instance: "Sparse instance",
  empty_instance: "Empty instance",
  out_of_range: "Out of range",
  chain_order: "Chain order",
  chirality: "Chirality (L/R)",
  bbox_points_outside: "Pose outside box",
  bbox_no_pose: "Box without pose",
  bbox_size: "Box size outlier",
  bbox_duplicate: "Duplicate box",
  bbox_degenerate: "Zero-size box",
};

export const SOFT_QC_KINDS: ReadonlySet<QcIssueKind> = new Set([
  "chain_order",
  "chirality",
  "bbox_no_pose",
  "bbox_size",
]);

/** Checks on the boxes users draw (findings carry `bboxIdx`, not `instanceIdx`). */
export const BOX_QC_KINDS: ReadonlySet<QcIssueKind> = new Set<QcIssueKind>([
  "bbox_points_outside",
  "bbox_no_pose",
  "bbox_size",
  "bbox_duplicate",
  "bbox_degenerate",
]);

export interface QcFinding {
  kind: QcIssueKind;
  /** Human-readable description for the results table. */
  message: string;
  video: Video;
  videoIdx: number;
  frameIdx: number;
  /** Present for instance-level findings (and duplicates, anchored to the first). */
  instanceIdx?: number;
  /**
   * Present for box findings: an index into `lf.bboxes` (all boxes, as the
   * Boxes list numbers them). Box findings never set `instanceIdx`: Ignore
   * marks the box OK (qcBoxMarkKey), and the connector's fix tools refuse them.
   */
  bboxIdx?: number;
  /** Duplicate boxes: the other box of the pair. */
  otherBboxIdx?: number;
  /**
   * The flagged box object itself, so Review can tell when `lf.bboxes` has
   * changed since the run (a deleted box shifts the indices after it).
   */
  bbox?: object;
}

export interface QcOptions {
  /**
   * Instances with fewer than this many visible nodes are "sparse" (capped at
   * the number of nodes labelled, when some are not). Default 2.
   */
  minVisibleNodes?: number;
  /** Share of symmetric pairs that must look flipped for a chirality flag. Default 0.5. */
  chiralityThreshold?: number;
  /** Bounding-box IoU at which two instances are duplicates. Default 0.5. */
  duplicateIou?: number;
  /** Turn (degrees) along a chain that counts as out of order. Default 60. */
  chainTurnDeg?: number;
  /** Share of a chain's turns that must be out of order. Default 0.3. */
  chainInversion?: number;
  /** Points further outside their linked box than this share of its longer side. Default 0.1. */
  bboxMargin?: number;
  /** IoU at which two drawn boxes are duplicates. Default 0.8. */
  bboxDuplicateIou?: number;
  /** Robust z-score of a box's (log) area that makes it a size outlier. Default 3.5. */
  bboxSizeZ?: number;
}

type BoxLike = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  angle?: number;
  category?: string;
  track?: { name?: string } | null;
  instance?: { track?: { name?: string } | null } | null;
  isPredicted?: boolean;
};

/** A frame's user boxes as plain records, with their `lf.bboxes` indices. */
function plainUserBoxes(
  bboxes: BoxLike[],
  userInstances: object[],
  ignore: string | null = null,
): { boxes: PlainBox[]; boxIdx: number[] } {
  const boxes: PlainBox[] = [];
  const boxIdx: number[] = [];
  bboxes.forEach((b, i) => {
    // Ignore-region boxes (#659) mark areas, not animals: no box check applies.
    if (b.isPredicted || (ignore && b.category === ignore)) return;
    const linked = b.instance ? userInstances.indexOf(b.instance) : -1;
    const track = b.track ?? b.instance?.track ?? null;
    boxes.push({
      x1: b.x1,
      y1: b.y1,
      x2: b.x2,
      y2: b.y2,
      angle: b.angle ?? 0,
      category: b.category ?? "",
      link: !b.instance ? null : linked >= 0 ? linked : "other",
      track: track ? (track.name ?? "") : null,
    });
    boxIdx.push(i);
  });
  return { boxes, boxIdx };
}

type SkeletonLike = {
  symmetries?: { nodes?: Iterable<object> }[];
  nodeNames?: string[];
  nodes?: unknown[];
  index?: (node: object) => number;
};

/** Symmetric node-index pairs of a skeleton: its declared symmetries, else
 *  inferred from L/R node names. */
function skeletonPairs(skel: SkeletonLike): [number, number][] {
  const pairs: [number, number][] = [];
  for (const sym of skel.symmetries ?? []) {
    const members = [...(sym.nodes ?? [])];
    if (members.length === 2 && skel.index) {
      const a = skel.index(members[0]);
      const b = skel.index(members[1]);
      if (a >= 0 && b >= 0 && a !== b) pairs.push([a, b]);
    }
  }
  return pairs.length > 0 ? pairs : inferSymmetryPairsByName(skel.nodeNames ?? []);
}

/**
 * An instance's points for the rules: `[x, y]` per node, NaN where not
 * visible, with the nodes its source did not annotate (SLP format 3.0)
 * recorded so the node-count rules leave them out.
 */
function rulePoints(inst: { numpy(): number[][]; points?: readonly PointLike[] }): number[][] {
  const pts = inst.numpy();
  return inst.points ? withUnlabeledNodes(pts, inst.points.map((p) => isUnlabeledPoint(p))) : pts;
}

export function runLabelQc(labels: Labels, opts: QcOptions = {}): QcFinding[] {
  const minVisible = opts.minVisibleNodes ?? 2;
  const chiralityThreshold = opts.chiralityThreshold ?? 0.5;
  const duplicateIou = opts.duplicateIou ?? 0.5;
  const chainTurnDeg = opts.chainTurnDeg ?? 60;
  const chainInversion = opts.chainInversion ?? 0.3;
  const findings: QcFinding[] = [];
  const videos = labels.videos;
  // User boxes per frame, checked together after the instance rules.
  const boxFrames: BoxFrame<{ video: Video; videoIdx: number; frameIdx: number; raw: BoxLike[] }>[] = [];
  const ignoreBoxes = ignoreCategory(labels);

  // The ordered chains for chain-order are derived once per skeleton: its
  // unbranched runs of 4+ nodes. Skeletons without one (star-shaped) skip it.
  const chainCache = new Map<object, number[][]>();
  const chainsFor = (
    skel: { edgeIndices?: number[][]; nodes?: unknown[] } | undefined,
  ): number[][] => {
    if (!skel) return [];
    let c = chainCache.get(skel);
    if (!c) {
      c = unbranchedSkeletonChains(skel.edgeIndices ?? [], skel.nodes?.length ?? 0);
      chainCache.set(skel, c);
    }
    return c;
  };

  // QC targets LABELS, not predictions: every check runs over user (human-
  // labeled) instances only, matching PyQt's `user_instances`. Predicted
  // instances (inference output) are ignored. Reported instance indices are
  // therefore relative to `userInstances`.

  // Chirality needs a per-skeleton fit over ALL user instances of that skeleton,
  // so gather them first, then learn the canonical side per symmetric pair.
  const pointsBySkel = new Map<object, number[][][]>();
  for (const video of videos) {
    for (const lf of labels.find({ video })) {
      for (const inst of lf.userInstances) {
        const skel = (inst as unknown as { skeleton?: object }).skeleton;
        if (!skel) continue;
        let arr = pointsBySkel.get(skel);
        if (!arr) {
          arr = [];
          pointsBySkel.set(skel, arr);
        }
        arr.push(inst.numpy());
      }
    }
  }
  const chiralityBySkel = new Map<object, ChiralityModel | null>();
  for (const [skel, pts] of pointsBySkel) {
    const s = skel as SkeletonLike;
    const pairs = skeletonPairs(s);
    chiralityBySkel.set(
      skel,
      pairs.length > 0 ? buildChiralityModel(pts, pairs, s.nodes?.length ?? 0) : null,
    );
  }

  // Skeleton names any frame is marked done for, project-wide.
  const markedSkeletons = new Set(
    [...markedTargets(labels as unknown as { labeledFrames: readonly { metadata?: Record<string, unknown> | null }[] })]
      .filter((k) => k.startsWith("skeleton:"))
      .map((k) => k.slice("skeleton:".length)),
  );
  for (let v = 0; v < videos.length; v++) {
    const video = videos[v];
    const frames = [...labels.find({ video })];

    // Per-video expected instance count = median over labeled frames (user only).
    // Negative (background) frames are meant to be empty, so they stay out of
    // the median and the incomplete-frame check (#489).
    const isNeg = (f: unknown) => Boolean((f as { isNegative?: boolean }).isNegative);
    const expected = medianCount(frames.filter((f) => !isNeg(f)).map((f) => f.userInstances.length));
    // Several skeletons (mice + pellets): an expected count per skeleton.
    // Skeletons with done marks use them (doneFrames.ts).
    const bySkeleton = perSkeletonIncomplete(frames.filter((f) => !isNeg(f)), markedSkeletons);

    // Frame bounds for out-of-range (video.shape = [frames, height, width, channels]).
    const shape = (video as unknown as { shape: number[] | null }).shape;
    const height = shape ? shape[1] : null;
    const width = shape ? shape[2] : null;

    for (const lf of frames) {
      const insts = lf.userInstances;
      const count = insts.length;
      const isNegative = isNeg(lf);

      if (isNegativeFrameWithInstances(isNegative, count)) {
        findings.push({
          kind: "negative_frame",
          message: `Negative (background) frame still has ${count} instance(s)`,
          video,
          videoIdx: v,
          frameIdx: lf.frameIdx,
        });
      } else if (!isNegative && bySkeleton) {
        const message = bySkeleton(lf);
        if (message) findings.push({ kind: "incomplete_frame", message, video, videoIdx: v, frameIdx: lf.frameIdx });
      } else if (!isNegative && Number.isFinite(expected) && isIncompleteFrame(count, expected)) {
        findings.push({
          kind: "incomplete_frame",
          message: `${count} instance(s); expected ~${expected} for this video`,
          video,
          videoIdx: v,
          frameIdx: lf.frameIdx,
        });
      }

      const pts = insts.map(rulePoints);

      const rawBoxes = (lf as unknown as { bboxes?: BoxLike[] }).bboxes ?? [];
      if (rawBoxes.length > 0) {
        const { boxes, boxIdx } = plainUserBoxes(rawBoxes, insts as unknown as object[], ignoreBoxes);
        if (boxes.length > 0) {
          boxFrames.push({
            key: { video, videoIdx: v, frameIdx: lf.frameIdx, raw: rawBoxes },
            group: String(v),
            boxes,
            boxIdx,
            instances: pts,
          });
        }
      }

      for (const d of detectDuplicates(pts, { iouThreshold: duplicateIou })) {
        const detail =
          d.reason === "iou"
            ? `IoU ${d.iou.toFixed(2)}`
            : d.reason === "node_overlap"
              ? `${Math.round(d.overlapRatio * 100)}% of nodes overlap`
              : "one animal split across both";
        findings.push({
          kind: "duplicate",
          message: `Instances ${d.indexA + 1} & ${d.indexB + 1} look duplicated (${detail})`,
          video,
          videoIdx: v,
          frameIdx: lf.frameIdx,
          instanceIdx: d.indexA,
        });
      }

      pts.forEach((p, i) => {
        if (isEmptyInstance(p)) {
          findings.push({
            kind: "empty_instance",
            message: hasNoLabeledNodes(p)
              ? "Instance has no labeled nodes"
              : "Instance has no visible nodes",
            video,
            videoIdx: v,
            frameIdx: lf.frameIdx,
            instanceIdx: i,
          });
        } else if (isSparseInstance(p, minVisible)) {
          findings.push({
            kind: "sparse_instance",
            message:
              labeledNodeCount(p) < p.length
                ? `Only ${visibleNodeCount(p)} of ${labeledNodeCount(p)} labeled node(s) visible`
                : `Only ${visibleNodeCount(p)} visible node(s)`,
            video,
            videoIdx: v,
            frameIdx: lf.frameIdx,
            instanceIdx: i,
          });
        }
        if (width !== null && height !== null && hasOutOfRangePoints(p, width, height)) {
          findings.push({
            kind: "out_of_range",
            message: "Instance has point(s) outside the frame",
            video,
            videoIdx: v,
            frameIdx: lf.frameIdx,
            instanceIdx: i,
          });
        }

        const skel = (insts[i] as unknown as {
          skeleton?: { edgeIndices?: number[][]; nodes?: unknown[] };
        }).skeleton;
        for (const chain of chainsFor(skel)) {
          const co = chainOrderStats(p, chain, chainTurnDeg);
          if (co.inversionRate >= chainInversion || co.intersectionCount >= 1) {
            findings.push({
              kind: "chain_order",
              message:
                co.intersectionCount >= 1
                  ? `Skeleton chain crosses itself (${co.intersectionCount}×)`
                  : `Nodes out of order along the body (${Math.round(co.inversionRate * 100)}% of turns)`,
              video,
              videoIdx: v,
              frameIdx: lf.frameIdx,
              instanceIdx: i,
            });
            break; // one finding per instance
          }
        }

        const model = skel ? chiralityBySkel.get(skel) ?? null : null;
        if (model) {
          const { wrongFraction, nPairs } = chiralityWrongFraction(p, model);
          if (nPairs >= 2 && wrongFraction >= chiralityThreshold) {
            findings.push({
              kind: "chirality",
              message: `Left/right sides look flipped (${Math.round(wrongFraction * 100)}% of symmetric pairs)`,
              video,
              videoIdx: v,
              frameIdx: lf.frameIdx,
              instanceIdx: i,
            });
          }
        }
      });
    }
  }

  for (const { key: { raw, ...key }, ...b } of runBoxQc(boxFrames, {
    margin: opts.bboxMargin,
    duplicateIou: opts.bboxDuplicateIou,
    sizeZ: opts.bboxSizeZ,
  })) {
    findings.push({
      kind: b.kind,
      message: b.message,
      ...key,
      bboxIdx: b.boxIdx,
      bbox: raw[b.boxIdx],
      ...(b.otherBoxIdx !== undefined && { otherBboxIdx: b.otherBoxIdx }),
    });
  }

  return findings;
}
