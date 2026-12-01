/**
 * Label QC checks for the bounding boxes users draw (Box tool, `lf.bboxes`).
 * Pure: boxes are plain `{x1, y1, x2, y2, angle}` records and poses are
 * `Instance.numpy()` rows (NaN = not visible), so it is unit-testable without
 * sleap-io. The facade (labelQc.ts) feeds it each frame's USER boxes and user
 * instances, matching QC's labels-only scope.
 *
 * A box is the rectangle `x1..x2 × y1..y2` turned by `angle` (radians) about
 * its center, as sleap-io's `BoundingBox.corners` draws it.
 */

export interface PlainBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Rotation about the center, in radians (0 = axis-aligned). */
  angle: number;
  /** "" when categories aren't used. */
  category: string;
  /**
   * The pose the box is linked to: an index into the frame's user instances,
   * "other" for an instance QC doesn't check (a prediction), null if unlinked.
   */
  link: number | "other" | null;
  /**
   * The box's track (its own, else its linked pose's), as a name; null or
   * absent when untracked. A tracked box's size is compared with its track's.
   */
  track?: string | null;
}

export interface BoxFrame<K> {
  /** Passed back on each finding (the facade's frame ref). */
  key: K;
  /** Groups frames for the size check (boxes are compared within a video). */
  group: string;
  /** The frame's user boxes. */
  boxes: PlainBox[];
  /** Each box's index in `lf.bboxes` (what the Boxes list numbers and selects). */
  boxIdx: number[];
  /** The frame's user instances' points. */
  instances: number[][][];
}

export type BoxIssueKind =
  | "bbox_points_outside"
  | "bbox_no_pose"
  | "bbox_size"
  | "bbox_duplicate"
  | "bbox_degenerate";

export interface BoxFinding<K> {
  key: K;
  kind: BoxIssueKind;
  /** Index in `lf.bboxes` (for duplicates, the first box of the pair). */
  boxIdx: number;
  /** Duplicates: the other box of the pair (index in `lf.bboxes`). */
  otherBoxIdx?: number;
  message: string;
}

export interface BoxQcOptions {
  /** A point further outside its linked box than this share of the box's longer side is flagged. Default 0.1. */
  margin?: number;
  /** Axis-aligned IoU at which two same-category boxes are duplicates. Default 0.8. */
  duplicateIou?: number;
  /** Robust z-score (log area) at which a box's size is an outlier. Default 3.5. */
  sizeZ?: number;
}

/** Boxes thinner than this many pixels on either side are degenerate. */
export const MIN_BOX_SIDE = 2;
/** The size check needs this many boxes in a group (a track, or video + category). */
export const MIN_SIZE_SAMPLES = 6;
/** Floor on the log-area spread, so near-identical boxes don't make tiny differences outliers. */
const MIN_LOG_MAD = Math.log(1.05);

const isVisible = (p: number[]) => Number.isFinite(p[0]) && Number.isFinite(p[1]);

export const boxWidth = (b: PlainBox) => Math.abs(b.x2 - b.x1);
export const boxHeight = (b: PlainBox) => Math.abs(b.y2 - b.y1);

/** A box with a missing coordinate, or a side under `minSide` pixels. */
export function isDegenerateBox(b: PlainBox, minSide = MIN_BOX_SIDE): boolean {
  if (![b.x1, b.y1, b.x2, b.y2].every(Number.isFinite)) return true;
  return boxWidth(b) < minSide || boxHeight(b) < minSide;
}

/**
 * How far `[x, y]` lies outside the box, in pixels (0 inside or on the edge).
 * Measured in the box's own (rotated) frame.
 */
export function distanceOutsideBox(b: PlainBox, x: number, y: number): number {
  const cx = (b.x1 + b.x2) / 2;
  const cy = (b.y1 + b.y2) / 2;
  let dx = x - cx;
  let dy = y - cy;
  if (b.angle) {
    const cos = Math.cos(-b.angle);
    const sin = Math.sin(-b.angle);
    [dx, dy] = [dx * cos - dy * sin, dx * sin + dy * cos];
  }
  const ox = Math.max(0, Math.abs(dx) - boxWidth(b) / 2);
  const oy = Math.max(0, Math.abs(dy) - boxHeight(b) / 2);
  return Math.hypot(ox, oy);
}

/**
 * Visible points further outside the box than `margin` × its longer side
 * (at least 1 px), and how many points are visible.
 */
