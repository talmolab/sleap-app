/**
 * Identity with several targets (batch 6): a skeleton row's Re-ID run (a
 * sub-row trained on the row's copy, right before the row's run), the
 * tracking argv its model then runs on the row's predictions, ID models per
 * row, and the Library's Target for both.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import { Track, type Labels } from "@talmolab/sleap-io.js";
import yaml from "js-yaml";
import { makeTwoSkeletonProject } from "./multiSkeletonFixture";
import {
  buildTargetTrainingQueue,
  hasSeveralTargets,
  isReidTag,
  pickTagOf,
  reidTagFor,
  skeletonQueueSummary,
  targetRunsFor,
  withReidRowsUnderTheirRows,
  type SkeletonEntrySettings,
} from "@/lib/skeletonTrainingQueue";
import {
  buildReidTrackArgs,
  reidMaxTracks,
  reidTrackedOutputPath,
  reidTrackingSkipReason,
} from "@/lib/reidTracking";
import { trainingCopyForTarget } from "@/lib/targetTrainingCopy";
import { modelTargetLabel, modelTargetOf } from "@/lib/models/library";
import { queueReidModelDir, reidRunConfig, useTrainingStore } from "@/stores/trainingStore";

/** mouse + pellet, the two mice on frame 0 on tracks "a" and "b", the one on frame 10 on "a". */
function trackedProject() {
  const p = makeTwoSkeletonProject();
  const a = new Track("a");
  const b = new Track("b");
  p.labels.tracks.push(a, b);
  const mice = (lf: (typeof p.labels.labeledFrames)[number]) => lf.instances.filter((i) => i.skeleton === p.mouse);
  const [m0, m1] = mice(p.f0);
  m0.track = a;
  m1.track = b;
  mice(p.f10)[0].track = a;
  return p;
}

const settings =
  (own: Record<string, Partial<SkeletonEntrySettings>> = {}) =>
  (tag: string): SkeletonEntrySettings => ({
    modelType: isReidTag(tag) ? "embedding" : tag === "pellet" ? "centroid" : "top_down",
    ...own[tag],
  });

describe("Re-ID sub-row", () => {
  it("a skeleton row with Re-ID on gets a sub-row of its own, tagged <tag>.reid", () => {
    const { labels } = trackedProject();
    const entries = buildTargetTrainingQueue(labels as Labels, settings({ mouse: { reid: true } }));
    expect(entries.map((e) => [e.tag, e.name, e.modelType, e.reidFor ?? null])).toEqual([
      ["mouse", "mouse", "top_down", null],
      ["mouse.reid", "mouse · Re-ID", "embedding", "mouse"],
      ["pellet", "pellet", "centroid", null],
    ]);
    const sub = entries[1];
    expect(sub.kind).toBe("skeleton");
    expect(sub.skeleton).toBe(entries[0].skeleton);
    expect(sub.pipelineLabel).toBe("Embeddings · Re-ID Embedding");
    expect(sub.problem).toBeNull();
    expect(entries[0].reid).toBe(true);
    expect(pickTagOf(sub)).toBe("mouse");
    expect(reidTagFor("mouse")).toBe("mouse.reid");
  });

  it("is not one more target: one skeleton with a Re-ID run is still one target", () => {
    const { labels, pellet } = trackedProject();
    for (const lf of labels.labeledFrames) lf.instances = lf.instances.filter((i) => i.skeleton !== pellet);
    labels.skeletons.splice(labels.skeletons.indexOf(pellet), 1);
    const entries = buildTargetTrainingQueue(labels, settings({ mouse: { reid: true } }));
    expect(entries.map((e) => e.tag)).toEqual(["mouse", "mouse.reid"]);
    expect(hasSeveralTargets(entries)).toBe(false);
  });

  it("needs tracks unless its objective is self-supervised", () => {
    const { labels } = makeTwoSkeletonProject(); // no tracks
    const [, sub] = buildTargetTrainingQueue(labels, settings({ mouse: { reid: true } }));
    expect(sub.problem).toMatch(/learns from tracks/);
    const [, selfSup] = buildTargetTrainingQueue(
      labels,
      settings({ mouse: { reid: true }, "mouse.reid": { needsTracks: false } }),
    );
    expect(selfSup.problem).toBeNull();
  });

  it("only trains a Re-ID Embedding model", () => {
    const { labels } = trackedProject();
    const [, sub] = buildTargetTrainingQueue(labels, settings({ mouse: { reid: true }, "mouse.reid": { modelType: "top_down" } }));
    expect(sub.problem).toMatch(/Re-ID Embedding model, not Top-Down/);
  });

  it("a row that is itself a Re-ID model gets no sub-row", () => {
    const { labels } = trackedProject();
    const entries = buildTargetTrainingQueue(labels, settings({ mouse: { reid: true, modelType: "embedding" } }));
    expect(entries.map((e) => e.tag)).toEqual(["mouse", "pellet"]);
    expect(entries[0].reid).toBe(false);
  });

  it("an ID model stays the row's own model type, checked for tracks per skeleton", () => {
    const { labels } = trackedProject();
    const entries = buildTargetTrainingQueue(labels, settings({ mouse: { modelType: "top_down_id" }, pellet: { modelType: "top_down_id" } }));
    expect(entries[0].pipelineLabel).toBe("Poses · Top-Down + ID");
    expect(entries[0].problem).toBeNull();
    // The pellet's instances are untracked.
    expect(entries[1].problem).toMatch(/ID models need tracked instances/);
  });

  it("trains on its row's copy: that skeleton's instances, with their tracks", () => {
    const { labels } = trackedProject();
    const [, sub] = buildTargetTrainingQueue(labels, settings({ mouse: { reid: true } }));
    const copy = trainingCopyForTarget(labels, sub);
    expect(copy.skeletons.map((s) => s.name)).toEqual(["mouse"]);
    expect(copy.labeledFrames.flatMap((lf) => lf.instances.map((i) => i.track?.name ?? null))).toEqual(["a", "b", "a"]);
  });
});

