/**
 * Label QC on a project with several skeletons: the pose scorer fits one
 * model per skeleton (never judging a mouse against pellets), skips 1-node
 * skeletons, keeps `instIdx` = the instance's index among the frame's user
 * instances, and the incomplete-frame check counts each skeleton apart.
 */
import { describe, it, expect } from "../bun-test";
import { LabeledFrame, Labels, Skeleton, Video } from "@talmolab/sleap-io.js";
import {
  qcInstanceNodeNames,
  qcSkeletonGroups,
  scoreLabelsAnomaly,
  scoreLabelsAnomalyAsync,
} from "@/lib/analyze/qc/anomaly";
import { perSkeletonIncomplete } from "@/lib/analyze/labelQcSkeletons";
import { runLabelQc } from "@/lib/analyze/labelQc";
import { useQcStore } from "@/stores/qcStore";
import { makeDuplicateSkeletonProject, makeTwoSkeletonProject, placedInstance } from "./multiSkeletonFixture";

/** Mice (3 nodes), rats (4 nodes) and pellets (1 node) on 12 frames; each frame lists a pellet first. */
function threeSkeletonProject() {
  const mouse = new Skeleton({ nodes: ["head", "body", "tail"], name: "mouse" });
  mouse.addEdge(mouse.nodes[0], mouse.nodes[1]);
  mouse.addEdge(mouse.nodes[1], mouse.nodes[2]);
  const rat = new Skeleton({ nodes: ["nose", "neck", "hip", "tail"], name: "rat" });
  rat.addEdge(rat.nodes[0], rat.nodes[1]);
  rat.addEdge(rat.nodes[1], rat.nodes[2]);
  rat.addEdge(rat.nodes[2], rat.nodes[3]);
  const pellet = new Skeleton({ nodes: ["centroid"], name: "pellet" });
  const video = new Video({ filename: "arena.mp4", backendMetadata: { shape: [100, 480, 640, 3] }, openBackend: false });
  const labels = new Labels({ videos: [video], skeletons: [mouse, rat, pellet] });
  for (let f = 0; f < 12; f++) {
    const lf = new LabeledFrame({ video, frameIdx: f });
    lf.instances.push(
      placedInstance(pellet, [300, 300 + f]),
      placedInstance(mouse, [100 + f, 100]),
      placedInstance(rat, [200 + f, 200]),
    );
    labels.labeledFrames.push(lf);
  }
  return { labels, mouse, rat, pellet, video };
}

describe("qcSkeletonGroups", () => {
  it("one group per skeleton in use, 1-node skeletons skipped", () => {
    const { labels, mouse, rat, pellet } = threeSkeletonProject();
    const g = qcSkeletonGroups(labels);
    expect(g.several).toBe(true);
    expect(g.scored).toEqual([mouse, rat]);
    expect(g.skipped).toEqual([pellet]);
  });

  it("identical duplicate skeletons are one skeleton, scored as before", () => {
    const { labels, a } = makeDuplicateSkeletonProject();
    const g = qcSkeletonGroups(labels);
    expect(g.several).toBe(false);
    expect(g.scored).toEqual([a]);
  });

  it("an unused second skeleton doesn't count; the used one is scored", () => {
    const { labels, mouse, pellet } = makeTwoSkeletonProject();
    for (const lf of labels.labeledFrames) lf.instances = lf.instances.filter((i) => i.skeleton !== mouse);
    const g = qcSkeletonGroups(labels);
    expect(g.several).toBe(false);
    expect(g.scored).toEqual([pellet]);
  });
});

describe("scoreLabelsAnomaly with several skeletons", () => {
  it("scores each multi-node skeleton's instances with its own model, keeping their frame index", () => {
    const { labels } = threeSkeletonProject();
    const r = scoreLabelsAnomaly(labels);
    // Mouse (instIdx 1) and rat (instIdx 2) on every frame; the pellet (instIdx 0) isn't scored.
    expect(r.instances).toHaveLength(24);
    expect(new Set(r.instances.map((a) => a.instIdx))).toEqual(new Set([1, 2]));
    expect(r.instances.slice(0, 2).map((a) => [a.frameIdx, a.instIdx])).toEqual([
      [0, 1],
      [0, 2],
    ]);
    expect(r.skippedSkeletons).toEqual(["pellet"]);
    expect(r.instances.every((a) => Number.isFinite(a.score))).toBe(true);
  });

  it("the async scorer gives the same instances and ends at full progress", async () => {
    const { labels } = threeSkeletonProject();
    const progress: number[] = [];
    const r = await scoreLabelsAnomalyAsync(labels, { onProgress: (p) => progress.push(p) });
    const sync = scoreLabelsAnomaly(labels);
    expect(r.instances.map((a) => [a.frameIdx, a.instIdx, a.score])).toEqual(
      sync.instances.map((a) => [a.frameIdx, a.instIdx, a.score]),
    );
    expect(progress[progress.length - 1]).toBe(1);
    expect(progress.every((p, i) => i === 0 || p >= progress[i - 1] - 1e-9)).toBe(true);
  });

  it("rescore asks the run that scored the instance", () => {
    const { labels } = threeSkeletonProject();
    const r = scoreLabelsAnomaly(labels);
    const rat = labels.labeledFrames[3].instances[2];
    const moved = rat.numpy({ invisibleAsNaN: true }).map(([x, y]) => [x + 500, y - 150]);
    const out = r.rescore!(0, 3, 2, moved);
    expect(out?.instIdx).toBe(2);
    expect(out?.rescored).toBe(true);
    // The pellet wasn't scored: nothing to rescore.
    expect(r.rescore!(0, 3, 0, [[1, 1]])).toBeNull();
  });

  it("names a flagged instance's nodes from its own skeleton", () => {
    const { labels } = threeSkeletonProject();
    expect(qcInstanceNodeNames(labels, { videoIdx: 0, frameIdx: 0, instIdx: 2 })).toEqual(["nose", "neck", "hip", "tail"]);
    expect(qcInstanceNodeNames(labels, { videoIdx: 0, frameIdx: 0, instIdx: 9 }, ["x"])).toEqual(["x"]);
  });

  it("a one-skeleton project scores exactly as before (every user instance)", () => {
    const { labels } = makeDuplicateSkeletonProject();
    const r = scoreLabelsAnomaly(labels);
    expect(r.instances.map((a) => a.instIdx)).toEqual([0, 1]);
    expect(r.skippedSkeletons).toBeUndefined();
  });
});

