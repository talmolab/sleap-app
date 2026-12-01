// Why: Label QC used to ignore the boxes users draw; each box check must fire on its
// problem and stay quiet on good boxes, box-only projects and box-only categories.
import { describe, it, expect } from "../bun-test";
import {
  Instance,
  Labels,
  LabeledFrame,
  PredictedBoundingBox,
  PredictedInstance,
  Skeleton,
  Track,
  UserBoundingBox,
  Video,
} from "@talmolab/sleap-io.js";
import {
  boxContainsInstance,
  boxIoU,
  boxSizeOutliers,
  distanceOutsideBox,
  isDegenerateBox,
  pointsOutsideBox,
  runBoxQc,
  type BoxFrame,
  type PlainBox,
} from "@/lib/analyze/labelQcBoxes";
import { runLabelQc, SOFT_QC_KINDS, BOX_QC_KINDS } from "@/lib/analyze/labelQc";
import { DEFAULT_QC_SETTINGS, QC_DETECTOR_IDS, filterQcResults } from "@/lib/analyze/qc/settings";

const box = (x1: number, y1: number, x2: number, y2: number, extra: Partial<PlainBox> = {}): PlainBox => ({
  x1,
  y1,
  x2,
  y2,
  angle: 0,
  category: "",
  link: null,
  ...extra,
});

/** A 3-node pose spanning (x, y) → (x + 20, y + 20). */
const pose = (x: number, y: number) => [
  [x, y],
  [x + 10, y + 10],
  [x + 20, y + 20],
];

let seq = 0;
const frame = (boxes: PlainBox[], instances: number[][][] = [], group = "0"): BoxFrame<number> => ({
  key: seq++,
  group,
  boxes,
  boxIdx: boxes.map((_, i) => i),
  instances,
});

const kinds = (fs: { kind: string }[]) => fs.map((f) => f.kind);

describe("box geometry", () => {
  it("measures distance outside an axis-aligned and a rotated box", () => {
    const b = box(0, 0, 10, 10);
    expect(distanceOutsideBox(b, 5, 5)).toBe(0);
    expect(distanceOutsideBox(b, 13, 5)).toBe(3);
    expect(distanceOutsideBox(b, 13, 14)).toBe(5);
    // A 20 × 2 box turned 90°: (5, 15) is inside it, though outside the unturned box.
    const r = box(-5, 4, 15, 6, { angle: Math.PI / 2 });
    expect(distanceOutsideBox(r, 5, 13)).toBeCloseTo(0);
    expect(distanceOutsideBox(r, 14, 5)).toBeCloseTo(8);
  });

  it("degenerate: a side under 2 px or a missing corner", () => {
    expect(isDegenerateBox(box(0, 0, 10, 10))).toBe(false);
    expect(isDegenerateBox(box(0, 0, 10, 1))).toBe(true);
    expect(isDegenerateBox(box(5, 0, 5, 10))).toBe(true);
    expect(isDegenerateBox(box(0, 0, Number.NaN, 10))).toBe(true);
  });

  it("counts points well outside, ignoring hidden ones and a small margin", () => {
    const b = box(0, 0, 100, 50);
    const pts = [[50, 25], [105, 25], [130, 25], [Number.NaN, Number.NaN]];
    // margin 0.1 × 100 = 10 px: 105 is close enough, 130 isn't.
    expect(pointsOutsideBox(b, pts, 0.1)).toEqual({ outside: 1, visible: 3 });
    expect(pointsOutsideBox(b, pts, 0)).toEqual({ outside: 2, visible: 3 });
  });

  it("a box contains a pose when half its visible points are inside", () => {
    expect(boxContainsInstance(box(0, 0, 30, 30), pose(0, 0))).toBe(true);
    expect(boxContainsInstance(box(0, 0, 12, 12), pose(0, 0))).toBe(true); // 2 of 3
    expect(boxContainsInstance(box(0, 0, 5, 5), pose(0, 0))).toBe(false); // 1 of 3
    expect(boxContainsInstance(box(0, 0, 5, 5), [[Number.NaN, Number.NaN]])).toBe(false);
  });

  it("IoU of boxes", () => {
    expect(boxIoU(box(0, 0, 10, 10), box(0, 0, 10, 10))).toBe(1);
    expect(boxIoU(box(0, 0, 10, 10), box(5, 0, 15, 10))).toBeCloseTo(1 / 3);
    expect(boxIoU(box(0, 0, 10, 10), box(20, 0, 30, 10))).toBe(0);
  });

  it("size outliers by robust z-score on log area, none with too few boxes", () => {
    const areas = [100, 105, 98, 102, 101, 99, 400];
    const r = boxSizeOutliers(areas);
    expect(r.slice(0, 6)).toEqual([null, null, null, null, null, null]);
    expect(r[6]).toBeCloseTo(4, 0);
    expect(boxSizeOutliers([100, 100, 100, 400])).toEqual([null, null, null, null]);
    // Identical boxes plus one 10 % bigger: within the spread floor, not an outlier.
    expect(boxSizeOutliers([100, 100, 100, 100, 100, 110]).every((x) => x === null)).toBe(true);
  });
});

