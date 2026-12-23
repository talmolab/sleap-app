/**
 * Local training queue on a mouse + pellet project: each skeleton's run reads
 * its own copy of the project (only that skeleton's instances, written from
 * the window's labels, in the job-copies folder), its run name carries the
 * skeleton, and an anchor node the skeleton lacks is dropped. Mocks copied
 * from format3LocalJobs.test.ts (Tauri fs + backend).
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as sio from "@talmolab/sleap-io.js";
import type { ProcessEvent } from "@/platform/backend";
import type { JobLabelsCopy } from "@/lib/jobLabelsFile";

type RunTrainingArgs = [string, string, string, (e: ProcessEvent) => void, string?];

/** The fake job-copies folder: path → bytes. */
const files = new Map<string, Uint8Array>();
const removed: string[] = [];
let writeError: Error | null = null;
let trainingOutcome: "succeed" | "fail" = "succeed";
const inferencePaths: string[] = [];

const runTrainingMock = vi.fn(async (..._args: RunTrainingArgs) =>
  trainingOutcome === "succeed"
    ? { success: true, command: "", modelPath: "/data/models/run" }
    : { success: false, command: "", modelPath: "" },
);

vi.mock("@/platform", () => ({
  isTauri: true,
  getPlatform: async () => ({}),
  consumeLastBrowserFileHandle: () => null,
}));
vi.mock("@tauri-apps/api/path", () => ({
  tempDir: async () => "/tmp",
  appCacheDir: async () => "/cache",
  appLocalDataDir: async () => "/data-local",
  join: async (...parts: string[]) => parts.join("/"),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ label: "main" }),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: async (path: string, bytes: Uint8Array) => {
    if (writeError) throw writeError;
    files.set(path, bytes);
  },
  remove: async (path: string) => {
    removed.push(path);
    files.delete(path);
  },
  readDir: async (dir: string) =>
    [...files.keys()]
      .filter((p) => p.startsWith(`${dir}/`))
      .map((p) => ({ name: p.split("/").pop(), isFile: true, isDirectory: false })),
  mkdir: async () => {},
  exists: async () => false,
}));
vi.mock("@/platform/backend", () => ({
  // Everything else the stores import from the backend, unused here.
  detectUv: vi.fn(async () => {}),
  listUvTools: vi.fn(async () => {}),
  listPythonInterpreters: vi.fn(async () => {}),
  listDownloadablePythons: vi.fn(async () => {}),
  checkPython: vi.fn(async () => {}),
  installPython: vi.fn(async () => {}),
  detectGpu: vi.fn(async () => {}),
  detectAccelerator: vi.fn(async () => {}),
  detectSleapNnExtras: vi.fn(async () => {}),
  checkSleapNnVersions: vi.fn(async () => {}),
  gpuStats: vi.fn(async () => {}),
  checkWandbAuth: vi.fn(async () => {}),
  installUvTool: vi.fn(async () => {}),
  upgradeUvTool: vi.fn(async () => {}),
  uninstallUvTool: vi.fn(async () => {}),
  updateUv: vi.fn(async () => {}),
  installUv: vi.fn(async () => {}),
  runPythonCommand: vi.fn(async () => {}),
  exportNwb: vi.fn(async () => {}),
  sendTrainingStop: vi.fn(async () => {}),
  spawnOverlayServe: vi.fn(async () => {}),
  killOverlayServe: vi.fn(async () => {}),
  runExport: vi.fn(async () => {}),
  runTraining: runTrainingMock,
  // Local inference: read the job's copy, as the real runInference does when
  // the project file is in format 3.0.
  runInference: async (_cfg: unknown, _projectPath: string | null, _on: unknown, copy?: JobLabelsCopy) => {
    if (copy) inferencePaths.push(await copy.path());
    return { success: true, outputPath: null, command: "sleap-nn predict" };
  },
  cancelCommand: async () => {},
  startZmqRelay: async () => {},
  stopZmqRelay: async () => {},
  startProgressRelay: async () => {},
  stopProgressRelay: async () => {},
  listenTrainingProgress: async () => () => {},
}));
vi.mock("@/lib/notify", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

let useTrainingStore: typeof import("@/stores/trainingStore").useTrainingStore;
let useInferenceStore: typeof import("@/stores/inferenceStore").useInferenceStore;
let useAppStore: typeof import("@/stores/appStore").useAppStore;

const profile = (name: string) =>
  readFileSync(join(import.meta.dir, `../../src/assets/training_profiles/${name}`), "utf8");

beforeAll(async () => {
  ({ useTrainingStore } = await import("@/stores/trainingStore"));
  ({ useInferenceStore } = await import("@/stores/inferenceStore"));
  ({ useAppStore } = await import("@/stores/appStore"));
});

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  useTrainingStore.setState(useTrainingStore.getInitialState());
  useInferenceStore.setState(useInferenceStore.getInitialState());
  files.clear();
  removed.length = 0;
  inferencePaths.length = 0;
  writeError = null;
  trainingOutcome = "succeed";
  runTrainingMock.mockClear();
});

