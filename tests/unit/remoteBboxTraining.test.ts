/**
 * Box models on a sleap-connect worker: allowed once the worker reports
 * sleap-nn >= 0.3.5 (`worker.info.sleap_nn_version`), refused with the
 * worker's version and how to update it otherwise, and the labels sent for a
 * "this window" run keep the user's boxes — a box-only project (boxes, no
 * poses) included. The payload is decoded with the real `loadSlp`, so this
 * covers the bytes the worker writes to disk, not just the in-memory copy.
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import {
  Instance,
  Labels,
  LabeledFrame,
  PredictedBoundingBox,
  Skeleton,
  UserBoundingBox,
  Video,
  loadSlp,
} from "@talmolab/sleap-io.js";
import {
  BBOX_INFERENCE_FEATURE,
  bboxRemoteInferenceProblem,
  bboxRemoteProblem,
  MIN_SLEAP_NN_BBOX_VERSION,
} from "@/lib/bboxModels";
import { buildRemoteLabelsPayload } from "@/lib/remoteLabelsPayload";
import type { JobResult, JobSpec } from "@/lib/sleapConnect";
import type { SubmitJobOptions, JobLogHandler } from "@/stores/connectStore";
import { vi } from "../bun-test";

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ── A fake connectStore: a worker that reports `workerSleapNn` ──

const MOUNT = "/worker-mounts";
type SubmitCall = { spec: JobSpec; onLog: JobLogHandler; options?: SubmitJobOptions };
let submitCalls: SubmitCall[] = [];
let workerSleapNn: string | Error = "0.3.5";
let workerFeatures: string[] = [];
let fakeWorkerStats: Record<string, { exists: boolean; type?: "file" | "directory" }> = {};
const connectState: Record<string, unknown> = {};
vi.mock("@/stores/connectStore", () => ({
  useConnectStore: {
    getState: () => ({
      ...connectState,
      submitJob: async (spec: JobSpec, onLog: JobLogHandler, options?: SubmitJobOptions): Promise<JobResult> => {
        submitCalls.push({ spec, onLog, options });
        return { jobId: "j0", success: true, modelDir: "/w/models/bbox", labelsPath: "/w/jobs/j0/labels.slp" };
      },
      workerMounts: [{ path: MOUNT }],
      statWorkerPath: async (path: string) => fakeWorkerStats[path] ?? { exists: false },
      pairedWorkers: [{ nodeId: "worker-1", label: "GPU Box", addrs: [], pairedAt: "2024-01-01" }],
      clientFor: async () => {
        if (workerSleapNn instanceof Error) throw workerSleapNn;
        const version = workerSleapNn;
        return {
          workerInfo: async () => ({
            gpuModel: "CPU",
            gpuMemoryMb: 0,
            gpuCount: 0,
            cudaVersion: "N/A",
            sleapNnVersion: version,
            busy: false,
            features: workerFeatures,
          }),
        };
      },
    }),
    setState: (fn: (s: Record<string, unknown>) => Record<string, unknown>) => {
      Object.assign(connectState, fn({ workerInfo: connectState.workerInfo ?? {} }));
    },
  },
  pathRulesFor: () => [],
}));

let fakeLabels: Labels | null = null;
vi.mock("@/stores/appStore", () => ({
  useAppStore: {
    getState: () => ({ labels: fakeLabels, projectPath: "/Users/me/project.slp", video: null, frameIdx: 0 }),
  },
}));
vi.mock("@/stores/confirmStore", () => ({ confirmDialog: async () => true }));

const { useTrainingStore } = await import("@/stores/trainingStore");
const { BASELINE_PROFILES } = await import("@/lib/trainingProfiles");
const { inferModelType } = await import("@/lib/launcherSpec");

function loadPreset(filename: string, slot: string) {
  const p = BASELINE_PROFILES.find((x) => x.filename === filename)!;
  const cf = useTrainingStore.getState().parseYamlConfig(p.content, p.filename, slot);
  if (!cf) throw new Error("parse failed");
  return cf;
}

/** A project with boxes and no poses: one video, three frames of drawn boxes. */
function boxOnlyLabels(videoPath: string, opts: { skeleton: boolean }): Labels {
  const video = new Video({ filename: videoPath, backendMetadata: { shape: [10, 64, 64, 1] }, openBackend: false });
  const frames = [0, 3, 7].map(
    (frameIdx) =>
      new LabeledFrame({
        video,
        frameIdx,
        bboxes: [
          new UserBoundingBox({ x1: 2 + frameIdx, y1: 4, x2: 20 + frameIdx, y2: 30 }),
          new UserBoundingBox({ x1: 30, y1: 30, x2: 50, y2: 60 }),
        ],
      }),
  );
  return new Labels({
    videos: [video],
    skeletons: opts.skeleton ? [new Skeleton({ nodes: ["head", "tail"], edges: [["head", "tail"]] })] : [],
    labeledFrames: frames,
  });
}