export function pointsOutsideBox(
  b: PlainBox,
  points: number[][],
  margin = 0.1,
): { outside: number; visible: number } {
  const tol = Math.max(1, margin * Math.max(boxWidth(b), boxHeight(b)));
  let outside = 0;
  let visible = 0;
  for (const p of points) {
    if (!isVisible(p)) continue;
    visible++;
    if (distanceOutsideBox(b, p[0], p[1]) > tol) outside++;
  }
  return { outside, visible };
}

/** Whether at least half of an instance's visible points lie inside the box. */
export function boxContainsInstance(b: PlainBox, points: number[][]): boolean {
  let inside = 0;
  let visible = 0;
  for (const p of points) {
    if (!isVisible(p)) continue;
    visible++;
    if (distanceOutsideBox(b, p[0], p[1]) === 0) inside++;
  }
  return visible > 0 && inside * 2 >= visible;
}

/** Axis-aligned extent of the (possibly rotated) box. */
function aabb(b: PlainBox): [number, number, number, number] {
  if (!b.angle) {
    return [Math.min(b.x1, b.x2), Math.min(b.y1, b.y2), Math.max(b.x1, b.x2), Math.max(b.y1, b.y2)];
  }
  const cx = (b.x1 + b.x2) / 2;
  const cy = (b.y1 + b.y2) / 2;
  const hw = boxWidth(b) / 2;
  const hh = boxHeight(b) / 2;
  const cos = Math.abs(Math.cos(b.angle));
  const sin = Math.abs(Math.sin(b.angle));
  const ex = hw * cos + hh * sin;
  const ey = hw * sin + hh * cos;
  return [cx - ex, cy - ey, cx + ex, cy + ey];
}

