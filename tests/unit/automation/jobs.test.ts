// Why: Run-jobs tools start real training and inference on the user's computer; nothing may run without the user's
// OK in SLEAP, and what runs must be what the confirm showed.
import { describe, it, expect, beforeEach } from "../../bun-test";
import { Video } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useConfirmStore } from "@/stores/confirmStore";
import { useInferenceStore, type InferenceConfig } from "@/stores/inferenceStore";
import { defaultHyperparams, useTrainingStore, withRunMaxEpochs, type ConfigFile } from "@/stores/trainingStore";
import { registry } from "@/automation/tools";
import { askThenRun, jobEnv } from "@/automation/jobTools";
import { setTrainingPanelStart, type TrainingPanelStart } from "@/stores/trainingPanelStart";
import { enabledLevels } from "@/automation/levels";
import type { DiscoveredModel } from "@/lib/modelDiscovery";
import { AutomationError } from "@/automation/errors";
import { loadFixtureWithOneInstance } from "../helpers/automationFixture";

const JOBS = { client: "Codex", levels: enabledLevels({ jobs: true }) };
const json = (r: { content: { type: string; text?: string }[] }) => JSON.parse(r.content.find((c) => c.type === "text")!.text!);
const tick = () => new Promise((r) => setTimeout(r, 0));

async function code(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    return (e as AutomationError).code;
  }
  return null;
}

const model = (name: string, headKey: string, mtimeMs: number): DiscoveredModel => ({
  path: `/p/models/${name}`,
  headKey,
  cropMode: null,
  runName: name,
  mtimeMs,
  checkpointFile: "best.ckpt",
});
const MODELS = [model("c2", "centroid", 3), model("ci2", "centered_instance", 2), model("c1", "centroid", 1), model("bu", "bottomup", 0)];

let started: InferenceConfig[] = [];
let trained = 0;
let stopped: string[] = [];
let runEpochs: (number | undefined)[] = [];
/** The Training panel's Start Training, as the panel publishes it. */
const panel = (over: Partial<TrainingPanelStart> = {}): TrainingPanelStart => ({
  problem: null,
  remote: false,
  start: async (o) => {
    trained++;
    runEpochs.push(o?.maxEpochs);
    useTrainingStore.setState({ status: "running" });
  },
  ...over,
});

beforeEach(() => {
  loadFixtureWithOneInstance();
  useAppStore.setState({ projectPath: "/p/clip.slp", inferenceSettings: { batchSize: 8, target: "video" } as never });
  jobEnv.desktop = () => true;
  jobEnv.findModels = async () => MODELS;
  started = [];
  trained = 0;
  stopped = [];
  runEpochs = [];
  jobEnv.startWaitMs = 200;
  jobEnv.swapWaitMs = 20;
  setTrainingPanelStart(panel());
  useConfirmStore.setState({ request: null });
  useInferenceStore.setState({
    status: "idle",
    startInference: async (c: InferenceConfig) => {
      started.push(c);
      useInferenceStore.setState({ status: "running" });
    },
    cancelInference: async () => void stopped.push("inference"),
  });
  const cfg = (slot: string): ConfigFile =>
    ({ filename: `${slot}.yaml`, content: "", modelType: slot, slot, hyperparams: { ...defaultHyperparams }, originalHyperparams: { ...defaultHyperparams }, hasTrainedModel: false, checkpointPath: null }) as ConfigFile;
  useTrainingStore.setState({
    status: "idle",
    config: { modelType: "top_down", configs: [cfg("centroid"), cfg("centered_instance")], trainingLabelsPath: "", validationLabelsPath: "" },
    startTraining: async () => void trained++,
    stopTraining: async () => void stopped.push("stop"),
    cancelTraining: async () => void stopped.push("cancel"),
  });
});

/** Answer SLEAP's confirm once it shows. */
async function answer(ok: boolean) {
  await tick();
  for (let i = 0; i < 20 && !useConfirmStore.getState().request; i++) await tick();
  const req = useConfirmStore.getState().request;
  useConfirmStore.getState().respond(ok);
  return req;
}

/** Wait until SLEAP's confirm is this one. */
async function answerable(title: string) {
  for (let i = 0; i < 200 && useConfirmStore.getState().request?.title !== title; i++) await new Promise((r) => setTimeout(r, 5));
  expect(useConfirmStore.getState().request?.title).toBe(title);
}