function userBoxes(labels: Labels): Array<[number, number, number, number, number]> {
  return labels.labeledFrames.flatMap((lf) =>
    (lf.bboxes ?? [])
      .filter((b) => !b.isPredicted)
      .map((b) => [lf.frameIdx, b.x1, b.y1, b.x2, b.y2] as [number, number, number, number, number]),
  );
}

describe("bboxRemoteProblem", () => {
  it("allows 0.3.5 and newer, pre-releases and dev builds of 0.3.5 included", () => {
    expect(MIN_SLEAP_NN_BBOX_VERSION).toBe("0.3.5");
    for (const v of ["0.3.5", "v0.3.5", "0.3.5a1", "0.3.5.dev2", "0.3.10", "0.4.0", " 0.3.6 "]) {
      expect(bboxRemoteProblem(v)).toBeNull();
    }
  });

  it("refuses older versions, naming the worker's version and how to update it", () => {
    const msg = bboxRemoteProblem("0.3.3")!;
    expect(msg).toContain("sleap-nn 0.3.5 or newer");
    expect(msg).toContain("has sleap-nn 0.3.3");
    expect(msg).toContain('uv tool install "sleap-connect[nn]"');
    expect(msg).toContain("uv tool upgrade sleap-nn");
    expect(msg).toContain("restart the worker");
    expect(bboxRemoteProblem("0.2.9")).toContain("0.2.9");
  });

  it("refuses an unknown version", () => {
    for (const v of ["unknown", "", null, undefined]) {
      expect(bboxRemoteProblem(v)).toContain("didn't report its sleap-nn version");
    }
  });
});

describe("bboxRemoteInferenceProblem", () => {
  it("allows a worker that runs box models' inference with predict", () => {
    expect(bboxRemoteInferenceProblem(["output_dir", BBOX_INFERENCE_FEATURE])).toBeNull();
  });

  it("refuses an older sleap-connect, saying how to update it", () => {
    for (const f of [[], ["output_dir"], null, undefined]) {
      const msg = bboxRemoteInferenceProblem(f)!;
      expect(msg).toContain("can't run inference with box models");
      expect(msg).toContain('uv tool install "sleap-connect[nn]"');
    }
  });
});

describe("launcher model types for box runs (Run again / recent runs)", () => {
  it("maps detector head keys back to the box pipelines", () => {
    expect(inferModelType(["bbox_centernet"])).toBe("bbox");
    expect(inferModelType(["bbox_ssd"])).toBe("bbox");
    expect(inferModelType(["bbox_centernet", "centered_instance"])).toBe("top_down_bbox");
    expect(inferModelType(["bbox_ssd", "centered_instance"])).toBe("top_down_bbox");
    expect(inferModelType(["centroid", "centered_instance"])).toBe("top_down");
  });

  it("the presets' head keys are what a submitted spec carries", () => {
    expect(loadPreset("baseline.bbox_centernet.yaml", "bbox").modelType).toBe("bbox_centernet");
    expect(loadPreset("baseline.bbox_ssd.yaml", "bbox").modelType).toBe("bbox_ssd");
    expect(loadPreset("baseline_medium_rf.topdown_bbox.yaml", "centered_instance").modelType).toBe("centered_instance");
  });
});