describe("runBoxQc", () => {
  it("1. flags a linked pose with points well outside its box", () => {
    const fs = runBoxQc([
      frame([box(0, 0, 10, 10, { link: 0 })], [pose(0, 0)]),
      frame([box(0, 0, 25, 25, { link: 0 })], [pose(0, 0)]), // fits
    ]);
    expect(fs).toHaveLength(1);
    expect(fs[0]).toMatchObject({ kind: "bbox_points_outside", key: seq - 2, boxIdx: 0 });
    expect(fs[0].message).toBe("1 of 3 points of instance 1 lie outside its box 1");
  });

  it("1. skips a box linked to a prediction (QC checks labels only)", () => {
    expect(runBoxQc([frame([box(0, 0, 10, 10, { link: "other" })], [pose(100, 100)])])).toEqual([]);
  });

  it("2. flags an unlinked box holding no pose on a frame with poses", () => {
    const fs = runBoxQc([
      // A linked box makes this a posed category.
      frame([box(0, 0, 25, 25, { link: 0 }), box(200, 200, 230, 230)], [pose(0, 0)]),
    ]);
    expect(kinds(fs)).toEqual(["bbox_no_pose"]);
    expect(fs[0].boxIdx).toBe(1);
    expect(fs[0].message).toContain("stray box, or a missing pose");
  });

  it("2. a box around an unlinked pose is fine", () => {
    expect(runBoxQc([frame([box(0, 0, 25, 25)], [pose(0, 0)])])).toEqual([]);
  });

  it("2. never fires in a box-only project (no poses anywhere)", () => {
    const frames = [0, 1, 2, 3].map((i) => frame([box(i * 50, 0, i * 50 + 30, 30), box(300, 300, 330, 330)]));
    expect(runBoxQc(frames)).toEqual([]);
  });

  it("2. never fires on a box-only frame of a posed project", () => {
    const fs = runBoxQc([
      frame([box(0, 0, 25, 25, { link: 0 })], [pose(0, 0)]),
      frame([box(200, 200, 230, 230)], []), // boxes only: the box is the label
    ]);
    expect(fs).toEqual([]);
  });

  it("2. skips a box-only category next to posed boxes", () => {
    const fs = runBoxQc([
      frame(
        [box(0, 0, 25, 25, { link: 0, category: "mouse" }), box(200, 200, 210, 210, { category: "pellet" })],
        [pose(0, 0)],
      ),
      frame([box(300, 300, 330, 330, { category: "mouse" })], [pose(0, 0)]),
    ]);
    // The stray mouse box is flagged; the pellet box is not.
    expect(fs.map((f) => [f.kind, f.boxIdx])).toEqual([["bbox_no_pose", 0]]);
  });

  it("3. flags a box far bigger than the video's other boxes of its category", () => {
    const frames = [0, 1, 2, 3, 4, 5].map((i) => frame([box(0, 0, 20 + (i % 2), 20)]));
    frames.push(frame([box(0, 0, 80, 80)]));
    // A different category with the big size is its own group, so isn't flagged.
    frames.push(frame([box(0, 0, 80, 80, { category: "cage" })]));
    const fs = runBoxQc(frames);
    expect(kinds(fs)).toEqual(["bbox_size"]);
    expect(fs[0].key).toBe(frames[6].key);
    expect(fs[0].message).toMatch(/^Box 1 is 1[56]× the usual box area in this video$/);
  });

  it("3. compares sizes within a video, not across videos", () => {
    const small = [0, 1, 2].map(() => frame([box(0, 0, 20, 20)], [], "0"));
    const big = [0, 1, 2].map(() => frame([box(0, 0, 80, 80)], [], "1"));
    expect(runBoxQc([...small, ...big])).toEqual([]);
  });

  it("4. flags two same-category boxes that overlap almost entirely", () => {
    const fs = runBoxQc([
      frame([box(0, 0, 20, 20), box(0, 0, 20, 21), box(50, 50, 70, 70), box(50, 50, 70, 70, { category: "x" })]),
    ]);
    expect(kinds(fs)).toEqual(["bbox_duplicate"]);
    expect(fs[0]).toMatchObject({ boxIdx: 0 });
    expect(fs[0].message).toBe("Boxes 1 & 2 overlap almost entirely (IoU 0.95)");
    // The threshold is a setting.
    expect(runBoxQc([frame([box(0, 0, 20, 20), box(0, 0, 20, 21)])], { duplicateIou: 0.99 })).toEqual([]);
  });

  it("5. flags a zero-size box, and only that (no size/overlap/no-pose noise)", () => {
    const fs = runBoxQc([frame([box(0, 0, 20, 0.5), box(0, 0, 20, 0.5)], [pose(100, 100)])]);
    expect(kinds(fs)).toEqual(["bbox_degenerate", "bbox_degenerate"]);
    expect(fs[0].message).toBe("Box 1 is only 20 × 0.5 px");
    expect(runBoxQc([frame([box(0, 0, Number.NaN, 10)])])[0].message).toBe("Box 1 has no size (missing corners)");
  });

  it("3. compares a tracked box with its own track's boxes, not other animals'", () => {
    // Why: a small and a large mouse must not make each other size outliers.
    const small = [0, 1, 2, 3, 4, 5].map((i) => frame([box(0, 0, 20 + (i % 2), 20, { track: "pup" })]));
    const big = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) =>
      frame([box(0, 0, 80 + (i % 2), 80, { track: "dam" })]),
    );
    expect(runBoxQc([...small, ...big])).toEqual([]);
    // Untracked, the same boxes are one group: every small box is "too small".
    const untracked = [...small, ...big].map((f) => ({
      ...f,
      key: seq++,
      boxes: f.boxes.map((b) => ({ ...b, track: null })),
    }));
    expect(runBoxQc(untracked).filter((f) => f.kind === "bbox_size")).toHaveLength(6);
    // A pup box the size of the dam's is flagged, and the message names the track.
    const odd = frame([box(0, 0, 80, 80, { track: "pup" })]);
    const fs = runBoxQc([...small, ...big, odd]);
    expect(fs.map((f) => [f.kind, f.key])).toEqual([["bbox_size", odd.key]]);
    expect(fs[0].message).toMatch(/^Box 1 is 1[56]× the usual area of track "pup"'s boxes in this video$/);
  });

  it("3. compares an untracked box with every box of its category in the video", () => {
    const tracked = [0, 1, 2, 3, 4, 5].map((i) => frame([box(0, 0, 20 + (i % 2), 20, { track: "a" })]));
    const stray = frame([box(0, 0, 80, 80)]);
    const fs = runBoxQc([...tracked, stray]);
    expect(fs.map((f) => [f.kind, f.key])).toEqual([["bbox_size", stray.key]]);
    expect(fs[0].message).toMatch(/the usual box area in this video$/);
  });

  it("4. a duplicate names the other box of the pair", () => {
    const [f] = runBoxQc([frame([box(0, 0, 20, 20), box(0, 0, 20, 21)])]);
    expect(f).toMatchObject({ kind: "bbox_duplicate", boxIdx: 0, otherBoxIdx: 1 });
  });

  it("numbers boxes by their place in lf.bboxes", () => {
    const f = frame([box(0, 0, 20, 0)]);
    f.boxIdx = [3];
    expect(runBoxQc([f])[0]).toMatchObject({ boxIdx: 3, message: "Box 4 is only 20 × 0.0 px" });
  });
});

