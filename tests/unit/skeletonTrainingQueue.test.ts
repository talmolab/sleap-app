/**
 * Multi-skeleton training queue: which skeletons can train with a model type,
 * per-skeleton run names and anchors, and the store's queue driver (one
 * `startTraining` per skeleton, stopping at the first failure / cancel or a
 * Stop Early "Stop the queue"), its results and the Stop Early prompt.
 */
import { describe, it, expect, afterEach } from "../bun-test";
import { PredictedInstance, Track } from "@talmolab/sleap-io.js";
import {
  anchorPartForSkeleton,
  buildSkeletonTrainingQueue,
  modelCountFor,
  moveInOrder,
  orderedEntries,
  skeletonModelLabel,
  skeletonQueueModelGroups,
  skeletonQueueSummary,
  skeletonRunName,
  targetRunsFor,
  stopEarlyNextSkeleton,
  type SkeletonQueueRunStatus,
  type SkeletonQueueState,
} from "@/lib/skeletonTrainingQueue";
import { defaultHyperparams, emptyModelProgress, useTrainingStore } from "@/stores/trainingStore";
import type { ConfigFile, LocalTrainingOptions, ModelProgress, RemoteTrainingOptions } from "@/stores/trainingStore";
import { makeDuplicateSkeletonProject, makeTwoSkeletonProject } from "./multiSkeletonFixture";

describe("buildSkeletonTrainingQueue", () => {
  it("lists each skeleton in use, in project order, with its user-labeled counts", () => {
    const { labels } = makeTwoSkeletonProject();
    const q = buildSkeletonTrainingQueue(labels, "top_down");
    expect(q.map((e) => [e.name, e.tag, e.userInstances, e.userFrames, e.problem])).toEqual([
      ["mouse", "mouse", 3, 2, null],
      ["pellet", "pellet", 2, 2, null],
    ]);
  });

  it("flags a skeleton with no edges for bottom-up, but not the one with edges", () => {
    const { labels } = makeTwoSkeletonProject();
    const q = buildSkeletonTrainingQueue(labels, "bottom_up");
    expect(q[0].problem).toBeNull();
    expect(q[1].problem).toMatch(/edges/);
  });

  it("flags ID models for a skeleton with no tracked instances", () => {
    const { labels, f0, mouse } = makeTwoSkeletonProject();
    const track = new Track("m1");
    labels.tracks.push(track);
    f0.instances.find((i) => i.skeleton === mouse)!.track = track;
    const q = buildSkeletonTrainingQueue(labels, "top_down_id");
    expect(q[0].problem).toBeNull();
    expect(q[1].problem).toMatch(/tracked/);
  });

  it("allows box models per skeleton, unless they read drawn boxes", () => {
    const { labels } = makeTwoSkeletonProject();
    // (Top-Down + ID box crops also needs tracks; this project has none.)
    for (const t of ["bbox", "top_down_bbox"]) {
      const q = buildSkeletonTrainingQueue(labels, (tag) => ({ modelType: tag === "mouse" ? t : "centroid" }));
      expect(q[0].problem).toBeNull();
    }
    const drawn = buildSkeletonTrainingQueue(labels, () => ({ modelType: "bbox", drawnBoxes: true }));
    expect(drawn[0].problem).toMatch(/Drawn boxes/);
  });

  it("each skeleton has its own model type; a 1-node one with a body model gets a warning", () => {
    const { labels } = makeTwoSkeletonProject();
    const own = buildSkeletonTrainingQueue(labels, (tag) => ({ modelType: tag === "mouse" ? "top_down" : "centroid" }));
    expect(own.map((e) => [e.name, e.nodeCount, e.modelType, e.warning])).toEqual([
      ["mouse", 3, "top_down", null],
      ["pellet", 1, "centroid", null],
    ]);
    const same = buildSkeletonTrainingQueue(labels, "top_down");
    expect(same[1].warning).toMatch(/1-node skeleton/);
    expect(same[1].problem).toBeNull();
    // Centroid Only on a skeleton with a body: one point, which inference won't run.
    expect(buildSkeletonTrainingQueue(labels, "centroid")[0].warning).toMatch(/only for 1-node skeletons/);
  });

  it("flags a skeleton that only has predictions", () => {
    const { labels, f0, f10, pellet } = makeTwoSkeletonProject();
    for (const lf of [f0, f10]) {
      lf.instances = lf.instances.filter((i) => i.skeleton !== pellet);
    }
    // Keep the pellet skeleton "in use" through a predicted instance only.
    f0.instances.push(PredictedInstance.empty({ skeleton: pellet }));
    const q = buildSkeletonTrainingQueue(labels, "top_down");
    expect(q.find((e) => e.name === "pellet")?.problem).toMatch(/No user-labeled/);
  });

  it("counts identical duplicate skeletons once", () => {
    const { labels } = makeDuplicateSkeletonProject();
    const q = buildSkeletonTrainingQueue(labels, "top_down");
    expect(q).toHaveLength(1);
    expect(q[0].userInstances).toBe(2);
  });
});