describe("buildRemoteLabelsPayload keeps user boxes", () => {
  for (const skeleton of [true, false]) {
    it(`box-only project (${skeleton ? "a skeleton" : "no skeleton"}, no poses), video visible to the worker`, async () => {
      const labels = boxOnlyLabels("/Users/me/mice.mp4", { skeleton });
      const payload = await buildRemoteLabelsPayload(
        labels,
        [{ index: 0, local: "/Users/me/mice.mp4", worker: `${MOUNT}/mice.mp4`, visible: true }],
        { embedFramesToPredict: false },
      );
      const reloaded = await loadSlp(base64ToBytes(payload.labelsContent), { openVideos: false });
      expect(reloaded.videos[0].filename).toBe(`${MOUNT}/mice.mp4`);
      expect(reloaded.labeledFrames.map((lf) => lf.frameIdx).sort((a, b) => a - b)).toEqual([0, 3, 7]);
      expect(reloaded.labeledFrames.every((lf) => lf.instances.length === 0)).toBe(true);
      expect(userBoxes(reloaded)).toEqual(userBoxes(labels));
    });
  }

  it("a hidden video with no pixels to embed still sends the boxes", async () => {
    const labels = boxOnlyLabels("/Users/me/mice.mp4", { skeleton: true });
    const payload = await buildRemoteLabelsPayload(
      labels,
      [{ index: 0, local: "/Users/me/mice.mp4", worker: null, visible: false }],
      { embedFramesToPredict: false },
    );
    expect(payload.unavailableVideos).toEqual([0]);
    const reloaded = await loadSlp(base64ToBytes(payload.labelsContent), { openVideos: false });
    expect(userBoxes(reloaded)).toEqual(userBoxes(labels));
  });

  it("keeps boxes beside poses, linked boxes and predicted boxes too", async () => {
    const skeleton = new Skeleton({ nodes: ["head", "tail"], edges: [["head", "tail"]] });
    const video = new Video({ filename: "/Users/me/mice.mp4", backendMetadata: { shape: [10, 64, 64, 1] }, openBackend: false });
    const inst = Instance.fromNumpy({ pointsData: [[5, 5], [15, 15]], skeleton });
    const linked = new UserBoundingBox({ x1: 1, y1: 1, x2: 19, y2: 19, instance: inst });
    const predicted = new PredictedBoundingBox({ x1: 40, y1: 40, x2: 60, y2: 60, score: 0.8 });
    const labels = new Labels({
      videos: [video],
      skeletons: [skeleton],
      labeledFrames: [new LabeledFrame({ video, frameIdx: 2, instances: [inst], bboxes: [linked, predicted] })],
    });
    const payload = await buildRemoteLabelsPayload(
      labels,
      [{ index: 0, local: "/Users/me/mice.mp4", worker: `${MOUNT}/mice.mp4`, visible: true }],
      { embedFramesToPredict: false },
    );
    const reloaded = await loadSlp(base64ToBytes(payload.labelsContent), { openVideos: false });
    const lf = reloaded.labeledFrames[0];
    expect(lf.instances).toHaveLength(1);
    const user = lf.bboxes.filter((b) => !b.isPredicted);
    expect(user.map((b) => [b.x1, b.y1, b.x2, b.y2])).toEqual([[1, 1, 19, 19]]);
    expect(user[0].instance).toBe(lf.instances[0]);
    expect(lf.bboxes.filter((b) => b.isPredicted)).toHaveLength(1);
  });
});