describe("runLabelQc with drawn boxes", () => {
  const skeleton = new Skeleton({ nodes: ["a", "b", "c"] });
  const video = new Video({ filename: "/v/a.mp4", backendMetadata: { shape: [100, 512, 512, 1] }, openBackend: false });
  const user = (x: number, y: number) => Instance.fromArray(pose(x, y), skeleton);

  it("reads user boxes from lf.bboxes, with their link and lf.bboxes index", () => {
    const inst = user(0, 0);
    const linked = new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10 });
    linked.instance = inst;
    const lf = new LabeledFrame({
      video,
      frameIdx: 4,
      instances: [new PredictedInstance({ points: { a: [0, 0], b: [1, 1], c: [2, 2] }, skeleton, score: 1 }), inst],
      bboxes: [
        // Predicted boxes are skipped but still count toward the index.
        new PredictedBoundingBox({ x1: 300, y1: 300, x2: 400, y2: 400, score: 0.9 }),
        linked,
        new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10.5 }),
        new UserBoundingBox({ x1: 200, y1: 200, x2: 201, y2: 260 }),
      ],
    });
    const labels = new Labels({ labeledFrames: [lf], skeletons: [skeleton], videos: [video] });
    const fs = runLabelQc(labels).filter((f) => BOX_QC_KINDS.has(f.kind));
    expect(fs.map((f) => [f.kind, f.bboxIdx, f.instanceIdx, f.frameIdx])).toEqual([
      ["bbox_degenerate", 3, undefined, 4],
      ["bbox_duplicate", 1, undefined, 4],
      ["bbox_points_outside", 1, undefined, 4],
    ]);
    // Instance 1 = the first USER instance (the prediction is skipped).
    expect(fs[2].message).toBe("1 of 3 points of instance 1 lie outside its box 2");
  });

  it("takes a box's track from the box, else from its linked pose", () => {
    const pup = new Track("pup");
    const frames = [0, 1, 2, 3, 4, 5, 6].map((i) => {
      const inst = user(i * 30, 0);
      inst.track = pup;
      const b = new UserBoundingBox({ x1: i * 30, y1: 0, x2: i * 30 + 20 + (i % 2), y2: 20 });
      b.instance = inst;
      return new LabeledFrame({ video, frameIdx: i, instances: [inst], bboxes: [b] });
    });
    const big = new UserBoundingBox({ x1: 0, y1: 100, x2: 80, y2: 180, track: pup });
    frames.push(new LabeledFrame({ video, frameIdx: 9, bboxes: [big] }));
    const labels = new Labels({ labeledFrames: frames, skeletons: [skeleton], videos: [video] });
    const size = runLabelQc(labels).filter((f) => f.kind === "bbox_size");
    expect(size.map((f) => f.frameIdx)).toEqual([9]);
    expect(size[0].message).toContain('track "pup"');
    // The finding keeps the box itself, so Review can tell when indices shift.
    expect(size[0].bbox).toBe(big);
  });

  it("finds nothing about boxes in a box-only project", () => {
    const frames = [0, 1, 2, 3, 4, 5, 6].map(
      (i) =>
        new LabeledFrame({
          video,
          frameIdx: i,
          bboxes: [
            new UserBoundingBox({ x1: 10 * i, y1: 0, x2: 10 * i + 40, y2: 40 }),
            new UserBoundingBox({ x1: 300, y1: 300, x2: 340, y2: 341 }),
          ],
        }),
    );
    const labels = new Labels({ labeledFrames: frames, skeletons: [skeleton], videos: [video] });
    expect(runLabelQc(labels)).toEqual([]);
  });

  it("passes the box settings through", () => {
    const a = new UserBoundingBox({ x1: 0, y1: 0, x2: 20, y2: 20 });
    const b = new UserBoundingBox({ x1: 0, y1: 0, x2: 20, y2: 26 }); // IoU ≈ 0.77
    const lf = new LabeledFrame({ video, frameIdx: 0, bboxes: [a, b] });
    const labels = new Labels({ labeledFrames: [lf], skeletons: [skeleton], videos: [video] });
    expect(runLabelQc(labels)).toEqual([]);
    expect(runLabelQc(labels, { bboxDuplicateIou: 0.7 }).map((f) => f.kind)).toEqual(["bbox_duplicate"]);
  });
});