describe("per-skeleton run naming and settings", () => {
  it("puts the skeleton after the timestamp of a default run name", () => {
    expect(skeletonRunName("251214_101010.centroid.n=12", "pellet", false)).toBe(
      "251214_101010.pellet.centroid.n=12",
    );
  });

  it("suffixes a run name the user typed", () => {
    expect(skeletonRunName("my.run", "pellet", true)).toBe("my.run.pellet");
    expect(skeletonRunName("myrun", "mouse", false)).toBe("myrun.mouse");
  });

  it("drops an anchor node the skeleton doesn't have", () => {
    const { mouse, pellet } = makeTwoSkeletonProject();
    expect(anchorPartForSkeleton("body", mouse)).toBe("body");
    expect(anchorPartForSkeleton("body", pellet)).toBeNull();
    expect(anchorPartForSkeleton(null, mouse)).toBeNull();
  });

  it("labels a model with its skeleton", () => {
    expect(skeletonModelLabel({ name: "pellet" }, "Centroid")).toBe("pellet · Centroid");
    expect(skeletonModelLabel(null, "Centroid")).toBe("Centroid");
  });

  it("numbers the runs of the picked skeletons", () => {
    const { labels } = makeTwoSkeletonProject();
    const runs = targetRunsFor(buildSkeletonTrainingQueue(labels, "top_down"));
    expect(runs.map((r) => [r.name, r.index, r.total])).toEqual([
      ["mouse", 0, 2],
      ["pellet", 1, 2],
    ]);
  });
});