describe("Run jobs", () => {
  it("are hidden and refused while the user has Run jobs off; Look gets list_models and get_jobs", async () => {
    const names = registry.list(enabledLevels({ jobs: false })).map((t) => t.name);
    expect(names).toContain("list_models");
    expect(names).toContain("get_jobs");
    expect(names).not.toContain("start_training");
    expect(await code(() => registry.call("start_training", {}, { levels: enabledLevels({ jobs: false }) }))).toBe("LEVEL_OFF");
  });

  it("list_models and get_jobs report what's there", async () => {
    expect(json(await registry.call("list_models", {})).models.map((m: { model: string }) => m.model)).toEqual(["c2", "ci2", "c1", "bu"]);
    const jobs = json(await registry.call("get_jobs", {}));
    expect(jobs.training).toMatchObject({ job_id: "training", state: "idle", model_type: "top_down" });
    expect(jobs.inference).toMatchObject({ job_id: "inference", state: "idle", progress: null });
  });

  it("start_inference asks first, then runs exactly what it showed", async () => {
    const call = registry.call("start_inference", { target: "suggestions" }, JOBS);
    const req = await answer(true);
    expect(req?.title).toBe("Run inference?");
    // The name is the app's own word for itself.
    expect(req?.message).toContain('An AI agent identifying itself as "Codex" asked for this.');
    expect(req?.message).toContain("c2 (centroid)");
    expect(req?.message).toContain("ci2 (centered_instance)");
    expect(json(await call)).toMatchObject({ status: "started", job_id: "inference", pipeline: "top-down", models: ["c2", "ci2"] });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ pipeline: "top-down", modelPaths: ["/p/models/c2", "/p/models/ci2"], frameRange: "suggestions", videoIndex: "all", batchSize: 8 });
    expect("target" in started[0]).toBe(false);
  });

  it("start_inference infers the pipeline from named models and checks a range", async () => {
    const call = registry.call("start_inference", { models: ["bu"], target: "range", start: 5, end: 9 }, JOBS);
    await answer(true);
    expect(json(await call).pipeline).toBe("bottom-up");
    expect(started[0]).toMatchObject({ frameRange: { start: 5, end: 9 }, videoIndex: 0 });
    useInferenceStore.setState({ status: "idle" });
    expect(await code(() => registry.call("start_inference", { models: ["c2", "bu"], target: "suggestions" }, JOBS))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("start_inference", { models: ["nope"], target: "suggestions" }, JOBS))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("start_inference", { target: "range", start: 9, end: 5 }, JOBS))).toBe("BAD_INPUT");
  });

  it("runs nothing when the user says no", async () => {
    const call = registry.call("start_inference", { target: "suggestions" }, JOBS);
    await answer(false);
    expect(json(await call).status).toBe("declined");
    expect(started).toHaveLength(0);
  });

  // Why: the AI agent's request can't wait forever, but the user's later OK must still start the job.
  it("answers 'waiting' if the user is slow, and still runs on a later OK", async () => {
    let ran = 0;
    const r = await askThenRun({ client: "Zed" }, { message: "go?" }, () => void ran++, 10);
    expect(r).toBe("waiting");
    useConfirmStore.getState().respond(true);
    await tick();
    expect(ran).toBe(1);
  });

  // Why: AI-started training must be the Train button's run (its checks, its post-training inference), and an
  // epoch count the AI asked for is for that run only, never written into the user's saved configs.
  it("start_training runs the panel's Start Training, with max_epochs for this run only", async () => {
    const call = registry.call("start_training", { max_epochs: 7 }, JOBS);
    const req = await answer(true);
    expect(req?.message).toContain("Centroid: ");
    expect(req?.message).toContain("7 epochs");
    expect(req?.message).toContain("this run only");
    expect(json(await call)).toMatchObject({ status: "started", job_id: "training", model_type: "top_down", max_epochs_this_run: 7 });
    expect(trained).toBe(1);
    expect(runEpochs).toEqual([7]);
    expect(useTrainingStore.getState().config.configs.every((c) => c.hyperparams.maxEpochs === defaultHyperparams.maxEpochs)).toBe(true);
    expect(useAppStore.getState().sidebarOpenPanels).toContain("training");
  });

  it("start_training refuses what the Train button would, and remote training", async () => {
    setTrainingPanelStart(panel({ problem: "There are no labeled frames to train on." }));
    const msg = await registry.call("start_training", {}, JOBS).catch((e: AutomationError) => e.message);
    expect(msg).toContain("no labeled frames");
    setTrainingPanelStart(panel({ remote: true }));
    const r = await registry.call("start_training", {}, JOBS).then((x) => json(x), (e: AutomationError) => e.code);
    expect(r).toBe("BAD_INPUT");
    expect(useTrainingStore.getState().config.modelType).toBe("top_down");
    expect(trained).toBe(0);
  });

  // Why: after the user's yes, the job can still back out (SLEAP asks to save first, a check fails);
  // the AI must not be told it started.
  it("answers 'requested' when the job doesn't start after the OK", async () => {
    setTrainingPanelStart(panel({ start: async () => void trained++ }));
    const call = registry.call("start_training", {}, JOBS);
    await answer(true);
    expect(json(await call).status).toBe("requested");
    expect(trained).toBe(1);
  });

  // Why: two questions answered yes would start two jobs, and preparing the second could change what the first asked.
  it("asks about one job at a time, and leaves the first question's settings alone", async () => {
    const { config } = useTrainingStore.getState();
    useTrainingStore.setState({ config: { ...config, configs: [...config.configs, { ...config.configs[0], slot: "config", filename: "config.yaml" }] } });
    const call = registry.call("start_training", {}, JOBS);
    await tick();
    expect(useConfirmStore.getState().request?.message).toContain("top-down");
    expect(await code(() => registry.call("start_training", { model_type: "single_animal" }, JOBS))).toBe("BUSY");
    expect(await code(() => registry.call("start_inference", { target: "suggestions" }, JOBS))).toBe("BUSY");
    expect(useTrainingStore.getState().config.modelType).toBe("top_down");
    expect(useConfirmStore.getState().request?.message).toContain("top-down");
    await answer(true);
    expect(json(await call).status).toBe("started");
    expect([trained, started.length]).toEqual([1, 0]);
    // Answered: the next one may ask.
    const next = registry.call("start_inference", { target: "suggestions" }, JOBS);
    await answer(true);
    expect(json(await next).status).toBe("started");
  });

  it("asks nothing over a question the user is already answering", async () => {
    const theirs = { title: "Delete all predictions?", message: "x" };
    useConfirmStore.setState({ request: theirs });
    expect(await code(() => registry.call("start_inference", { target: "suggestions" }, JOBS))).toBe("BUSY");
    expect(useConfirmStore.getState().request).toBe(theirs);
  });

  // Why: between the user's yes and the job running (SLEAP may ask to save first), the job is already spoken for.
  it("refuses a second start while the first is getting going", async () => {
    let settle = () => {};
    setTrainingPanelStart(panel({ start: () => new Promise((r) => void (trained++, (settle = r))) }));
    const call = registry.call("start_training", {}, JOBS);
    await answer(true);
    expect(json(await call).status).toBe("requested");
    expect(await code(() => registry.call("start_training", {}, JOBS))).toBe("BUSY");
    expect(trained).toBe(1);
    settle(); // it backed out
    await tick();
    setTrainingPanelStart(panel());
    const again = registry.call("start_training", {}, JOBS);
    await answer(true);
    expect(json(await again).status).toBe("started");
  });

  // Why: the job may have started some other way, or its video moved, while the question was up.
  it("checks again after the user's yes", async () => {
    const running = registry.call("start_training", {}, JOBS).catch((e: AutomationError) => e.code);
    await tick();
    useTrainingStore.setState({ status: "running" });
    await answer(true);
    expect(await running).toBe("BUSY");
    expect(trained).toBe(0);

    const labels = useAppStore.getState().labels!;
    const moved = registry.call("start_inference", { target: "video", video: 0 }, JOBS).catch((e: AutomationError) => e.message);
    await tick();
    labels.videos.unshift(new Video({ filename: "other.mp4", openBackend: false }));
    await answer(true);
    expect(await moved).toContain("videos changed");
    expect(started).toHaveLength(0);
  });

  it("stop_job stops early or cancels, after the OK", async () => {
    expect(await code(() => registry.call("stop_job", { job_id: "training" }, JOBS))).toBe("BAD_INPUT");
    useTrainingStore.setState({ status: "running" });
    const call = registry.call("stop_job", { job_id: "training" }, JOBS);
    expect((await answer(true))?.confirmLabel).toBe("Stop early");
    expect(json(await call).status).toBe("stopping");
    useInferenceStore.setState({ status: "running" });
    const c2 = registry.call("stop_job", { job_id: "inference" }, JOBS);
    await answer(true);
    await c2;
    expect(stopped).toEqual(["stop", "inference"]);
  });

  // Why: stopping is what the user may need most; a question about starting something, left unanswered, must not
  // hold it up. It still asks first, and the question it replaces must not count as a yes or a no.
  it("stop_job takes the place of a waiting start question", async () => {
    useTrainingStore.setState({ status: "running" });
    const start = registry.call("start_inference", { target: "suggestions" }, JOBS);
    await answerable("Run inference?");
    const stop = registry.call("stop_job", { job_id: "training" }, JOBS);
    expect(json(await start).status).toBe("withdrawn");
    // Between the two questions nothing is up for a click to land on, and nothing else may ask.
    expect(useConfirmStore.getState().request).toBeNull();
    expect(await code(() => registry.call("start_inference", { target: "suggestions" }, JOBS))).toBe("BUSY");
    await answerable("Stop training early?");
    expect(stopped).toEqual([]);
    expect(await code(() => registry.call("stop_job", { job_id: "training" }, JOBS))).toBe("BUSY");
    expect(await code(() => registry.call("start_inference", { target: "suggestions" }, JOBS))).toBe("BUSY");
    useConfirmStore.getState().respond(true);
    expect(json(await stop).status).toBe("stopping");
    expect(stopped).toEqual(["stop"]);
    expect(started).toHaveLength(0);
    // Both questions are over: the next one may ask.
    const again = registry.call("start_inference", { target: "suggestions" }, JOBS);
    await answer(true);
    expect(json(await again).status).toBe("started");
  });

  // Why: SLEAP shows one confirm at a time; asking over the user's own dialog would cancel it and catch their click.
  it("stop_job refuses while the user has a dialog open", async () => {
    useTrainingStore.setState({ status: "running" });
    const theirs = { title: "Delete all predictions?", message: "x" };
    useConfirmStore.setState({ request: theirs as never });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "alertdialog");
    document.body.appendChild(dialog);
    try {
      expect(await code(() => registry.call("stop_job", { job_id: "training" }, JOBS))).toBe("BUSY");
      expect(useConfirmStore.getState().request).toBe(theirs as never);
      expect(stopped).toEqual([]);
    } finally {
      dialog.remove();
    }
  });

  // Why: a "no" must leave the Training panel as the user had it.
  it("start_training puts the user's model type back when they say no", async () => {
    const { config } = useTrainingStore.getState();
    useTrainingStore.setState({ config: { ...config, configs: [...config.configs, { ...config.configs[0], slot: "config", filename: "config.yaml" }] } });
    const call = registry.call("start_training", { model_type: "single_animal" }, JOBS);
    const req = await answer(false);
    expect(req?.message).toContain("single-animal");
    expect(json(await call).status).toBe("declined");
    expect(useTrainingStore.getState().config.modelType).toBe("top_down");
    expect(trained).toBe(0);
  });

  it("refuses outside the desktop app, before saving, and when already running", async () => {
    useAppStore.setState({ hasChanges: false });
    expect(json(await registry.call("save_project", {}, JOBS)).status).toBe("unchanged");
    useAppStore.setState({ projectPath: null });
    expect(await code(() => registry.call("start_training", {}, JOBS))).toBe("BAD_INPUT");
    useAppStore.setState({ projectPath: "/p/clip.slp" });
    useInferenceStore.setState({ status: "running" });
    expect(await code(() => registry.call("start_inference", { target: "suggestions" }, JOBS))).toBe("BUSY");
    jobEnv.desktop = () => false;
    expect(await code(() => registry.call("list_models", {}))).toBe("BAD_INPUT");
  });
});

describe("max epochs for one run", () => {
  it("sets every model's max epochs on a copy and leaves the saved config alone", () => {
    const saved = useTrainingStore.getState().config;
    const run = withRunMaxEpochs(saved, 3);
    expect(run.configs.every((c) => c.hyperparams.maxEpochs === 3)).toBe(true);
    expect(saved.configs.every((c) => c.hyperparams.maxEpochs === defaultHyperparams.maxEpochs)).toBe(true);
    expect(withRunMaxEpochs(saved, undefined)).toBe(saved);
  });
});