describe("box checks in QC settings", () => {
  it("are detectors that start on, and can be switched off", () => {
    for (const k of BOX_QC_KINDS) {
      expect(QC_DETECTOR_IDS).toContain(k);
      expect(DEFAULT_QC_SETTINGS.enabled[k]).toBe(true);
    }
    const f = { kind: "bbox_size" as const, message: "m", video: {} as never, videoIdx: 0, frameIdx: 0, bboxIdx: 0 };
    const off = { ...DEFAULT_QC_SETTINGS, enabled: { ...DEFAULT_QC_SETTINGS.enabled, bbox_size: false } };
    expect(filterQcResults([f], null, DEFAULT_QC_SETTINGS).findings).toHaveLength(1);
    expect(filterQcResults([f], null, off).findings).toHaveLength(0);
  });

  it("only the heuristic box checks are 'possible' errors", () => {
    expect([...BOX_QC_KINDS].filter((k) => SOFT_QC_KINDS.has(k)).sort()).toEqual(["bbox_no_pose", "bbox_size"]);
  });
});

describe("going to a box flag", () => {
  // Why: clicking a box flag must land on its box, which the canvas then selects.
  it("goToQcEntry asks the canvas to select the flagged box when no instance is flagged", async () => {
    const { useAppStore } = await import("@/stores/appStore");
    const { useQcStore, goToQcEntry } = await import("@/stores/qcStore");
    const skeleton = new Skeleton({ nodes: ["a"] });
    const video = new Video({ filename: "/v/b.mp4", backendMetadata: { shape: [10, 64, 64, 1] }, openBackend: false });
    const boxes = [
      new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10 }),
      new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 0 }),
    ];
    const lf = new LabeledFrame({ video, frameIdx: 3, bboxes: boxes });
    const labels = new Labels({ labeledFrames: [lf], skeletons: [skeleton], videos: [video] });
    useAppStore.getState().setLabels(labels, "t.slp");
    goToQcEntry(labels, {
      videoIdx: 0,
      frameIdx: 3,
      rules: [{ kind: "bbox_degenerate", message: "m", video, videoIdx: 0, frameIdx: 3, bboxIdx: 1 }],
      definite: true,
      anomalies: [],
      worst: 0,
      ok: [],
      okBoxes: [],
    });
    expect(useAppStore.getState().frameIdx).toBe(3);
    expect(useQcStore.getState().bboxFocus?.box).toBe(boxes[1]);
  });
});

