/**
 * Box evaluation by category: the app's port of sleap-nn's box scorer
 * (`compute_bbox_metrics` / `bbox_frame_pairs`). Expected overall and per-class
 * AP / AR numbers were produced by sleap-nn 0.4.0a5's own
 * `sleap_nn.evaluation.compute_bbox_metrics` on the same frames.
 */
import { describe, it, expect } from "../bun-test";
import { LabeledFrame, Labels, PredictedBoundingBox, UserBoundingBox, Video, Category } from "@talmolab/sleap-io.js";
import {
  BOX_IOU_THRESHOLDS,
  boxEvalFrames,
  breakdownMatchesSleapNn,
  buildBoxCategoryBreakdown,
  computeBoxMetricsByCategory,
  type BoxEvalFrame,
} from "@/lib/boxEvalByCategory";

type Spec = { xyxy: [number, number, number, number]; c: string; s?: number };
const frame = (gt: Spec[], pred: Spec[]): BoxEvalFrame => ({
  gt: gt.map((b) => ({ xyxy: b.xyxy, category: b.c })),
  pred: pred.map((b) => ({ xyxy: b.xyxy, category: b.c, score: b.s ?? 1 })),
});

const SINGLE: BoxEvalFrame[] = [
  frame(
    [{ xyxy: [0, 0, 10, 10], c: "mouse" }, { xyxy: [20, 20, 30, 30], c: "mouse" }],
    [
      { xyxy: [1, 1, 10, 10], c: "mouse", s: 0.9 },
      { xyxy: [20, 21, 31, 30], c: "mouse", s: 0.4 },
      { xyxy: [50, 50, 60, 60], c: "mouse", s: 0.7 },
    ],
  ),
  frame([{ xyxy: [5, 5, 25, 25], c: "mouse" }], [
    { xyxy: [6, 4, 26, 25], c: "mouse", s: 0.8 },
    { xyxy: [5, 5, 15, 15], c: "mouse", s: 0.3 },
  ]),
  frame(
    [{ xyxy: [0, 0, 40, 20], c: "mouse" }, { xyxy: [100, 100, 120, 140], c: "mouse" }],
    [{ xyxy: [2, 0, 38, 22], c: "mouse", s: 0.95 }],
  ),
];

/** Frame 1: the mouse is predicted as a pellet. Frame 2: a cage nobody found, and a "ghost" category only the model names. */
const TWO: BoxEvalFrame[] = [
  frame(
    [{ xyxy: [0, 0, 10, 10], c: "mouse" }, { xyxy: [20, 20, 40, 40], c: "pellet" }],
    [
      { xyxy: [0, 0, 10, 10], c: "pellet", s: 0.9 },
      { xyxy: [21, 20, 40, 41], c: "pellet", s: 0.8 },
      { xyxy: [60, 60, 70, 70], c: "mouse", s: 0.5 },
    ],
  ),
  frame(
    [{ xyxy: [0, 0, 20, 20], c: "mouse" }, { xyxy: [50, 50, 58, 58], c: "pellet" }, { xyxy: [80, 0, 100, 30], c: "cage" }],
    [
      { xyxy: [1, 1, 20, 21], c: "mouse", s: 0.85 },
      { xyxy: [50, 51, 58, 58], c: "pellet", s: 0.6 },
      { xyxy: [0, 60, 10, 70], c: "ghost", s: 0.55 },
    ],
  ),
];

