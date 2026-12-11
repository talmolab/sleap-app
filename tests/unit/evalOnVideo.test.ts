import { describe, it, expect } from "../bun-test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PoseFrames } from "@/lib/modelOverlay/poseStore";
import { normalizeMetrics } from "@/lib/metrics/loadModelMetrics";
import { Instance, LabeledFrame, Labels, PredictedInstance, Skeleton, Video, loadSlp } from "@talmolab/sleap-io.js";
import {
  frameCoverage,
  projectVideoFor,
  runSplitFiles,
  showOnVideo,
  type RunFileDeps,
  type ShowOnVideoTarget,
} from "@/lib/metrics/evalOnVideo";
import { loadRunFiles } from "@/lib/metrics/runFiles";

// Real sleap-nn run outputs (video path rewritten to /data/session/…): model A
// drops some animals entirely, model B predicts every labeled one.
const RUN_A = join(import.meta.dir, "../fixtures/metrics/eval_model_a");
const RUN_B = join(import.meta.dir, "../fixtures/metrics/eval_model_b");
const metricsOf = (run: string) => normalizeMetrics(JSON.parse(readFileSync(join(run, "metrics.train.0.json"), "utf8")), "train");
const NODES = ["nose", "chin", "rf paw", "lf paw", "rr paw", "lr paw", "tail base"];

const diskDeps: RunFileDeps = {
  loadPath: async (p) => loadSlp(new Uint8Array(readFileSync(p)), { openVideos: false }),
  loadFile: async () => {
    throw new Error("not used");
  },
  exists: async (p) => existsSync(p),
};

const video = (filename: string) => new Video({ filename, openBackend: false });

describe("projectVideoFor", () => {
  const day1 = video("/data/day1/cam.mp4");
  const day2 = video("/data/day2/cam.mp4");
  const solo = video("D:\\videos\\solo.mp4");

  it("takes the exact path first", () => {
    expect(projectVideoFor("/data/day2/cam.mp4", [day1, day2])).toBe(day2);
  });

  it("picks the video sharing the most of the path's end", () => {
    expect(projectVideoFor("/mnt/lab/day2/cam.mp4", [day1, day2])).toBe(day2);
    expect(projectVideoFor("solo.mp4", [day1, solo])).toBe(solo);
    expect(projectVideoFor("E:/other/solo.mp4", [day1, solo])).toBe(solo);
  });

  it("is null when the name is ambiguous or absent", () => {
    expect(projectVideoFor("cam.mp4", [day1, day2])).toBeNull();
    expect(projectVideoFor("/x/other.mp4", [day1, day2])).toBeNull();
  });
});

describe("frame coverage", () => {
  it("counts animals a model missed or added on labeled frames", async () => {
    const a = await loadRunFiles(RUN_A, metricsOf(RUN_A), diskDeps);
    const b = await loadRunFiles(RUN_B, metricsOf(RUN_B), diskDeps);
    if (!a.ok || !b.ok) throw new Error("fixtures should load");
    expect(a.coverage.frames).toBe(73);
    expect(b.coverage.frames).toBe(73);
    expect(a.coverage.missing).toBe(7);
    expect(a.coverage.mismatches).toHaveLength(7);
    expect(a.coverage.mismatches.every((m) => m.labeled === 1 && m.predicted === 0)).toBe(true);
    expect(b.coverage).toMatchObject({ missing: 0, extra: 0, mismatches: [] });
  });

  it("reports extra predictions and sorts the biggest differences first", () => {
    const sk = new Skeleton({ nodes: ["a"], name: "s" });
    const gtV = video("/v.mp4");
    const prV = video("/elsewhere/v.mp4");
    // Like the run files: user instances in the ground truth, predictions in the other.
    const gtLabels = new Labels({ videos: [gtV], skeletons: [sk] });
    const prLabels = new Labels({ videos: [prV], skeletons: [sk] });
    const user = () => Instance.fromArray([[1, 1]], sk);
    const pred = () => PredictedInstance.fromArray([[1, 1]], sk, 1);
    gtLabels.labeledFrames.push(new LabeledFrame({ video: gtV, frameIdx: 1, instances: [user()] }));
    gtLabels.labeledFrames.push(new LabeledFrame({ video: gtV, frameIdx: 2, instances: [user(), user()] }));
    prLabels.labeledFrames.push(new LabeledFrame({ video: prV, frameIdx: 1, instances: [pred(), pred(), pred()] }));
    prLabels.labeledFrames.push(new LabeledFrame({ video: prV, frameIdx: 2, instances: [pred()] }));
    const c = frameCoverage(gtLabels, prLabels);
    expect(c).toMatchObject({ frames: 2, missing: 1, extra: 2 });
    expect(c.mismatches.map((m) => m.frameIdx)).toEqual([1, 2]);
  });

  it("says which file is missing", async () => {
    const r = await loadRunFiles(join(import.meta.dir, "../fixtures/metrics"), metricsOf(RUN_A), diskDeps);
    expect(r).toEqual({ ok: false, reason: "No labels_gt.train.0.slp in the run folder" });
  });
});