describe("startTraining (remote) with a box model", () => {
  const opts = { remote: true as const, workerId: "worker-1", labelsSource: "window" as const, inferenceTarget: "nothing" };

  beforeEach(() => {
    submitCalls = [];
    workerSleapNn = "0.3.5";
    workerFeatures = [];
    for (const k of Object.keys(connectState)) delete connectState[k];
    fakeWorkerStats = { [`${MOUNT}/mice.mp4`]: { exists: true, type: "file" } };
    fakeLabels = boxOnlyLabels(`${MOUNT}/mice.mp4`, { skeleton: true });
    useTrainingStore.getState().reset();
    useTrainingStore.getState().setConfig("modelType", "bbox");
    useTrainingStore.getState().addConfigFile(loadPreset("baseline.bbox_centernet.yaml", "bbox"));
  });
  afterEach(() => {
    useTrainingStore.getState().reset();
  });

  it("sends a box-only project to a worker on sleap-nn 0.3.5, boxes included", async () => {
    await useTrainingStore.getState().startTraining(opts);

    expect(useTrainingStore.getState().error).toBeNull();
    expect(submitCalls).toHaveLength(1);
    const train = submitCalls[0].spec as unknown as Record<string, unknown>;
    expect(train.model_types).toEqual(["bbox_centernet"]);
    expect(String((train.config_contents as string[])[0])).toContain("bbox_centernet");
    const reloaded = await loadSlp(base64ToBytes(train.labels_content as string), { openVideos: false });
    expect(userBoxes(reloaded)).toEqual(userBoxes(fakeLabels!));
    // The fresh worker.info is kept for the panel.
    expect((connectState.workerInfo as Record<string, { sleapNnVersion: string }>)["worker-1"].sleapNnVersion).toBe("0.3.5");
  });

  it("sends Top-Down (Box Crops) as detector then centered instance", async () => {
    useTrainingStore.getState().reset();
    useTrainingStore.getState().setConfig("modelType", "top_down_bbox");
    useTrainingStore.getState().addConfigFile(loadPreset("baseline_medium_rf.topdown_bbox.yaml", "centered_instance"));
    useTrainingStore.getState().addConfigFile(loadPreset("baseline.bbox_centernet.yaml", "bbox"));
    const skeleton = fakeLabels!.skeletons[0];
    for (const lf of fakeLabels!.labeledFrames) {
      lf.instances.push(Instance.fromNumpy({ pointsData: [[5, 5], [15, 15]], skeleton }));
    }

    await useTrainingStore.getState().startTraining(opts);

    expect(useTrainingStore.getState().error).toBeNull();
    expect(submitCalls).toHaveLength(1);
    expect((submitCalls[0].spec as unknown as Record<string, unknown>).model_types).toEqual([
      "bbox_centernet",
      "centered_instance",
    ]);
  });

  it("refuses a worker on an older sleap-nn before uploading anything", async () => {
    workerSleapNn = "0.3.3";
    await useTrainingStore.getState().startTraining(opts);

    const st = useTrainingStore.getState();
    expect(st.status).toBe("error");
    expect(st.error).toContain("has sleap-nn 0.3.3");
    expect(st.error).toContain("restart the worker");
    expect(submitCalls).toHaveLength(0);
  });

  it("refuses post-training inference on a worker that would run it with `track`", async () => {
    await useTrainingStore.getState().startTraining({ ...opts, inferenceTarget: "suggestions" });

    const st = useTrainingStore.getState();
    expect(st.status).toBe("error");
    expect(st.error).toContain("can't run inference with box models");
    expect(submitCalls).toHaveLength(0);
  });

  it("allows post-training inference on a worker with bbox_inference", async () => {
    workerFeatures = [BBOX_INFERENCE_FEATURE];
    await useTrainingStore.getState().startTraining({ ...opts, inferenceTarget: "suggestions" });

    expect(useTrainingStore.getState().error ?? "").not.toContain("box models");
    expect(submitCalls.length).toBeGreaterThanOrEqual(1);
    expect(submitCalls[0].spec.type).toBe("train");
  });

  it("refuses when the worker can't be asked", async () => {
    workerSleapNn = new Error("Not connected to worker");
    await useTrainingStore.getState().startTraining(opts);

    const st = useTrainingStore.getState();
    expect(st.status).toBe("error");
    expect(st.error).toBe("Couldn't ask the worker which sleap-nn it has: Not connected to worker");
    expect(submitCalls).toHaveLength(0);
  });

  it("doesn't ask the worker for a keypoint model", async () => {
    workerSleapNn = "0.3.3";
    useTrainingStore.getState().reset();
    useTrainingStore.getState().setConfig("modelType", "top_down");
    useTrainingStore.getState().addConfigFile(loadPreset("baseline_medium_rf.centroid.yaml", "centroid"));
    useTrainingStore.getState().addConfigFile(loadPreset("baseline_medium_rf.topdown.yaml", "centered_instance"));
    const skeleton = fakeLabels!.skeletons[0];
    for (const lf of fakeLabels!.labeledFrames) {
      lf.instances.push(Instance.fromNumpy({ pointsData: [[5, 5], [15, 15]], skeleton }));
    }

    await useTrainingStore.getState().startTraining(opts);

    expect(useTrainingStore.getState().error).toBeNull();
    expect(submitCalls).toHaveLength(1);
    expect(connectState.workerInfo).toBeUndefined();
  });
});