describe("incomplete frames per skeleton", () => {
  it("a skeleton absent from a frame isn't labeled there: no flag", () => {
    const { labels, mouse, video } = threeSkeletonProject();
    const short = new LabeledFrame({ video, frameIdx: 50 });
    short.instances.push(placedInstance(mouse, [1, 1])); // no rat, no pellet
    labels.labeledFrames.push(short);
    const check = perSkeletonIncomplete(labels.labeledFrames)!;
    expect(check(labels.labeledFrames[0])).toBeNull();
    expect(check(short)).toBeNull();
  });

  it("flags partial counts against the median of the frames that have the skeleton", () => {
    const { labels, mouse, video } = threeSkeletonProject();
    // Two mice on each frame (12 frames), then pellet-only frames that must not lower the median.
    for (const lf of labels.labeledFrames) lf.instances.push(placedInstance(mouse, [400, 40]));
    const pelletOnly = (f: number) => {
      const lf = new LabeledFrame({ video, frameIdx: f });
      lf.instances.push(placedInstance(labels.skeletons[2], [300, 300]));
      return lf;
    };
    for (let f = 20; f < 40; f++) labels.labeledFrames.push(pelletOnly(f));
    const oneMouse = new LabeledFrame({ video, frameIdx: 50 });
    oneMouse.instances.push(placedInstance(mouse, [1, 1]), placedInstance(labels.skeletons[1], [9, 9]));
    labels.labeledFrames.push(oneMouse);
    const check = perSkeletonIncomplete(labels.labeledFrames)!;
    expect(check(labels.labeledFrames[20])).toBeNull();
    // Rat and pellet absent (not labeled here); 1 of ~2 mice is partial.
    expect(check(oneMouse)).toBe("1 mouse instance(s); expected ~2 for this video");
  });

  it("is off with one skeleton (the pooled check applies)", () => {
    const { labels } = makeDuplicateSkeletonProject();
    expect(perSkeletonIncomplete(labels.labeledFrames)).toBeNull();
  });

  it("runLabelQc: mice + pellets, pellet-only frames and pellets aren't flagged; a lone mouse is", () => {
    const mouse = new Skeleton({ nodes: ["head", "body", "tail"], name: "mouse" });
    mouse.addEdge(mouse.nodes[0], mouse.nodes[1]);
    mouse.addEdge(mouse.nodes[1], mouse.nodes[2]);
    const pellet = new Skeleton({ nodes: ["centroid"], name: "pellet" });
    const video = new Video({ filename: "arena.mp4", backendMetadata: { shape: [100, 480, 640, 3] }, openBackend: false });
    const labels = new Labels({ videos: [video], skeletons: [mouse, pellet] });
    const frame = (f: number, mice: number, pellets: number, negative = false) => {
      const lf = new LabeledFrame({ video, frameIdx: f, isNegative: negative });
      for (let m = 0; m < mice; m++) lf.instances.push(placedInstance(mouse, [100 + 50 * m, 100 + f]));
      for (let p = 0; p < pellets; p++) lf.instances.push(placedInstance(pellet, [300, 300 + f]));
      labels.labeledFrames.push(lf);
    };
    for (let f = 0; f < 4; f++) frame(f, 2, 1); // both
    for (let f = 10; f < 18; f++) frame(f, 0, 1); // pellet only (the 8 false alarms)
    for (let f = 20; f < 24; f++) frame(f, 2, 0); // mice only
    frame(30, 1, 1); // a mouse forgotten
    frame(31, 0, 0, true); // negative
    const qc = runLabelQc(labels);
    expect(qc.filter((f) => f.kind === "incomplete_frame").map((f) => [f.frameIdx, f.message])).toEqual([
      [30, "1 mouse instance(s); expected ~2 for this video"],
    ]);
    expect(qc.filter((f) => f.kind === "sparse_instance")).toEqual([]);
  });
});

describe("qcStore on a multi-skeleton project", () => {
  it("runs (no longer refused) and scores the mouse, not the pellet", async () => {
    const { labels } = makeTwoSkeletonProject();
    await useQcStore.getState().run(labels);
    const st = useQcStore.getState();
    expect(st.state).toBe("done");
    // Frame 0: mouse, mouse, pellet; frame 10: mouse, pellet.
    expect(st.anomaly!.instances.map((a) => [a.frameIdx, a.instIdx])).toEqual([
      [0, 0],
      [0, 1],
      [10, 0],
    ]);
    expect(st.anomaly!.skippedSkeletons).toEqual(["pellet"]);
    useQcStore.getState().reset();
  });
});