describe("showOnVideo", () => {
  function target(labels: Labels | null) {
    const calls = { goTo: [] as [Video, number][], added: [] as { name: string; source: string; video: Video; frames: { size: number; get: (f: number) => unknown } }[] };
    const t: ShowOnVideoTarget = {
      labels,
      nodeNames: NODES,
      goTo: (v, f) => calls.goTo.push([v, f]),
      overlayFrames: (source, v) =>
        (calls.added.find((m) => m.source === source && m.video === v)?.frames as PoseFrames | undefined) ?? null,
      addOverlay: (_l, m) => calls.added.push(m as (typeof calls.added)[number]),
    };
    return { t, calls };
  }
  const project = () =>
    new Labels({ videos: [video("/proj/videos/20260226_04.MP4")], skeletons: [new Skeleton({ nodes: NODES, name: "mouse" })] });

  const runA = { runDir: RUN_A, split: "train", modelName: "model A" };
  const runB = { runDir: RUN_B, split: "train", modelName: "model B" };

  it("opens the frame on the matching project video and draws the run's predictions once", async () => {
    const labels = project();
    const { t, calls } = target(labels);
    const opts = { runs: [runA], metricsVideoPath: "20260226_04.MP4", frameIdx: 2888 };
    const r = await showOnVideo(opts, t, diskDeps);
    expect(r).toEqual({ ok: true, message: "Frame 2888 of 20260226_04.MP4, with model A's predictions." });
    expect(calls.goTo).toEqual([[labels.videos[0], 2888]]);
    expect(calls.added).toHaveLength(1);
    expect(calls.added[0].source).toBe(runSplitFiles(RUN_A, "train").pr);
    expect(calls.added[0].frames.get(2888)).toBeTruthy();

    await showOnVideo({ ...opts, frameIdx: 181 }, t, diskDeps);
    expect(calls.goTo).toHaveLength(2);
    expect(calls.added).toHaveLength(1);
  });

  it("draws every compared model's predictions, once each", async () => {
    const labels = project();
    const { t, calls } = target(labels);
    const opts = { runs: [runB, runA], metricsVideoPath: "20260226_04.MP4", frameIdx: 2888 };
    const r = await showOnVideo(opts, t, diskDeps);
    expect(r).toEqual({ ok: true, message: "Frame 2888 of 20260226_04.MP4, with model B's and model A's predictions." });
    expect(calls.added.map((m) => m.source)).toEqual([runSplitFiles(RUN_B, "train").pr, runSplitFiles(RUN_A, "train").pr]);
    expect(calls.added.every((m) => m.frames.get(2888))).toBe(true);

    // Another frame, either model first: nothing added twice.
    await showOnVideo({ ...opts, runs: [runA, runB], frameIdx: 181 }, t, diskDeps);
    expect(calls.added).toHaveLength(2);
  });

  it("names a compared model that has no prediction on the opened frame", async () => {
    // A frame model A was evaluated on but model B wasn't: B's labels_pr has nothing there.
    const bFrames = new Set((await diskDeps.loadPath(runSplitFiles(RUN_B, "train").pr)).labeledFrames.map((lf) => lf.frameIdx));
    const frame = metricsOf(RUN_A).distance!.frame_idxs.find((f) => !bFrames.has(f))!;
    expect(frame).toBeDefined();
    const labels = project();
    const { t, calls } = target(labels);
    const r = await showOnVideo({ runs: [runA, runB], metricsVideoPath: "20260226_04.MP4", frameIdx: frame }, t, diskDeps);
    expect(r.message).toBe(
      `Frame ${frame} of 20260226_04.MP4, with model A's predictions. model B has no prediction on this frame: its labels_pr only covers the frames it was evaluated on.`,
    );
    // Both are still in the overlay, for the frames they do cover.
    expect(calls.added).toHaveLength(2);
  });

  it("opens the frame for a centroid model and says why its predictions aren't drawn", async () => {
    const labels = project();
    const { t, calls } = target(labels);
    const r = await showOnVideo(
      { runs: [{ ...runA, modelName: "centroid run", centroid: true }], metricsVideoPath: "20260226_04.MP4", frameIdx: 12 },
      t,
      diskDeps,
    );
    expect(r).toEqual({
      ok: true,
      message: "Frame 12 of 20260226_04.MP4. centroid run predicts centroids, which can't be drawn over the poses.",
    });
    expect(calls.goTo).toEqual([[labels.videos[0], 12]]);
    expect(calls.added).toHaveLength(0);
  });

  it("still draws the other models when one can't be shown", async () => {
    const labels = project();
    const { t, calls } = target(labels);
    const r = await showOnVideo(
      { runs: [{ runDir: "/nowhere", split: "val", modelName: "m" }, runA], metricsVideoPath: "20260226_04.MP4", frameIdx: 2888 },
      t,
      diskDeps,
    );
    expect(r).toEqual({
      ok: true,
      message: "Frame 2888 of 20260226_04.MP4, with model A's predictions. labels_pr.val.0.slp isn't in m's run folder, so its predictions can't be shown.",
    });
    expect(calls.goTo).toHaveLength(1);
    expect(calls.added.map((m) => m.source)).toEqual([runSplitFiles(RUN_A, "train").pr]);
  });

  it("explains when there's no project or no matching video", async () => {
    const opts = { runs: [runA], metricsVideoPath: "other.mp4", frameIdx: 1 };
    expect((await showOnVideo(opts, target(null).t, diskDeps)).ok).toBe(false);
    const r = await showOnVideo(opts, target(project()).t, diskDeps);
    expect(r).toEqual({ ok: false, message: "This project has no video matching other.mp4." });
  });
});