describe("ignoring and targeting box flags", () => {
  // Why: Review's Ignore / Delete box must act on the flagged box, and an
  // ignored box must stay ignored only while it is unchanged.
  const setup = async () => {
    const { useAppStore } = await import("@/stores/appStore");
    const qcStore = await import("@/stores/qcStore");
    const skeleton = new Skeleton({ nodes: ["a"] });
    const video = new Video({ filename: "/v/c.mp4", backendMetadata: { shape: [10, 64, 64, 1] }, openBackend: false });
    const boxes = [
      new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10 }),
      new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 11 }),
      new UserBoundingBox({ x1: 30, y1: 30, x2: 31, y2: 30 }),
    ];
    const lf = new LabeledFrame({ video, frameIdx: 2, bboxes: boxes });
    const labels = new Labels({ labeledFrames: [lf], skeletons: [skeleton], videos: [video] });
    useAppStore.getState().setLabels(labels, "t.slp");
    const rule = (kind: "bbox_duplicate" | "bbox_degenerate", bboxIdx: number, otherBboxIdx?: number) => ({
      kind,
      message: kind,
      video,
      videoIdx: 0,
      frameIdx: 2,
      bboxIdx,
      bbox: boxes[bboxIdx],
      ...(otherBboxIdx !== undefined && { otherBboxIdx }),
    });
    const findings = [rule("bbox_duplicate", 0, 1), rule("bbox_degenerate", 2)];
    return { useAppStore, ...qcStore, labels, lf, boxes, findings };
  };

  it("buildQcQueue lists boxes marked OK, and hideOkFlags drops their flags", async () => {
    const { buildQcQueue, hideOkFlags, hasOpenFlags, findings } = await setup();
    const [e] = buildQcQueue(findings, null, 0.7, undefined, (_v, _f, b) => b === 2);
    expect(e.okBoxes).toEqual([2]);
    expect(hasOpenFlags(e)).toBe(true);
    expect(hideOkFlags([e])[0].rules.map((r) => r.bboxIdx)).toEqual([0]);
    const [all] = buildQcQueue(findings, null, 0.7, undefined, () => true);
    expect(all.definite).toBe(false);
    expect(hasOpenFlags(all)).toBe(false);
    expect(hideOkFlags([all])).toEqual([]);
  });

  it("a box mark matches the box as it is: resizing it flags it again", async () => {
    const { useQcStore, qcIsBoxOk, labels, boxes } = await setup();
    useQcStore.setState({ dismissed: new Set(), dismissedProject: "p" });
    useQcStore.getState().markBoxOk(0, 2, 2);
    expect(qcIsBoxOk(labels, useQcStore.getState().dismissed)?.(0, 2, 2)).toBe(true);
    expect(qcIsBoxOk(labels, useQcStore.getState().dismissed)?.(0, 2, 0)).toBe(false);
    boxes[2].x2 = 40;
    expect(qcIsBoxOk(labels, useQcStore.getState().dismissed)?.(0, 2, 2)).toBe(false);
    useQcStore.getState().unmarkBoxOk(0, 2, 2);
    boxes[2].x2 = 31;
    expect(qcIsBoxOk(labels, useQcStore.getState().dismissed)?.(0, 2, 2)).toBe(true);
  });

  it("qcTargetBox: the selected flagged box, else the first open one; never a shifted one", async () => {
    const { buildQcQueue, qcTargetBox, findings, lf } = await setup();
    const [e] = buildQcQueue(findings, null, 0.7);
    expect(qcTargetBox(e, lf, null, false)).toBe(0);
    expect(qcTargetBox(e, lf, 2, false)).toBe(2);
    // Box 2 (index 1) has no flag of its own: fall back to the first.
    expect(qcTargetBox(e, lf, 1, false)).toBe(0);
    // With an instance selected, only a selected flagged box counts.
    expect(qcTargetBox(e, lf, null, true)).toBe(null);
    expect(qcTargetBox(e, lf, 2, true)).toBe(2);
    // Box 1 deleted since the run: indices shifted, so no flag here is current.
    lf.bboxes.splice(0, 1);
    expect(qcTargetBox(e, lf, null, false)).toBe(null);
  });

  it("goToQcEntry zooms to a duplicate's pair", async () => {
    const { buildQcQueue, goToQcEntry, useQcStore, labels, boxes, findings } = await setup();
    goToQcEntry(labels, buildQcQueue(findings, null, 0.7)[0]);
    expect(useQcStore.getState().bboxFocus).toEqual({ box: boxes[0], also: boxes[1] });
  });
});
