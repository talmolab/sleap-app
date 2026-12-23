/**
 * A local training queue with a Re-ID run (batch 6): the mouse row's Re-ID
 * model trains first on the mouse's copy and predicts nothing; the mouse
 * row's predictions are then tracked with it before they merge. Mocks copied
 * from multiSkeletonLocalTraining.test.ts (Tauri fs + backend).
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

/** Paths the merge read (it fails on purpose: the test stops at the read). */
const readPaths: string[] = [];
const reidCalls: { predictionsPath: string; embeddingModelDir: string; outputPath: string; device?: string; maxTracks?: number | null }[] = [];
let reidOutcome = true;

vi.mock("@/platform", () => ({
  isTauri: true,
  getPlatform: async () => ({
    readFile: async (path: string) => {
      readPaths.push(path);
      throw new Error("not read in this test");
    },
  }),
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
    return { success: true, outputPath: `/tmp/preds-${inferencePaths.length}.slp`, command: "sleap-nn predict" };
  },
  runReidTracking: async (opts: (typeof reidCalls)[number]) => {
    reidCalls.push(opts);
    return { success: reidOutcome, command: "sleap-nn predict", outputPath: opts.outputPath };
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
  readPaths.length = 0;
  reidCalls.length = 0;
  reidOutcome = true;
  writeError = null;
  trainingOutcome = "succeed";
  runTrainingMock.mockClear();
});

const { makeTwoSkeletonProject } = await import("./multiSkeletonFixture");
const { buildSkeletonTrainingQueue, targetRunsFor } = await import("@/lib/skeletonTrainingQueue");


/** mouse + pellet; the mice tracked "a"/"b". */
function trackedProject() {
  const p = makeTwoSkeletonProject();
  const a = new sio.Track("a");
  const b = new sio.Track("b");
  p.labels.tracks.push(a, b);
  const mice = p.f0.instances.filter((i) => i.skeleton === p.mouse);
  mice[0].track = a;
  mice[1].track = b;
  p.f10.instances.filter((i) => i.skeleton === p.mouse)[0].track = a;
  return p;
}

describe("local queue with a Re-ID run", () => {
  let poseConfig: import("@/stores/trainingStore").TrainingConfig;
  let reidConfig: import("@/stores/trainingStore").TrainingConfig;
  beforeEach(() => {
    const s = useTrainingStore.getState();
    s.setConfig("modelType", "top_down");
    s.addConfigFile(s.parseYamlConfig(profile("baseline_medium_rf.centroid.yaml"), "c.yaml", "centroid")!);
    s.addConfigFile(s.parseYamlConfig(profile("baseline_medium_rf.topdown.yaml"), "ci.yaml", "centered_instance")!);
    poseConfig = useTrainingStore.getState().config;
    reidConfig = {
      ...poseConfig,
      modelType: "embedding",
      configs: [s.parseYamlConfig(profile("baseline.embedding.yaml"), "e.yaml", "config")!],
    };
  });

  const queueFor = (labels: sio.Labels) => {
    const entries = buildSkeletonTrainingQueue(labels, (tag) => ({
      modelType: tag.endsWith(".reid") ? "embedding" : "top_down",
      reid: tag === "mouse",
    })).filter((e) => e.tag !== "pellet");
    return targetRunsFor(entries, (tag) => (tag.endsWith(".reid") ? reidConfig : poseConfig));
  };

  it("trains the Re-ID model first on the mouse copy, then tracks the mouse predictions with it", async () => {
    const { labels } = trackedProject();
    useAppStore.getState().setLabels(labels, "arena.slp", "/data/arena.slp");
    const seen: { labelsPath: string; runName: string; yaml: string; skeletons: string[] }[] = [];
    runTrainingMock.mockImplementation(async (yaml: string, labelsPath: string, runName: string) => {
      const back = await sio.loadSlp(files.get(labelsPath)!, { openVideos: false });
      seen.push({ labelsPath, runName, yaml, skeletons: back.skeletons.map((sk) => sk.name ?? "") });
      return { success: true, command: "", modelPath: `/data/models/${runName}` };
    });
    const runs = queueFor(labels);
    expect(runs.map((r) => r.tag)).toEqual(["mouse.reid", "mouse"]);

    await useTrainingStore.getState().startSkeletonQueue(runs, { inferenceTarget: "video" });

    expect(seen).toHaveLength(3);
    expect(seen[0].runName).toMatch(/^\d{6}_\d{6}\.mouse\.reid\./);
    expect(seen[0].yaml).toMatch(/embedding:/);
    expect(seen[0].skeletons).toEqual(["mouse"]);
    expect(seen[1].runName).toMatch(/\.mouse\.centroid\./);
    // Only the pose run predicts (the Re-ID run has no inference).
    expect(inferencePaths).toEqual([seen[1].labelsPath]);
    // Its predictions are tracked with the Re-ID model, capped at the 2 mice.
    expect(reidCalls).toEqual([
      {
        predictionsPath: "/tmp/preds-1.slp",
        embeddingModelDir: `/data/models/${seen[0].runName}`,
        outputPath: "/tmp/preds-1.reid_tracked.slp",
        device: expect.any(String),
        maxTracks: 2,
      },
    ]);
    // The tracked file is what merges.
    expect(readPaths).toEqual(["/tmp/preds-1.reid_tracked.slp"]);
    const st = useTrainingStore.getState();
    expect(st.skeletonQueue!.runs.map((r) => [r.tag, r.status, r.reidFor ?? null])).toEqual([
      ["mouse.reid", "completed", "mouse"],
      ["mouse", "completed", null],
    ]);
    expect(st.log.some((l) => l.includes("mouse · Re-ID: run 1 of 2"))).toBe(true);
  });

  it("merges untracked when the tracking run fails", async () => {
    const { labels } = trackedProject();
    useAppStore.getState().setLabels(labels, "arena.slp", "/data/arena.slp");
    reidOutcome = false;
    await useTrainingStore.getState().startSkeletonQueue(queueFor(labels), { inferenceTarget: "video" });
    expect(reidCalls).toHaveLength(1);
    expect(readPaths).toEqual(["/tmp/preds-1.slp"]);
    expect(useTrainingStore.getState().log.some((l) => l.includes("Re-ID tracking failed"))).toBe(true);
  });

  it("doesn't track frames that aren't in a row", async () => {
    const { labels } = trackedProject();
    useAppStore.getState().setLabels(labels, "arena.slp", "/data/arena.slp");
    await useTrainingStore.getState().startSkeletonQueue(queueFor(labels), { inferenceTarget: "suggestions" });
    expect(reidCalls).toHaveLength(0);
    expect(readPaths).toEqual(["/tmp/preds-1.slp"]);
    expect(useTrainingStore.getState().log.some((l) => l.includes("Re-ID tracking needs frames in a row"))).toBe(true);
  });

  it("a failed Re-ID run stops the queue before its row", async () => {
    const { labels } = trackedProject();
    useAppStore.getState().setLabels(labels, "arena.slp", "/data/arena.slp");
    runTrainingMock.mockImplementation(async () => ({ success: false, command: "", modelPath: "" }));
    await useTrainingStore.getState().startSkeletonQueue(queueFor(labels), { inferenceTarget: "video" });
    expect(useTrainingStore.getState().skeletonQueue!.runs.map((r) => r.status)).toEqual(["failed", "skipped"]);
    expect(inferencePaths).toHaveLength(0);
  });
});
