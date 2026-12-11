/**
 * Box models on a sleap-connect worker (Split Policy):
 * - CenterNet / SSD training allowed once the worker reports sleap-nn >= 0.3.5
 *   (`worker.info.sleap_nn_version`), refused with the worker's version and
 *   pinned `sleap-connect[nn]>=0.1.0a0` upgrade command otherwise.
 * - CenterNet / SSD post-training inference allowed when the worker reports
 *   `bbox_inference` OR `track_options_v2`.
 * - `bbox_detr` requires `sleap-nn >= 0.4.0a0` + `backbones` extra.
 * - The labels sent for a "this window" run keep the user's boxes — a box-only
 *   project (boxes, no poses) included — and relink `box.instance` dropped by
 *   `Labels.copy()`. The payload is decoded with the real `loadSlp`, so this
 *   covers the bytes the worker writes to disk, not just the in-memory copy.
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
import { WORKER_ALL_TRACK_OPTIONS_FEATURE } from "@/lib/remoteInferenceSupport";
import { buildRemoteLabelsPayload } from "@/lib/remoteLabelsPayload";
import { markLabelsSavedToSource } from "@/lib/slpFormat";
import type { WorkerClient } from "@/lib/protocolV1/client";
import type { JobResult, JobSpec } from "@/lib/sleapConnect";
import { useConnectStore, type SubmitJobOptions, type JobLogHandler } from "@/stores/connectStore";
import { useAppStore } from "@/stores/appStore";
import { useConfirmStore } from "@/stores/confirmStore";
import { useSleapShareStore } from "@/stores/sleapShareStore";
import { useTrainingStore } from "@/stores/trainingStore";
import { BASELINE_PROFILES } from "@/lib/trainingProfiles";
import { inferModelType } from "@/lib/launcherSpec";

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const MOUNT = "/worker-mounts";
type SubmitCall = { spec: JobSpec; onLog: JobLogHandler; options?: SubmitJobOptions };
let submitCalls: SubmitCall[] = [];
let workerSleapNn: string | Error = "0.3.5";
let workerFeatures: string[] = [];
let workerExtras: { backbones?: boolean } | undefined = undefined;
let fakeWorkerStats: Record<string, { exists: boolean; type?: "file" | "directory" }> = {};

const savedConnectActions = {
  submitJob: useConnectStore.getState().submitJob,
  statWorkerPath: useConnectStore.getState().statWorkerPath,
  clientFor: useConnectStore.getState().clientFor,
  refreshWorkerInfo: useConnectStore.getState().refreshWorkerInfo,
};
const savedConfirm = useConfirmStore.getState().confirm;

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
  it("allows 0.3.5 and newer, pre-releases and dev builds of 0.3.5 and 0.4.0a0 included", () => {
    expect(MIN_SLEAP_NN_BBOX_VERSION).toBe("0.3.5");
    for (const v of ["0.3.5", "v0.3.5", "0.3.5a1", "0.3.5.dev2", "0.3.10", "0.4.0a0", "0.4.0", " 0.3.6 "]) {
      expect(bboxRemoteProblem(v)).toBeNull();
    }
  });

  it("refuses older versions, naming the worker's version and pinned >=0.1.0a0 update command", () => {
    const msg = bboxRemoteProblem("0.3.3")!;
    expect(msg).toContain("sleap-nn 0.3.5 or newer");
    expect(msg).toContain("has sleap-nn 0.3.3");
    expect(msg).toContain('uv tool install "sleap-connect[nn]>=0.1.0a0"');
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
  it("allows a worker advertising bbox_inference OR track_options_v2", () => {
    expect(bboxRemoteInferenceProblem(["output_dir", BBOX_INFERENCE_FEATURE])).toBeNull();
    expect(bboxRemoteInferenceProblem(["shared_folders", WORKER_ALL_TRACK_OPTIONS_FEATURE])).toBeNull();
  });

  it("refuses an older sleap-connect, saying how to update with pinned >=0.1.0a0", () => {
    for (const f of [[], ["output_dir"], null, undefined]) {
      const msg = bboxRemoteInferenceProblem(f)!;
      expect(msg).toContain("can't run inference with box models");
      expect(msg).toContain('uv tool install "sleap-connect[nn]>=0.1.0a0"');
    }
  });
});

describe("launcher model types for box runs (Run again / recent runs)", () => {
  it("maps detector head keys (CenterNet, SSD, DETR) back to the box pipelines", () => {
    expect(inferModelType(["bbox_centernet"])).toBe("bbox");
    expect(inferModelType(["bbox_ssd"])).toBe("bbox");
    expect(inferModelType(["bbox_detr"])).toBe("bbox");
    expect(inferModelType(["bbox_centernet", "centered_instance"])).toBe("top_down_bbox");
    expect(inferModelType(["bbox_ssd", "centered_instance"])).toBe("top_down_bbox");
    expect(inferModelType(["bbox_detr", "centered_instance"])).toBe("top_down_bbox");
    expect(inferModelType(["centroid", "centered_instance"])).toBe("top_down");
  });

  it("the presets' head keys are what a submitted spec carries", () => {
    expect(loadPreset("baseline.bbox_centernet.yaml", "bbox").modelType).toBe("bbox_centernet");
    expect(loadPreset("baseline.bbox_ssd.yaml", "bbox").modelType).toBe("bbox_ssd");
    expect(loadPreset("baseline.bbox_detr.yaml", "bbox").modelType).toBe("bbox_detr");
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
  let fakeLabels: Labels;

  beforeEach(() => {
    submitCalls = [];
    workerSleapNn = "0.3.5";
    workerFeatures = [];
    workerExtras = undefined;
    fakeWorkerStats = { [`${MOUNT}/mice.mp4`]: { exists: true, type: "file" } };
    fakeLabels = boxOnlyLabels(`${MOUNT}/mice.mp4`, { skeleton: true });

    useAppStore.setState({
      labels: fakeLabels,
      projectPath: "/Users/me/project.slp",
      video: null,
      frameIdx: 0,
    });
    useConfirmStore.setState({ confirm: async () => true });
    useConnectStore.setState({
      connectionStatus: "disconnected",
      workerInfo: {},
      workerErrors: {},
      workerMounts: [{ path: MOUNT }],
      pairedWorkers: [{ nodeId: "worker-1", label: "GPU Box", addrs: [], pairedAt: "2024-01-01", pathRules: [] }],
      submitJob: async (spec: JobSpec, onLog: JobLogHandler, options?: SubmitJobOptions): Promise<JobResult> => {
        submitCalls.push({ spec, onLog, options });
        return { jobId: "j0", success: true, modelDir: "/w/models/bbox", labelsPath: "/w/jobs/j0/labels.slp" };
      },
      statWorkerPath: async (path: string) => fakeWorkerStats[path] ?? { exists: false },
      refreshWorkerInfo: async () => {},
      clientFor: async () => {
        if (workerSleapNn instanceof Error) throw workerSleapNn;
        const version = workerSleapNn;
        const extras = workerExtras;
        return {
          workerInfo: async () => ({
            gpuModel: "CPU",
            gpuMemoryMb: 0,
            gpuCount: 0,
            cudaVersion: "N/A",
            sleapNnVersion: version,
            sleapNnExtras: extras,
            busy: false,
            features: workerFeatures,
          }),
        } as unknown as WorkerClient;
      },
    });

    useTrainingStore.getState().reset();
    useTrainingStore.getState().setConfig("modelType", "bbox");
    useTrainingStore.getState().addConfigFile(loadPreset("baseline.bbox_centernet.yaml", "bbox"));
  });

  afterEach(() => {
    useTrainingStore.getState().reset();
    useAppStore.setState(useAppStore.getInitialState());
    useConfirmStore.setState({ confirm: savedConfirm, request: null });
    useConnectStore.setState({
      ...useConnectStore.getInitialState(),
      ...savedConnectActions,
    });
  });

  it("sends a box-only project to a worker on sleap-nn 0.3.5, boxes included", async () => {
    await useTrainingStore.getState().startTraining(opts);

    expect(useTrainingStore.getState().error).toBeNull();
    expect(submitCalls).toHaveLength(1);
    const train = submitCalls[0].spec as unknown as Record<string, unknown>;
    expect(train.model_types).toEqual(["bbox_centernet"]);
    expect(String((train.config_contents as string[])[0])).toContain("bbox_centernet");
    const reloaded = await loadSlp(base64ToBytes(train.labels_content as string), { openVideos: false });
    expect(userBoxes(reloaded)).toEqual(userBoxes(fakeLabels));
    // The fresh worker.info is kept for the panel.
    expect(useConnectStore.getState().workerInfo["worker-1"]?.sleapNnVersion).toBe("0.3.5");
  });

  it("sends the 2.x layout to a worker on sleap-nn 0.4.0a4, and format 3.0 to one on 0.4.0a5", async () => {
    for (const [version, format3] of [["0.4.0a4", false], ["0.4.0a5", true]] as const) {
      submitCalls = [];
      workerSleapNn = version;
      await useTrainingStore.getState().startTraining(opts);
      expect(useTrainingStore.getState().error).toBeNull();
      const train = submitCalls[0].spec as unknown as Record<string, unknown>;
      const sent = await loadSlp(base64ToBytes(train.labels_content as string), { openVideos: false });
      expect((sent.sourceFormatId ?? 0) >= 3).toBe(format3);
    }
  });

  it("uploads a 2.x copy instead of having a 0.4.0a4 worker download a 3.0 package itself", async () => {
    useSleapShareStore.setState({ activeRemoteUrl: "https://slp.sh/zxQpuC/labels.slp", activeRemoteHeaders: null });
    const visibility = [{ index: 0, local: "labels.slp", worker: null, visible: false, embedded: true }];
    workerFeatures = ["labels_url"];
    try {
      for (const [version, direct] of [["0.4.0a4", false], ["0.4.0a5", true]] as const) {
        submitCalls = [];
        workerSleapNn = version;
        useAppStore.setState({ hasChanges: false });
        markLabelsSavedToSource(fakeLabels, { layout: "v3" });
        await useTrainingStore.getState().startTraining({ ...opts, visibility });
        expect(useTrainingStore.getState().error).toBeNull();
        const train = submitCalls[0].spec as unknown as Record<string, unknown>;
        expect(train.labels_url).toBe(direct ? "https://slp.sh/zxQpuC/labels.slp" : undefined);
        if (!direct) {
          const sent = await loadSlp(base64ToBytes(train.labels_content as string), { openVideos: false });
          expect((sent.sourceFormatId ?? 0) >= 3).toBe(false);
        }
      }
    } finally {
      useSleapShareStore.setState({ activeRemoteUrl: null, activeRemoteHeaders: null });
    }
  });

  it("fetches fresh worker.info before evaluating the guard (ignores stale cached 0.3.3)", async () => {
    useConnectStore.setState({
      workerInfo: {
        "worker-1": {
          gpuModel: "CPU",
          gpuMemoryMb: 0,
          gpuCount: 0,
          cudaVersion: "N/A",
          sleapNnVersion: "0.3.3",
          busy: false,
          features: [],
        },
      },
    });
    workerSleapNn = "0.3.5";
    await useTrainingStore.getState().startTraining(opts);

    expect(useTrainingStore.getState().error).toBeNull();
    expect(submitCalls).toHaveLength(1);
    expect(useConnectStore.getState().workerInfo["worker-1"]?.sleapNnVersion).toBe("0.3.5");
  });

  it("sends Top-Down (Box Crops) as detector then centered instance", async () => {
    useTrainingStore.getState().reset();
    useTrainingStore.getState().setConfig("modelType", "top_down_bbox");
    useTrainingStore.getState().addConfigFile(loadPreset("baseline_medium_rf.topdown_bbox.yaml", "centered_instance"));
    useTrainingStore.getState().addConfigFile(loadPreset("baseline.bbox_centernet.yaml", "bbox"));
    const skeleton = fakeLabels.skeletons[0];
    for (const lf of fakeLabels.labeledFrames) {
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

  it("allows post-training inference on a worker with bbox_inference OR track_options_v2", async () => {
    for (const feature of [BBOX_INFERENCE_FEATURE, WORKER_ALL_TRACK_OPTIONS_FEATURE]) {
      submitCalls = [];
      workerFeatures = [feature];
      await useTrainingStore.getState().startTraining({ ...opts, inferenceTarget: "suggestions" });

      expect(useTrainingStore.getState().error ?? "").not.toContain("box models");
      expect(submitCalls.length).toBeGreaterThanOrEqual(1);
      expect(submitCalls[0].spec.type).toBe("train");
    }
  });

  it("refuses bbox_detr on sleap-nn 0.3.5 and on 0.4.0a0 without backbones extra, allows on 0.4.0a0 + backbones", async () => {
    useTrainingStore.getState().reset();
    useTrainingStore.getState().setConfig("modelType", "bbox");
    useTrainingStore.getState().addConfigFile(loadPreset("baseline.bbox_detr.yaml", "bbox"));

    // 0.3.5 worker -> blocked as requiring 0.4.0a0
    workerSleapNn = "0.3.5";
    workerFeatures = [WORKER_ALL_TRACK_OPTIONS_FEATURE];
    await useTrainingStore.getState().startTraining(opts);
    expect(useTrainingStore.getState().status).toBe("error");
    expect(useTrainingStore.getState().error).toContain("0.4.0a0");
    expect(submitCalls).toHaveLength(0);

    // 0.4.0a0 without backbones extra -> blocked
    workerSleapNn = "0.4.0a0";
    workerExtras = { backbones: false };
    await useTrainingStore.getState().startTraining(opts);
    expect(useTrainingStore.getState().status).toBe("error");
    expect(useTrainingStore.getState().error).toContain("pretrained backbones extra");
    expect(submitCalls).toHaveLength(0);

    // 0.4.0a0 with backbones extra -> allowed
    workerExtras = { backbones: true };
    await useTrainingStore.getState().startTraining(opts);
    expect(useTrainingStore.getState().error).toBeNull();
    expect(submitCalls).toHaveLength(1);
    expect((submitCalls[0].spec as unknown as Record<string, unknown>).model_types).toEqual(["bbox_detr"]);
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
    const skeleton = fakeLabels.skeletons[0];
    for (const lf of fakeLabels.labeledFrames) {
      lf.instances.push(Instance.fromNumpy({ pointsData: [[5, 5], [15, 15]], skeleton }));
    }

    await useTrainingStore.getState().startTraining(opts);

    expect(useTrainingStore.getState().error).toBeNull();
    expect(submitCalls).toHaveLength(1);
    expect(useConnectStore.getState().workerInfo["worker-1"]).toBeUndefined();
  });
});