// sleap-nn 0.4.0a5 compute_bbox_metrics on the frames above.
const SLEAP_NN = {
  single: {
    mAP: 0.5405940594059406, AP50: 0.7623762376237624, AP75: 0.7623762376237624, AR: 0.58,
    precision: 0.8, recall: 0.8, f1: 0.8, f1Threshold: 0.4, meanIoU: 0.8312531276063386,
    tp: 4, fp: 1, fn: 1, nFrames: 3, nGt: 5, nPred: 6,
  },
  two: {
    mAP: 0.32084708470847095, AP50: 0.3905390539053906, AP75: 0.3905390539053906, AR: 0.4166666666666667,
    precision: 0.75, recall: 0.6, f1: 0.6666666666666665, f1Threshold: 0.6, meanIoU: 0.8811654733492441,
    tp: 3, fp: 1, fn: 2, nFrames: 2, nGt: 5, nPred: 6,
    categories: ["mouse", "pellet", "cage", "ghost"],
    apPerClass: [
      [0.504950495049505, 0.504950495049505, 0.504950495049505, 0.504950495049505, 0.504950495049505, 0.504950495049505, 0.504950495049505, 0.504950495049505, 0, 0],
      [0.6666666666666669, 0.6666666666666669, 0.6666666666666669, 0.6666666666666669, 0.6666666666666669, 0.6666666666666669, 0.6666666666666669, 0.6666666666666669, 0.2524752475247525, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [null, null, null, null, null, null, null, null, null, null],
    ],
    arPerClass: [
      [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0, 0],
      [1, 1, 1, 1, 1, 1, 1, 1, 0.5, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [null, null, null, null, null, null, null, null, null, null],
    ],
  },
};

function expectClose(actual: (number | null)[], expected: (number | null)[]) {
  expect(actual.length).toBe(expected.length);
  actual.forEach((v, i) => {
    if (expected[i] === null) expect(v).toBeNull();
    else expect(v as number).toBeCloseTo(expected[i] as number, 10);
  });
}

describe("computeBoxMetricsByCategory", () => {
  it("uses sleap-nn's IoU thresholds", () => {
    expect([...BOX_IOU_THRESHOLDS]).toEqual([0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95]);
  });

  it("a single-category project: the one category and All both equal sleap-nn's overall numbers", () => {
    const { categories, overall } = computeBoxMetricsByCategory(SINGLE);
    const s = SLEAP_NN.single;
    for (const k of ["mAP", "AP50", "AP75", "AR", "precision", "recall", "f1", "f1Threshold", "meanIoU"] as const) {
      expect(overall[k] as number).toBeCloseTo(s[k], 10);
    }
    expect({ tp: overall.tp, fp: overall.fp, fn: overall.fn, nGt: overall.nGt, nPred: overall.nPred, nFrames: overall.nFrames })
      .toEqual({ tp: s.tp, fp: s.fp, fn: s.fn, nGt: s.nGt, nPred: s.nPred, nFrames: s.nFrames });
    expect(categories).toHaveLength(1);
    const [mouse] = categories;
    for (const k of ["mAP", "AP50", "AP75", "AR", "precision", "recall", "f1", "meanIoU"] as const) {
      expect(mouse[k] as number).toBeCloseTo(overall[k] as number, 10);
    }
    expect([mouse.tp, mouse.fp, mouse.fn, mouse.nGt, mouse.nPred]).toEqual([4, 1, 1, 5, 6]);
  });

  it("several categories: per-class AP / AR and the overall match sleap-nn", () => {
    const { categories, overall } = computeBoxMetricsByCategory(TWO);
    const s = SLEAP_NN.two;
    expect(categories.map((c) => c.name)).toEqual(s.categories);
    categories.forEach((c, i) => {
      expectClose(c.ap, s.apPerClass[i]);
      expectClose(c.ar, s.arPerClass[i]);
    });
    for (const k of ["mAP", "AP50", "AP75", "AR", "precision", "recall", "f1", "f1Threshold", "meanIoU"] as const) {
      expect(overall[k] as number).toBeCloseTo(s[k], 10);
    }
    expect([overall.tp, overall.fp, overall.fn, overall.nGt, overall.nPred]).toEqual([s.tp, s.fp, s.fn, s.nGt, s.nPred]);
  });

  it("matches only within a category: a wrong-category box is a false positive for its category and a miss for the truth's", () => {
    const { categories } = computeBoxMetricsByCategory(TWO);
    const by = Object.fromEntries(categories.map((c) => [c.name, c]));
    // At the overall threshold (0.6): the 0.9 "pellet" box on the mouse is a pellet FP; the mouse there is missed.
    expect([by.mouse.tp, by.mouse.fp, by.mouse.fn]).toEqual([1, 0, 1]);
    expect([by.pellet.tp, by.pellet.fp, by.pellet.fn]).toEqual([2, 1, 0]);
    expect(by.mouse.recall).toBeCloseTo(0.5, 10);
    expect(by.pellet.precision).toBeCloseTo(2 / 3, 10);
    expect(by.pellet.recall).toBe(1);
    // The same box under its true category would have been a hit.
    const fixed = computeBoxMetricsByCategory([
      frame([{ xyxy: [0, 0, 10, 10], c: "mouse" }, { xyxy: [20, 20, 40, 40], c: "pellet" }], [{ xyxy: [0, 0, 10, 10], c: "mouse", s: 0.9 }]),
    ]);
    expect(fixed.categories.find((c) => c.name === "mouse")!.tp).toBe(1);
  });

  it("per-category counts add up to All", () => {
    const { categories, overall } = computeBoxMetricsByCategory(TWO);
    const sum = (k: "tp" | "fp" | "fn" | "nGt" | "nPred") => categories.reduce((a, c) => a + c[k], 0);
    expect([sum("tp"), sum("fp"), sum("fn"), sum("nGt"), sum("nPred")]).toEqual([overall.tp, overall.fp, overall.fn, overall.nGt, overall.nPred]);
  });

  it("empty categories: one with no predictions scores 0, one with no ground truth has no AP or recall", () => {
    const { categories } = computeBoxMetricsByCategory(TWO);
    const cage = categories.find((c) => c.name === "cage")!;
    expect([cage.nGt, cage.nPred, cage.tp, cage.fp, cage.fn]).toEqual([1, 0, 0, 0, 1]);
    expect(cage.mAP).toBe(0);
    expect(cage.recall).toBe(0);
    expect(cage.precision).toBeNull();
    const ghost = categories.find((c) => c.name === "ghost")!;
    expect([ghost.nGt, ghost.nPred]).toEqual([0, 1]);
    expect(ghost.mAP).toBeNull();
    expect(ghost.recall).toBeNull();
    // Below the overall threshold (0.6), so not counted there.
    expect([ghost.tp, ghost.fp]).toEqual([0, 0]);
  });

  it("no frames and no predictions", () => {
    expect(computeBoxMetricsByCategory([]).categories).toEqual([]);
    const { categories, overall } = computeBoxMetricsByCategory([frame([{ xyxy: [0, 0, 5, 5], c: "a" }, { xyxy: [9, 9, 15, 15], c: "b" }], [])]);
    expect(categories.map((c) => [c.name, c.mAP, c.fn])).toEqual([["a", 0, 1], ["b", 0, 1]]);
    expect([overall.tp, overall.fn, overall.precision, overall.recall, overall.f1Threshold]).toEqual([0, 2, null, 0, null]);
  });

  it("keeps the 100 highest-scoring detections per frame", () => {
    const pred = Array.from({ length: 120 }, (_, i) => ({ xyxy: [200 + i, 0, 205 + i, 5] as [number, number, number, number], c: "a", s: i / 200 }));
    const { overall } = computeBoxMetricsByCategory([frame([{ xyxy: [0, 0, 5, 5], c: "a" }], pred)]);
    expect(overall.nPred).toBe(100);
  });
});

// ── From label sets ─────────────────────────────────────────────────────────

function labelsPair() {
  const video = new Video({ filename: "/data/arena.mp4", backendMetadata: { shape: [10, 480, 640, 1] }, openBackend: false });
  const gtLf = new LabeledFrame({ video, frameIdx: 3, instances: [] });
  gtLf.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10, category: "mouse" }));
  gtLf.bboxes.push(new UserBoundingBox({ x1: 20, y1: 20, x2: 40, y2: 40, category: "pellet" }));
  gtLf.bboxes.push(new UserBoundingBox({ x1: 100, y1: 100, x2: 200, y2: 200, category: "glare" }));
  // A predicted box in the ground-truth file is not ground truth.
  gtLf.bboxes.push(new PredictedBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10, score: 0.99, category: "mouse" }));
  const gtOnly = new LabeledFrame({ video, frameIdx: 5, instances: [] });
  const gt = new Labels({ labeledFrames: [gtLf, gtOnly], videos: [video] });
  gt.categories = [new Category({ name: "glare", metadata: { ignore: "true" } })];

  // Predictions from another file: a different Video object for the same path.
  const pv = new Video({ filename: "/data/arena.mp4", backendMetadata: { shape: [10, 480, 640, 1] }, openBackend: false });
  const prLf = new LabeledFrame({ video: pv, frameIdx: 3, instances: [] });
  prLf.bboxes.push(new PredictedBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10, score: 0.9, category: "pellet" }));
  prLf.bboxes.push(new PredictedBoundingBox({ x1: 20, y1: 20, x2: 40, y2: 40, score: 0.8, category: "pellet" }));
  const prOther = new LabeledFrame({ video: pv, frameIdx: 7, instances: [] });
  prOther.bboxes.push(new PredictedBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10, score: 0.9, category: "mouse" }));
  const pred = new Labels({ labeledFrames: [prLf, prOther], videos: [pv] });
  return { gt, pred };
}