/** IoU of two boxes' axis-aligned extents (rotated boxes are approximated by theirs). */
export function boxIoU(a: PlainBox, b: PlainBox): number {
  const [ax0, ay0, ax1, ay1] = aabb(a);
  const [bx0, by0, bx1, by1] = aabb(b);
  const iw = Math.max(0, Math.min(ax1, bx1) - Math.max(ax0, bx0));
  const ih = Math.max(0, Math.min(ay1, by1) - Math.max(ay0, by0));
  const inter = iw * ih;
  const union = (ax1 - ax0) * (ay1 - ay0) + (bx1 - bx0) * (by1 - by0) - inter;
  return union > 0 ? inter / union : 0;
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Median and spread (MAD, floored) of log areas; null below MIN_SIZE_SAMPLES areas. */
function logAreaStats(areas: number[]): { med: number; mad: number } | null {
  if (areas.length < MIN_SIZE_SAMPLES) return null;
  const logs = areas.map(Math.log);
  const med = median(logs);
  return { med, mad: Math.max(MIN_LOG_MAD, median(logs.map((l) => Math.abs(l - med)))) };
}

/** `area` as a multiple of the median when its robust z-score reaches `z`, else null. */
function sizeRatio(area: number, stats: { med: number; mad: number }, z: number): number | null {
  const d = Math.log(area) - stats.med;
  return (0.6745 * Math.abs(d)) / stats.mad >= z ? Math.exp(d) : null;
}

/**
 * Size outliers among `areas`: for each, its area as a multiple of the median
 * when its robust z-score on log area (0.6745 · |log a − median| / MAD)
 * reaches `z`, else null. All null below MIN_SIZE_SAMPLES areas.
 */
export function boxSizeOutliers(areas: number[], z = 3.5): (number | null)[] {
  const stats = logAreaStats(areas);
  return areas.map((a) => (stats ? sizeRatio(a, stats, z) : null));
}

const fmt = (n: number) => (n >= 10 ? n.toFixed(0) : n.toFixed(1));
const ofCategory = (c: string) => (c ? `"${c}" ` : "");

/**
 * Every box finding across the frames. Frames are visited in order; within a
 * frame findings come by kind (degenerate, duplicate, points outside, no pose,
 * size), then box.
 *
 * "No pose" skips categories whose boxes never hold or link a pose anywhere in
 * the project (a box-only project, or a box-only category such as "pellet"
 * next to posed "mouse" boxes): there the boxes are the labels.
 *
 * "Size" compares a tracked box with its track's boxes in the same video, so
 * a small and a large animal don't make each other outliers; an untracked box
 * with every box of its category in the video.
 */
export function runBoxQc<K>(frames: BoxFrame<K>[], opts: BoxQcOptions = {}): BoxFinding<K>[] {
  const margin = opts.margin ?? 0.1;
  const duplicateIou = opts.duplicateIou ?? 0.8;
  const sizeZ = opts.sizeZ ?? 3.5;

  // Categories that have poses somewhere (a box linked to one, or holding one).
  const posed = new Set<string>();
  for (const f of frames) {
    for (const b of f.boxes) {
      if (posed.has(b.category)) continue;
      if (b.link !== null || f.instances.some((p) => boxContainsInstance(b, p))) posed.add(b.category);
    }
  }

  // Size outliers, over the boxes that have a size. A tracked box is checked
  // against its track's boxes in the video; an untracked one against all boxes
  // of its category in the video (tracked ones included).
  const ratios = new Map<string, number>(); // `${frame}:${box}` → multiple of the median
  const groups = new Map<string, { at: string; area: number; check: boolean }[]>();
  const addTo = (g: string, x: { at: string; area: number; check: boolean }) => {
    let arr = groups.get(g);
    if (!arr) groups.set(g, (arr = []));
    arr.push(x);
  };
  frames.forEach((f, fi) =>
    f.boxes.forEach((b, bi) => {
      if (isDegenerateBox(b)) return;
      const at = `${fi}:${bi}`;
      const area = boxWidth(b) * boxHeight(b);
      const g = `${f.group}\u0000${b.category}`;
      const track = b.track ?? null;
      addTo(g, { at, area, check: track === null });
      if (track !== null) addTo(`${g}\u0000${track}`, { at, area, check: true });
    }),
  );
  for (const arr of groups.values()) {
    const stats = logAreaStats(arr.map((x) => x.area));
    if (!stats) continue;
    for (const x of arr) {
      const r = x.check ? sizeRatio(x.area, stats, sizeZ) : null;
      if (r !== null) ratios.set(x.at, r);
    }
  }

  const out: BoxFinding<K>[] = [];
  frames.forEach((f, fi) => {
    const n = (bi: number) => f.boxIdx[bi] + 1;
    const push = (kind: BoxIssueKind, bi: number, message: string, other?: number) =>
      out.push({
        key: f.key,
        kind,
        boxIdx: f.boxIdx[bi],
        message,
        ...(other !== undefined && { otherBoxIdx: f.boxIdx[other] }),
      });
    const ok = f.boxes.map((b) => !isDegenerateBox(b));

    f.boxes.forEach((b, bi) => {
      if (ok[bi]) return;
      const w = boxWidth(b);
      const h = boxHeight(b);
      push(
        "bbox_degenerate",
        bi,
        Number.isFinite(w) && Number.isFinite(h)
          ? `Box ${n(bi)} is only ${fmt(w)} × ${fmt(h)} px`
          : `Box ${n(bi)} has no size (missing corners)`,
      );
    });

    for (let i = 0; i < f.boxes.length; i++) {
      for (let j = i + 1; j < f.boxes.length; j++) {
        if (!ok[i] || !ok[j] || f.boxes[i].category !== f.boxes[j].category) continue;
        const iou = boxIoU(f.boxes[i], f.boxes[j]);
        if (iou >= duplicateIou) {
          push(
            "bbox_duplicate",
            i,
            `Boxes ${n(i)} & ${n(j)} overlap almost entirely (IoU ${iou.toFixed(2)})`,
            j,
          );
        }
      }
    }

    f.boxes.forEach((b, bi) => {
      if (!ok[bi] || typeof b.link !== "number") return;
      const pts = f.instances[b.link];
      if (!pts) return;
      const { outside, visible } = pointsOutsideBox(b, pts, margin);
      if (outside > 0) {
        push(
          "bbox_points_outside",
          bi,
          `${outside} of ${visible} points of instance ${b.link + 1} lie outside its box ${n(bi)}`,
        );
      }
    });

    if (f.instances.length > 0) {
      f.boxes.forEach((b, bi) => {
        if (!ok[bi] || b.link !== null || !posed.has(b.category)) return;
        if (f.instances.some((p) => boxContainsInstance(b, p))) return;
        push("bbox_no_pose", bi, `Box ${n(bi)} holds no pose and isn't linked to one: a stray box, or a missing pose`);
      });
    }

    f.boxes.forEach((b, bi) => {
      const r = ratios.get(`${fi}:${bi}`);
      if (r === undefined) return;
      const times = r >= 1 ? fmt(r) : r.toFixed(2);
      push(
        "bbox_size",
        bi,
        b.track != null
          ? `Box ${n(bi)} is ${times}× the usual area of track "${b.track}"'s boxes in this video`
          : `Box ${n(bi)} is ${times}× the usual ${ofCategory(b.category)}box area in this video`,
      );
    });
  });
  return out;
}