describe("queue order", () => {
  it("a Re-ID run trains right before its row, wherever the sub-row is listed", () => {
    const { labels } = trackedProject();
    const entries = buildTargetTrainingQueue(labels, settings({ mouse: { reid: true } }));
    // pellet first, then mouse (the sub-row follows its row in the list).
    const listed = withReidRowsUnderTheirRows([entries[2], entries[0], entries[1]]);
    expect(listed.map((e) => e.tag)).toEqual(["pellet", "mouse", "mouse.reid"]);
    const runs = targetRunsFor(listed);
    expect(runs.map((r) => [r.tag, r.index, r.total, r.reidFor ?? null])).toEqual([
      ["pellet", 0, 3, null],
      ["mouse.reid", 1, 3, "mouse"],
      ["mouse", 2, 3, null],
    ]);
  });

  it("the summary counts targets, not Re-ID runs", () => {
    const run = (tag: string, reidFor?: string) => ({
      name: tag,
      tag,
      ...(reidFor ? { reidFor } : {}),
      status: "completed" as const,
      modelDirs: [`/m/${tag}`],
      pipelineDirs: [],
      models: [{ status: "completed" } as never],
    });
    const queue = { current: 2, runs: [run("pellet"), run("mouse.reid", "mouse"), run("mouse")] };
    expect(skeletonQueueSummary(queue, queue.runs[2].models)).toBe("3 models for 2 skeletons trained.");
    expect(queueReidModelDir(queue, "mouse")).toBe("/m/mouse.reid");
    expect(queueReidModelDir(queue, "pellet")).toBeNull();
    expect(queueReidModelDir({ ...queue, runs: [{ ...queue.runs[1], status: "failed" as const }] }, "mouse")).toBeNull();
  });
});