describe("boxEvalFrames", () => {
  it("scores ground-truth frames with user boxes against the predictions of the same video frame", () => {
    const { gt, pred } = labelsPair();
    const { frames, classAgnostic } = boxEvalFrames(gt, pred);
    expect(classAgnostic).toBe(false);
    expect(frames).toHaveLength(1);
    expect(frames[0].gt.map((b) => b.category)).toEqual(["mouse", "pellet", "glare"]);
    expect(frames[0].pred.map((b) => [b.category, b.score])).toEqual([["pellet", 0.9], ["pellet", 0.8]]);
  });

  it("is class-agnostic (no breakdown) when each side names at most one category", () => {
    const video = new Video({ filename: "/v.mp4", backendMetadata: { shape: [1, 8, 8, 1] }, openBackend: false });
    const lf = new LabeledFrame({ video, frameIdx: 0, instances: [] });
    lf.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 4, y2: 4 }));
    const plf = new LabeledFrame({ video, frameIdx: 0, instances: [] });
    plf.bboxes.push(new PredictedBoundingBox({ x1: 0, y1: 0, x2: 4, y2: 4, score: 0.5, category: "mouse" }));
    const gt = new Labels({ labeledFrames: [lf], videos: [video] });
    const pred = new Labels({ labeledFrames: [plf], videos: [video] });
    expect(boxEvalFrames(gt, pred).classAgnostic).toBe(true);
    expect(buildBoxCategoryBreakdown(gt, pred, { ignoreCategory: null, colorOf: () => "#000000" })).toBeNull();
  });
});

describe("buildBoxCategoryBreakdown", () => {
  it("leaves the ignore-region category out of the rows and colors the rest", () => {
    const { gt, pred } = labelsPair();
    const b = buildBoxCategoryBreakdown(gt, pred, { ignoreCategory: "glare", colorOf: (n) => (n === "mouse" ? "#111111" : "#222222") })!;
    expect(b.rows.map((r) => [r.name, r.color])).toEqual([["mouse", "#111111"], ["pellet", "#222222"]]);
    expect(b.ignoredCategory).toEqual({ name: "glare", nGt: 1 });
    const mouse = b.rows[0];
    const pellet = b.rows[1];
    expect([mouse.tp, mouse.fn]).toEqual([0, 1]);
    expect([pellet.tp, pellet.fp]).toEqual([1, 1]);
    // The ignore boxes still count in All, as sleap-nn eval scores them today.
    expect(b.overall.nGt).toBe(3);
    expect(breakdownMatchesSleapNn(b, { tp: 1, fp: 1, fn: 2, nGt: 3 })).toBe(true);
    expect(breakdownMatchesSleapNn(b, { tp: 2, fp: 0, fn: 1, nGt: 3 })).toBe(false);
  });
});