const { makeTwoSkeletonProject } = await import("./multiSkeletonFixture");
const { buildSkeletonTrainingQueue, targetRunsFor } = await import("@/lib/skeletonTrainingQueue");

describe("local skeleton queue", () => {
  beforeEach(() => {
    const s = useTrainingStore.getState();
    s.setConfig("modelType", "top_down");
    s.addConfigFile(s.parseYamlConfig(profile("baseline_medium_rf.centroid.yaml"), "c.yaml", "centroid")!);
    s.addConfigFile(s.parseYamlConfig(profile("baseline_medium_rf.topdown.yaml"), "ci.yaml", "centered_instance")!);
    s.updateConfigHyperparams("centered_instance", { anchorPart: "body" });
  });

  it("trains each skeleton on its own copy, with the skeleton in the run name and labels", async () => {
    const { labels } = makeTwoSkeletonProject();
    labels.videos[0].filename = "/data/arena.mp4";
    useAppStore.getState().setLabels(labels, "arena.slp", "/data/arena.slp");
    // Read each copy when sleap-nn is "started" (it's deleted when the run ends).
    const seen: { labelsPath: string; runName: string; skeletons: string[]; nodes: number[]; yaml: string }[] = [];
    runTrainingMock.mockImplementation(async (yaml: string, labelsPath: string, runName: string) => {
      const back = await sio.loadSlp(files.get(labelsPath)!, { openVideos: false });
      seen.push({
        labelsPath,
        runName,
        yaml,
        skeletons: back.skeletons.map((sk) => sk.name ?? ""),
        nodes: back.labeledFrames.flatMap((lf) => lf.instances.map((i) => i.points.length)),
      });
      return { success: true, command: "", modelPath: `/data/models/${runName}` };
    });

    const runs = targetRunsFor(buildSkeletonTrainingQueue(labels, "top_down"));
    await useTrainingStore.getState().startSkeletonQueue(runs, { inferenceTarget: "suggestions" });

    // Two models (centroid + centered instance) per skeleton.
    expect(seen).toHaveLength(4);
    const mouse = seen.slice(0, 2);
    const pellet = seen.slice(2);
    for (const r of mouse) {
      expect(r.labelsPath).toMatch(/^\/cache\/job-copies\/sleap-job-training-/);
      expect(r.skeletons).toEqual(["mouse"]);
      expect(r.nodes).toEqual([3, 3, 3]);
      expect(r.runName).toMatch(/^\d{6}_\d{6}\.mouse\./);
    }
    for (const r of pellet) {
      expect(r.skeletons).toEqual(["pellet"]);
      expect(r.nodes).toEqual([1, 1]);
      expect(r.runName).toMatch(/^\d{6}_\d{6}\.pellet\./);
    }
    // One copy per skeleton's job, deleted when it ended.
    expect(mouse[0].labelsPath).toBe(mouse[1].labelsPath);
    expect(pellet[0].labelsPath).not.toBe(mouse[0].labelsPath);
    expect(files.size).toBe(0);
    // The mouse keeps its "body" anchor; the pellet has no such node.
    expect(mouse[1].yaml).toMatch(/anchor_part: body/);
    expect(pellet[1].yaml).not.toMatch(/anchor_part: body/);
    // Each skeleton's post-training inference reads that skeleton's own copy.
    expect(inferencePaths).toEqual([mouse[0].labelsPath, pellet[0].labelsPath]);

    const st = useTrainingStore.getState();
    expect(st.status).toBe("completed");
    expect(st.skeletonQueue!.runs.map((r) => r.status)).toEqual(["completed", "completed"]);
    expect(st.models.map((m) => m.label)).toEqual(["pellet · Centroid", "pellet · Centered Instance"]);
  });

  it("each skeleton trains with its own settings: mouse Top-Down, pellet Centroid Only", async () => {
    const { labels } = makeTwoSkeletonProject();
    useAppStore.getState().setLabels(labels, "arena.slp", "/data/arena.slp");
    const runNames: string[] = [];
    runTrainingMock.mockImplementation(async (_yaml: string, _labelsPath: string, runName: string) => {
      runNames.push(runName);
      return { success: true, command: "", modelPath: `/data/models/${runName}` };
    });
    const mouse = useTrainingStore.getState().config;
    const pellet = { ...mouse, modelType: "centroid" as const, configs: mouse.configs.filter((c) => c.slot === "centroid") };
    const entries = buildSkeletonTrainingQueue(labels, (tag) => ({ modelType: tag === "pellet" ? "centroid" : "top_down" }));
    await useTrainingStore.getState().startSkeletonQueue(
      targetRunsFor(entries, (tag) => (tag === "pellet" ? pellet : mouse)),
    );
    expect(runNames).toHaveLength(3);
    expect(runNames[0]).toMatch(/\.mouse\.centroid\./);
    expect(runNames[1]).toMatch(/\.mouse\.centered_instance\./);
    expect(runNames[2]).toMatch(/\.pellet\.centroid\./);
    const st = useTrainingStore.getState();
    expect(st.status).toBe("completed");
    expect(st.modelOutputDirs).toHaveLength(3);
    expect(st.models.map((m) => m.label)).toEqual(["pellet · Centroid"]);
  });

  it("a box row trains a detector on its own copy: its boxes only, its classes fixed", async () => {
    const { labels } = makeTwoSkeletonProject();
    labels.labeledFrames[0].bboxes.push(sio.BoundingBox.fromXywh(10, 10, 20, 20, { category: "pellet" }));
    labels.labeledFrames[1].bboxes.push(sio.BoundingBox.fromXywh(50, 10, 20, 20, { category: "cup" }));
    useAppStore.getState().setLabels(labels, "arena.slp", "/data/arena.slp");
    const seen: { labelsPath: string; runName: string; yaml: string; instances: number; boxes: string[] }[] = [];
    runTrainingMock.mockImplementation(async (yaml: string, labelsPath: string, runName: string) => {
      const back = await sio.loadSlp(files.get(labelsPath)!, { openVideos: false });
      seen.push({
        labelsPath,
        runName,
        yaml,
        instances: back.labeledFrames.reduce((n, lf) => n + lf.instances.length, 0),
        boxes: back.labeledFrames.flatMap((lf) => lf.bboxes.map((b) => b.category)),
      });
      return { success: true, command: "", modelPath: `/data/models/${runName}` };
    });
    const s = useTrainingStore.getState();
    const detector = {
      ...s.config,
      modelType: "bbox" as const,
      configs: [s.parseYamlConfig(profile("baseline.bbox_centernet.yaml"), "d.yaml", "bbox")!],
    };
    const { buildTargetTrainingQueue } = await import("@/lib/skeletonTrainingQueue");
    const entries = buildTargetTrainingQueue(labels, (tag) => ({
      modelType: tag === "boxes" ? "bbox" : "top_down",
      categories: tag === "boxes" ? ["pellet"] : null,
    }));
    const boxRow = entries.filter((e) => e.kind === "boxes");
    await useTrainingStore
      .getState()
      .startSkeletonQueue(targetRunsFor(boxRow, () => detector), { inferenceTarget: "suggestions" });

    expect(seen).toHaveLength(1);
    expect(seen[0].instances).toBe(0);
    expect(seen[0].boxes).toEqual(["pellet"]);
    expect(seen[0].runName).toMatch(/^\d{6}_\d{6}\.boxes\./);
    expect(seen[0].yaml).toMatch(/bbox_source: bboxes/);
    expect(seen[0].yaml).toMatch(/categories:\s*\n\s*- pellet/);
    // Its post-training inference reads its own copy.
    expect(inferencePaths).toEqual([seen[0].labelsPath]);
    const st = useTrainingStore.getState();
    expect(st.status).toBe("completed");
    expect(st.log.some((l) => l.includes("Boxes: target 1 of 1"))).toBe(true);
  });

  it("a failed skeleton stops the queue", async () => {
    const { labels } = makeTwoSkeletonProject();
    useAppStore.getState().setLabels(labels, "arena.slp", "/data/arena.slp");
    runTrainingMock.mockImplementation(async () => ({ success: false, command: "", modelPath: "" }));
    const runs = targetRunsFor(buildSkeletonTrainingQueue(labels, "top_down"));
    await useTrainingStore.getState().startSkeletonQueue(runs);
    expect(useTrainingStore.getState().skeletonQueue!.runs.map((r) => r.status)).toEqual(["failed", "skipped"]);
    expect(runTrainingMock).toHaveBeenCalledTimes(1);
  });
});