describe("Re-ID tracking after a row's inference", () => {
  it("tracks only frames in a row", () => {
    expect(reidTrackingSkipReason("video")).toBeNull();
    expect(reidTrackingSkipReason("all_videos")).toBeNull();
    expect(reidTrackingSkipReason({ start: 3, end: 40 })).toBeNull();
    for (const t of ["suggestions", "user_labeled", "frame", "random", "random_video", "predicted"]) {
      expect(reidTrackingSkipReason(t)).toMatch(/frames in a row/);
    }
  });

  it("caps tracks at the most tracks the skeleton's user instances use in one video", () => {
    const { labels, mouse, pellet } = trackedProject();
    expect(reidMaxTracks(labels, mouse)).toBe(2);
    expect(reidMaxTracks(labels, pellet)).toBeNull();
  });

  it("builds the embedding route's argv: lone model on the predictions, tracking, no frame scoping", () => {
    expect(
      buildReidTrackArgs({
        predictionsPath: "/tmp/preds.slp",
        embeddingModelDir: "/p/models/x.mouse.reid.embedding",
        outputPath: "/tmp/preds.reid_tracked.slp",
        device: "cuda",
        maxTracks: 2,
      }),
    ).toEqual([
      "predict",
      "--gui",
      "--data_path",
      "/tmp/preds.slp",
      "--model_paths",
      "/p/models/x.mouse.reid.embedding",
      "--output_path",
      "/tmp/preds.reid_tracked.slp",
      "--tracking",
      "--max_tracks",
      "2",
      "--device",
      "cuda",
    ]);
    const plain = buildReidTrackArgs({ predictionsPath: "a.slp", embeddingModelDir: "m", outputPath: "b.slp", device: "auto", maxTracks: null });
    expect(plain).not.toContain("--max_tracks");
    expect(plain).not.toContain("--device");
    expect(reidTrackedOutputPath("/tmp/out.predictions.slp")).toBe("/tmp/out.predictions.reid_tracked.slp");
  });
});

describe("store: a row's Re-ID run settings", () => {
  beforeEach(() => {
    useTrainingStore.getState().reset();
  });

  it("turning Re-ID on gives the run Re-ID Embedding settings of its own, kept while off", () => {
    const st = useTrainingStore.getState();
    st.syncSkeletonSettings([
      { tag: "mouse", name: "mouse", nodeCount: 3 },
      { tag: "pellet", name: "pellet", nodeCount: 1 },
    ]);
    useTrainingStore.getState().setTargetReid("mouse", true);
    let s = useTrainingStore.getState();
    expect(s.skeletonSettings.mouse.reid).toBe(true);
    expect(s.skeletonSettings["mouse.reid"].config.modelType).toBe("embedding");
    expect(s.skeletonSettings["mouse.reid"].config.configs).toEqual([]);
    // Its sub-row syncs without joining the training order.
    s.syncSkeletonSettings([
      { tag: "mouse", name: "mouse", nodeCount: 3 },
      { tag: "mouse.reid", name: "mouse · Re-ID", nodeCount: 3, reidFor: "mouse" },
      { tag: "pellet", name: "pellet", nodeCount: 1 },
    ]);
    s = useTrainingStore.getState();
    expect(s.skeletonOrder).toEqual(["mouse", "pellet"]);
    expect(s.settingsSkeleton).toBe("mouse");
    const kept = s.skeletonSettings["mouse.reid"];
    s.setTargetReid("mouse", false);
    s.setTargetReid("mouse", true);
    expect(useTrainingStore.getState().skeletonSettings["mouse.reid"]).toBe(kept);
  });

  it("a Re-ID run's settings start from the panel's labels files", () => {
    const from = { ...useTrainingStore.getState().config, trainingLabelsPath: "/x.slp" };
    expect(reidRunConfig(from)).toMatchObject({ modelType: "embedding", configs: [], trainingLabelsPath: "/x.slp" });
  });
});

describe("Library: identity models show their target", () => {
  const cfg = (head: string) => ({
    data_config: { skeletons: [{ name: "mouse", nodes: [{ name: "head" }, { name: "body" }, { name: "tail" }] }] },
    model_config: { head_configs: { [head]: {} } },
  });

  it("a Re-ID model and an ID model are the skeleton's", () => {
    for (const head of ["embedding", "multi_class_topdown", "multi_class_bottomup"]) {
      const target = modelTargetOf(yaml.load(yaml.dump(cfg(head))), head);
      expect(target).toEqual({ kind: "skeleton", name: "mouse", nodeNames: ["head", "body", "tail"] });
      expect(modelTargetLabel({ target })).toBe("mouse");
    }
  });
});