describe("startSkeletonQueue", () => {
  type Opts = RemoteTrainingOptions | LocalTrainingOptions | undefined;
  const realStart = useTrainingStore.getState().startTraining;
  afterEach(() => {
    useTrainingStore.setState({ startTraining: realStart });
    useTrainingStore.getState().reset();
  });

  /** Fake startTraining: `outcome(i)` decides how run i ends. */
  function fakeStart(outcome: (i: number) => "completed" | "error" | "declined") {
    const calls: Opts[] = [];
    let n = 0;
    useTrainingStore.setState({
      startTraining: async (opts?: Opts) => {
        calls.push(opts);
        const i = n++;
        const o = outcome(i);
        if (o === "declined") return; // early return: nothing changes
        useTrainingStore.setState({
          status: o,
          startedAt: Date.now() + i + 1,
          modelOutputDirs: o === "completed" ? [`/models/run${i}`] : [],
        });
      },
    });
    return calls;
  }

  const runs = () => targetRunsFor(buildSkeletonTrainingQueue(makeTwoSkeletonProject().labels, "top_down"));

  it("runs every skeleton in order, each predicting for its own target on this computer", async () => {
    const calls = fakeStart(() => "completed");
    await useTrainingStore.getState().startSkeletonQueue(runs(), { inferenceTarget: "suggestions" });
    expect(calls.map((c) => c?.targetRun?.name)).toEqual(["mouse", "pellet"]);
    expect(calls.every((c) => c?.inferenceTarget === "suggestions")).toBe(true);
    expect(useTrainingStore.getState().log.some((l) => l.includes("mouse and pellet predictions are in the project"))).toBe(true);
    const q = useTrainingStore.getState().skeletonQueue!;
    expect(q.runs.map((r) => [r.name, r.status, r.modelDirs])).toEqual([
      ["mouse", "completed", ["/models/run0"]],
      ["pellet", "completed", ["/models/run1"]],
    ]);
  });

  it("a remote queue runs no inference after training", async () => {
    const calls = fakeStart(() => "completed");
    await useTrainingStore
      .getState()
      .startSkeletonQueue(runs(), { remote: true, workerId: "w", labelsSource: "window", inferenceTarget: "suggestions" } as never);
    expect(calls.every((c) => c?.inferenceTarget === "nothing")).toBe(true);
  });

  it("stops at a failed run; later skeletons are not run", async () => {
    const calls = fakeStart((i) => (i === 0 ? "error" : "completed"));
    await useTrainingStore.getState().startSkeletonQueue(runs());
    expect(calls).toHaveLength(1);
    expect(useTrainingStore.getState().skeletonQueue!.runs.map((r) => r.status)).toEqual(["failed", "skipped"]);
  });

  it("a run that never started (declined confirm) ends the queue without reusing the last status", async () => {
    const calls = fakeStart((i) => (i === 0 ? "completed" : "declined"));
    await useTrainingStore.getState().startSkeletonQueue(runs());
    expect(calls).toHaveLength(2);
    expect(useTrainingStore.getState().skeletonQueue!.runs.map((r) => r.status)).toEqual(["completed", "skipped"]);
  });

  it("Stop Early alone stops only the current model: the queue goes on", async () => {
    let n = 0;
    useTrainingStore.setState({
      startTraining: async () => {
        const i = n++;
        await useTrainingStore.getState().stopTraining().catch(() => {});
        useTrainingStore.setState({ status: "completed", startedAt: Date.now() + i + 1, modelOutputDirs: [] });
      },
    });
    await useTrainingStore.getState().startSkeletonQueue(runs());
    expect(n).toBe(2);
    expect(useTrainingStore.getState().skeletonQueue!.runs.map((r) => r.status)).toEqual(["completed", "completed"]);
  });

  it("Stop Early's \"Stop the queue\" finishes the current skeleton and starts no more", async () => {
    let n = 0;
    useTrainingStore.setState({
      startTraining: async () => {
        const i = n++;
        await useTrainingStore.getState().stopTraining({ stopQueue: true }).catch(() => {});
        useTrainingStore.setState({ status: "completed", startedAt: Date.now() + i + 1, modelOutputDirs: [] });
      },
    });
    await useTrainingStore.getState().startSkeletonQueue(runs());
    expect(n).toBe(1);
    expect(useTrainingStore.getState().skeletonQueue!.runs.map((r) => r.status)).toEqual(["completed", "skipped"]);
  });

  it("keeps every skeleton's models and folders for the results", async () => {
    let n = 0;
    useTrainingStore.setState({
      startTraining: async (opts?: Opts) => {
        const i = n++;
        const name = opts?.targetRun?.name ?? "?";
        useTrainingStore.setState({
          status: "completed",
          startedAt: Date.now() + i + 1,
          models: [
            { ...emptyModelProgress(`${name} · Centroid`), status: "completed" },
            { ...emptyModelProgress(`${name} · Centered Instance`), status: "completed" },
          ],
          modelOutputDirs: [`/m/${name}.centroid`, `/m/${name}.ci`],
          pipelineModelDirs: [`/m/${name}.centroid`, `/m/${name}.ci`],
        });
      },
    });
    await useTrainingStore.getState().startSkeletonQueue(runs());
    const st = useTrainingStore.getState();
    // View Metrics and Export see all four models, not the last skeleton's two.
    expect(st.modelOutputDirs).toEqual(["/m/mouse.centroid", "/m/mouse.ci", "/m/pellet.centroid", "/m/pellet.ci"]);
    expect(st.pipelineModelDirs).toHaveLength(4);
    const groups = skeletonQueueModelGroups(st.skeletonQueue!, st.models);
    expect(groups.map((g) => [g.name, g.offset, g.models.map((m) => m.label)])).toEqual([
      ["mouse", 0, ["mouse · Centroid", "mouse · Centered Instance"]],
      ["pellet", 2, ["pellet · Centroid", "pellet · Centered Instance"]],
    ]);
    expect(skeletonQueueSummary(st.skeletonQueue!, st.models)).toBe("4 models for 2 skeletons trained.");
  });

  it("reset clears a finished queue's summary", async () => {
    fakeStart(() => "completed");
    await useTrainingStore.getState().startSkeletonQueue(runs());
    expect(useTrainingStore.getState().skeletonQueue).not.toBeNull();
    useTrainingStore.getState().reset();
    expect(useTrainingStore.getState().skeletonQueue).toBeNull();
  });
});

describe("queue results and the Stop Early prompt", () => {
  const model = (status: ModelProgress["status"]) => ({ ...emptyModelProgress("m"), status });
  const queue = (statuses: SkeletonQueueRunStatus[], current: number): SkeletonQueueState => ({
    current,
    runs: statuses.map((status, i) => ({
      name: ["mouse", "pellet", "food"][i],
      tag: ["mouse", "pellet", "food"][i],
      status,
      modelDirs: [],
      pipelineDirs: [],
      models: status === "completed" ? [model("completed"), model("completed")] : [],
    })),
  });

  it("asks only on a skeleton's last model with another skeleton queued", () => {
    const q = queue(["running", "pending"], 0);
    expect(stopEarlyNextSkeleton(q, 0, 2)).toBeNull(); // centroid: just stop it
    expect(stopEarlyNextSkeleton(q, 1, 2)).toBe("pellet");
    expect(stopEarlyNextSkeleton(queue(["completed", "running"], 1), 1, 2)).toBeNull(); // last skeleton
    expect(stopEarlyNextSkeleton(null, 1, 2)).toBeNull(); // no queue
  });

  it("names the skeletons that didn't train", () => {
    const q = queue(["completed", "skipped", "skipped"], 0);
    expect(skeletonQueueSummary(q, [model("completed"), model("completed")])).toBe(
      "2 models for 1 skeleton trained. pellet and food were not trained.",
    );
  });
});

