/**
 * Thin integration: a remote ("window") training queue on a mouse + pellet
 * project. Only the transport (connectStore's submitJob/statWorkerPath) is
 * mocked; the labels payload, run names and queue are the real code.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { loadSlp, type Labels } from "@talmolab/sleap-io.js";
import { useTrainingStore, defaultHyperparams, type ConfigFile } from "@/stores/trainingStore";
import type { JobResult, JobSpec } from "@/lib/sleapConnect";
import type { SubmitJobOptions, JobLogHandler } from "@/stores/connectStore";
import { buildSkeletonTrainingQueue, skeletonRunsFor } from "@/lib/skeletonTrainingQueue";
import { makeTwoSkeletonProject } from "./multiSkeletonFixture";

const MOUNT = "/worker-mounts";
let submitted: JobSpec[] = [];
vi.mock("@/stores/connectStore", () => ({
  useConnectStore: {
    getState: () => ({
      submitJob: async (spec: JobSpec, _onLog: JobLogHandler, _o?: SubmitJobOptions): Promise<JobResult> => {
        submitted.push(spec);
        return { jobId: `j${submitted.length}`, success: true, modelDir: `/w/models/${submitted.length}`, labelsPath: "/w/l.slp" };
      },
      workerMounts: [{ path: MOUNT }],
      statWorkerPath: async (p: string) => (p.startsWith(MOUNT) ? { exists: true, type: "file" } : { exists: false }),
      clientFor: async () => ({}),
    }),
  },
  pathRulesFor: () => [],
}));

let fakeLabels: Labels | null = null;
vi.mock("@/stores/appStore", () => ({
  useAppStore: {
    getState: () => ({ labels: fakeLabels, skeleton: fakeLabels?.skeletons[0] ?? null, projectPath: "/me/arena.slp", video: null, frameIdx: 0 }),
  },
}));
vi.mock("@/stores/confirmStore", () => ({ confirmDialog: async () => true }));

function b64(s: string): Uint8Array {
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function setUp() {
  const project = makeTwoSkeletonProject();
  project.video.filename = `${MOUNT}/arena.mp4`;
  fakeLabels = project.labels;
  useTrainingStore.getState().reset();
  useTrainingStore.getState().setConfig("modelType", "single_animal");
  const cf: ConfigFile = {
    filename: "single.yaml",
    content: "data_config: {}\nmodel_config: {}\ntrainer_config: {}\n",
    modelType: "single_instance",
    slot: "config",
    hyperparams: { ...defaultHyperparams },
    originalHyperparams: { ...defaultHyperparams },
    hasTrainedModel: false,
    checkpointPath: null,
  };
  useTrainingStore.getState().addConfigFile(cf);
  return project;
}

describe("remote training queue, one run per skeleton", () => {
  beforeEach(() => {
    submitted = [];
  });
  afterEach(() => useTrainingStore.getState().reset());

  it("a single run still refuses a multi-skeleton project", async () => {
    setUp();
    await useTrainingStore.getState().startTraining({ remote: true, workerId: "w", labelsSource: "window" });
    expect(submitted).toHaveLength(0);
  });

  it("submits one train job per skeleton, each with only that skeleton's instances and its name in the run", async () => {
    const { labels } = setUp();
    const runs = skeletonRunsFor(buildSkeletonTrainingQueue(labels, "single_animal"));
    await useTrainingStore.getState().startSkeletonQueue(runs, {
      remote: true,
      workerId: "w",
      labelsSource: "window",
      inferenceTarget: "suggestions",
    });

    // Two train jobs, no post-training track job.
    expect(submitted.map((s) => s.type)).toEqual(["train", "train"]);
    const sent = await Promise.all(
      submitted.map(async (s) => {
        const spec = s as Extract<JobSpec, { type: "train" }>;
        const l = await loadSlp(b64(spec.labels_content!), { openVideos: false });
        return {
          skeletons: l.skeletons.map((sk) => sk.name),
          instances: l.labeledFrames.reduce((n, lf) => n + lf.instances.length, 0),
          runName: /run_name: (\S+)/.exec(spec.config_contents[0])?.[1] ?? "",
        };
      }),
    );
    expect(sent[0].skeletons).toEqual(["mouse"]);
    expect(sent[0].instances).toBe(3);
    expect(sent[0].runName).toMatch(/^\d{6}_\d{6}\.mouse\.single_instance\.n=2$/);
    expect(sent[1].skeletons).toEqual(["pellet"]);
    expect(sent[1].instances).toBe(2);
    expect(sent[1].runName).toMatch(/\.pellet\./);

    const st = useTrainingStore.getState();
    expect(st.skeletonQueue!.runs.map((r) => [r.name, r.status])).toEqual([
      ["mouse", "completed"],
      ["pellet", "completed"],
    ]);
    // The monitor says which skeleton the current run is for, and the log
    // keeps both runs.
    expect(st.models[0].label).toMatch(/^pellet · /);
    expect(st.log.some((l) => l.includes("mouse: skeleton 1 of 2"))).toBe(true);
    expect(st.log.some((l) => l.includes("pellet: skeleton 2 of 2"))).toBe(true);
  });

  it("trains each skeleton with its own settings: the pellet as Centroid only", async () => {
    const { labels } = setUp();
    const shared = useTrainingStore.getState().config;
    const pellet = {
      ...shared,
      modelType: "centroid" as const,
      configs: [{ ...shared.configs[0], filename: "c.yaml", modelType: "centroid", slot: "centroid" }],
    };
    const runs = skeletonRunsFor(
      buildSkeletonTrainingQueue(labels, (tag) => ({ modelType: tag === "pellet" ? "centroid" : "single_animal" })),
      (tag) => (tag === "pellet" ? pellet : undefined),
    );
    await useTrainingStore.getState().startSkeletonQueue(runs, { remote: true, workerId: "w", labelsSource: "window" });
    const specs = submitted as Extract<JobSpec, { type: "train" }>[];
    expect(specs.map((s) => s.model_types)).toEqual([["single_instance"], ["centroid"]]);
    expect(/run_name: (\S+)/.exec(specs[1].config_contents[0])?.[1]).toMatch(/\.pellet\.centroid\./);
  });

  it("refuses a worker-side labels file inside a skeleton queue", async () => {
    const { labels } = setUp();
    const runs = skeletonRunsFor(buildSkeletonTrainingQueue(labels, "single_animal"));
    await useTrainingStore.getState().startTraining({
      remote: true,
      workerId: "w",
      labelsSource: "worker-file",
      workerLabelsPath: "/w/other.slp",
      skeletonRun: runs[0],
    });
    expect(submitted).toHaveLength(0);
    expect(useTrainingStore.getState().error).toMatch(/this window's labels/);
  });
});