describe("training order", () => {
  const e = (tag: string, modelType = "top_down") => ({ tag, name: tag, modelType });
  it("sorts by the order, unknown skeletons last in project order", () => {
    expect(orderedEntries([e("a"), e("b"), e("c")], ["c", "a"]).map((x) => x.tag)).toEqual(["c", "a", "b"]);
  });
  it("moves a skeleton up or down, not past the ends", () => {
    expect(moveInOrder(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
    expect(moveInOrder(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
    expect(moveInOrder(["a", "b", "c"], "a", 1)).toEqual(["b", "a", "c"]);
  });
  it("counts models", () => {
    expect(modelCountFor("top_down")).toBe(2);
    expect(modelCountFor("centroid")).toBe(1);
    expect(modelCountFor("single_animal")).toBe(1);
  });
  it("gives each run its own settings when given", () => {
    const entries = buildSkeletonTrainingQueue(makeTwoSkeletonProject().labels, "top_down");
    const cfg = { modelType: "centroid" as const, configs: [], trainingLabelsPath: "", validationLabelsPath: "" };
    const runs = targetRunsFor(entries, (tag) => (tag === "pellet" ? cfg : undefined));
    expect(runs[0].config).toBeUndefined();
    expect(runs[1].config).toBe(cfg);
  });
});

describe("per-skeleton settings", () => {
  afterEach(() => useTrainingStore.getState().reset());
  const entries = [
    { tag: "mouse", name: "mouse", nodeCount: 3 },
    { tag: "pellet", name: "pellet", nodeCount: 1 },
    { tag: "rat", name: "rat", nodeCount: 5 },
  ];
  const cf = (slot: string, runName = ""): ConfigFile => ({
    filename: `${slot}.yaml`,
    content: "",
    modelType: slot,
    slot,
    hyperparams: { ...defaultHyperparams, runName },
    originalHyperparams: { ...defaultHyperparams },
    hasTrainedModel: false,
    checkpointPath: null,
  });

  it("a new 1-node skeleton starts as Centroid Only; others copy the shown skeleton's", () => {
    const s = useTrainingStore.getState();
    s.setConfig("modelType", "top_down");
    s.setConfig("configs", [cf("centroid"), cf("centered_instance")]);
    s.syncSkeletonSettings(entries);
    const st = useTrainingStore.getState();
    expect(st.settingsSkeleton).toBe("mouse");
    expect(st.config.modelType).toBe("top_down");
    expect(st.skeletonSettings.pellet).toEqual({ config: expect.objectContaining({ modelType: "centroid", configs: [] }), startedFrom: null });
    expect(st.skeletonSettings.rat.config.modelType).toBe("top_down");
    expect(st.skeletonSettings.rat.startedFrom).toBe("mouse");
    // A copy: editing the rat's doesn't reach the mouse's.
    expect(st.skeletonSettings.rat.config.configs[0].hyperparams).not.toBe(st.config.configs[0].hyperparams);
    expect(st.skeletonOrder).toEqual(["mouse", "pellet", "rat"]);
  });

  it("switching skeletons swaps the settings; labels files and a typed run name are shared", () => {
    const s = useTrainingStore.getState();
    s.setConfig("modelType", "top_down");
    s.setConfig("configs", [cf("centroid"), cf("centered_instance")]);
    s.syncSkeletonSettings(entries);
    useTrainingStore.getState().patchSkeletonConfig("pellet", {
      ...useTrainingStore.getState().skeletonSettings.pellet.config,
      configs: [cf("centroid")],
    });
    useTrainingStore.getState().updateConfigHyperparams("centroid", { maxEpochs: 7, runName: "exp1" });
    useTrainingStore.getState().showSkeletonSettings("pellet");
    let st = useTrainingStore.getState();
    expect(st.settingsSkeleton).toBe("pellet");
    expect(st.config.modelType).toBe("centroid");
    expect(st.config.configs[0].hyperparams.maxEpochs).not.toBe(7);
    expect(st.config.configs[0].hyperparams.runName).toBe("exp1");
    useTrainingStore.getState().showSkeletonSettings("mouse");
    st = useTrainingStore.getState();
    expect(st.config.modelType).toBe("top_down");
    expect(st.config.configs.find((c) => c.slot === "centroid")!.hyperparams.maxEpochs).toBe(7);
  });

  it("reset forgets the per-skeleton settings", () => {
    useTrainingStore.getState().syncSkeletonSettings(entries);
    useTrainingStore.getState().reset();
    expect(useTrainingStore.getState().skeletonSettings).toEqual({});
    expect(useTrainingStore.getState().settingsSkeleton).toBeNull();
  });
});
