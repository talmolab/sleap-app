/**
 * Run-jobs tools (off until the user turns on "Run jobs"): train and predict
 * on THIS computer, stop a job, save the project. SLEAP asks the user in the
 * app before every one, showing what will run; nothing runs without their OK,
 * and only one such question is up at a time. A request to stop a job doesn't
 * wait its turn: it takes another AI question's place.
 * Desktop only (local sleap-nn). Plus two Look tools: list_models, get_jobs.
 *
 * One training and one inference run at a time, so their job ids are simply
 * "training" and "inference".
 */
import { trainingPanelStart } from "@/stores/trainingPanelStart";
import { useAppStore } from "@/stores/appStore";
import { confirmDialog, useConfirmStore, type ConfirmRequest } from "@/stores/confirmStore";
import { useInferenceStore, type InferenceConfig, type PipelineType } from "@/stores/inferenceStore";
import { getConfigSlots, getSlotLabel, useTrainingStore, type ModelType } from "@/stores/trainingStore";
import { INFERENCE_DEFAULTS } from "@/lib/inferenceDefaults";
import { sanitizeSavedInferenceSettings } from "@/lib/inferenceSettings";
import { findTrainedModels, PIPELINE_HEADS, pickModelsForPipeline, pipelineModelsProblem, type DiscoveredModel } from "@/lib/modelDiscovery";
import { headTypeMatches } from "@/lib/bboxModels";
import { toast } from "@/lib/notify";
import { isTauri } from "@/lib/platform";
import { identifiedAs } from "./clients";
import { AutomationError } from "./errors";
import { requireIdleView } from "./navigateTools";
import { requireLabels } from "./qcFlags";
import { textResult, type Tool, type ToolAnnotations, type ToolContext } from "./registry";

/** How long a call waits for the user's OK before answering "waiting" (the bridge gives up at 60 s). */
export const JOB_CONFIRM_WAIT_MS = 40_000;

const JOB: Omit<ToolAnnotations, "title"> = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/** What the job tools need from the machine (swapped in tests). */
export const jobEnv = {
  desktop: (): boolean => isTauri,
  findModels: (dir: string): Promise<DiscoveredModel[]> => findTrainedModels(dir),
  /** How long after the user's yes a job has to show it's running before we say "requested". */
  startWaitMs: 4000,
  /** How long the screen stays clear when a stop question takes another's place, so a click meant for that one can't land on it. */
  swapWaitMs: 700,
};

function requireDesktop(): void {
  if (!jobEnv.desktop()) throw new AutomationError("BAD_INPUT", "Jobs run only in the SLEAP desktop app.");
}

/** The open project's folder (where `models/` lives), or an error saying to save it first. */
function projectDir(): string {
  const path = useAppStore.getState().projectPath;
  if (!path) throw new AutomationError("BAD_INPUT", "The project hasn't been saved to a file yet. Ask the user to save it (File ▸ Save) first.");
  return path.replace(/[/\\][^/\\]*$/, "");
}

const runName = (m: DiscoveredModel) => m.path.split(/[/\\]/).pop() ?? m.path;

/**
 * The job question being prepared, on screen, or starting its job. One at a
 * time: a second could change what the first one asked about (start_training
 * switches the Training panel), or start its job alongside it.
 */
let asking: symbol | null = null;

/** A question about stopping a job, the same way (but it needn't wait for `asking`). */
let askingToStop = false;

/** The other question on screen, which a stop question may take the place of. */
let onScreen: { request: ConfirmRequest; withdrawn: boolean } | null = null;

/** Take the one question; returns how to give it back. Throws BUSY if it's taken. */
function takeQuestion(): () => void {
  if (asking || askingToStop) {
    throw new AutomationError("BUSY", "SLEAP is already asking the user about a job, or starting it. Wait for their answer (get_jobs), then try again.");
  }
  const mine = (asking = Symbol("job question"));
  return () => {
    if (asking === mine) asking = null;
  };
}

function takeStopQuestion(): () => void {
  if (askingToStop) throw new AutomationError("BUSY", "SLEAP is already asking the user about stopping a job. Wait for their answer.");
  askingToStop = true;
  return () => {
    askingToStop = false;
  };
}

/** Take the AI question on screen (not one of the user's own) back unanswered. */
async function withdrawQuestion(): Promise<void> {
  if (!onScreen || useConfirmStore.getState().request !== onScreen.request) return;
  onScreen.withdrawn = true;
  useConfirmStore.getState().respond(false);
  await new Promise((r) => setTimeout(r, jobEnv.swapWaitMs));
}

type Job = "training" | "inference";
const jobRunning = (job: Job) => (job === "training" ? useTrainingStore : useInferenceStore).getState().status === "running";

/** Jobs the user said yes to that aren't running yet (SLEAP may be asking to save first). */
const starting = new Set<Job>();

/** Remember that `job` is starting, until it runs or `run` ends without running. */
function trackStart(job: Job, run: Promise<unknown> | undefined): void {
  if (jobRunning(job)) return;
  starting.add(job);
  const done = () => {
    unsub();
    starting.delete(job);
  };
  const unsub = (job === "training" ? useTrainingStore : useInferenceStore).subscribe(() => {
    if (jobRunning(job)) done();
  });
  void Promise.resolve(run).finally(done);
}

/** Why `job` can't start now (it's running or about to), or null. */
function startBlocked(job: Job): string | null {
  const name = job === "training" ? "Training" : "Inference";
  if (jobRunning(job)) return `${name} is already running. Use get_jobs, or stop_job first.`;
  if (starting.has(job)) return `${name} is already starting. Use get_jobs.`;
  return null;
}

function requireStartable(job: Job): void {
  const why = startBlocked(job);
  if (why) throw new AutomationError("BUSY", why);
}

type Answer = "started" | "requested" | "declined" | "withdrawn" | "waiting";

interface AskOptions {
  onDecline?: () => void;
  running?: () => boolean;
  /** Why the job can't run any more; checked before asking and again after the user's yes. */
  blocked?: () => string | null;
  /** This asks about stopping a job: it goes ahead of another AI question. */
  stop?: boolean;
  /** Gives back the question the caller took ({@link takeQuestion}); taken here if unset. */
  release?: () => void;
}

/**
 * Ask the user in SLEAP, then run `action` if they agree. Answers within
 * {@link JOB_CONFIRM_WAIT_MS}; if the user hasn't answered by then the
 * question stays up and the job still starts on their OK. Refuses (BUSY) while
 * another AI agent's question is unanswered or its job is starting; a `stop`
 * question takes that one's place instead.
 */
export async function askThenRun(
  ctx: ToolContext,
  req: ConfirmRequest,
  action: () => Promise<unknown> | unknown,
  waitMs = JOB_CONFIRM_WAIT_MS,
  opts: AskOptions = {},
): Promise<Answer> {
  const release = opts.release ?? (opts.stop ? takeStopQuestion() : takeQuestion());
  // Checked again right before asking: SLEAP shows one confirm at a time, so
  // asking now would cancel a dialog the user opened meanwhile (and their
  // click could land on ours).
  try {
    if (opts.stop) await withdrawQuestion();
    else if (askingToStop) throw new AutomationError("BUSY", "SLEAP is asking the user about stopping a job. Try again in a moment.");
    requireIdleView();
    if (useConfirmStore.getState().request) throw new AutomationError("BUSY", "The user is answering another question in SLEAP. Try again in a moment.");
    const why = opts.blocked?.();
    if (why) throw new AutomationError("BUSY", why);
  } catch (e) {
    opts.onDecline?.();
    release();
    throw e;
  }
  const ask = async () => {
    const question = {
      request: { ...req, title: req.title ?? "Run a job?", message: `${identifiedAs(ctx.client)} asked for this.\n\n${req.message}` },
      withdrawn: false,
    };
    if (!opts.stop) onScreen = question;
    const ok = await confirmDialog(question.request);
    if (onScreen === question) onScreen = null;
    if (!ok) {
      opts.onDecline?.();
      return question.withdrawn ? ("withdrawn" as const) : ("declined" as const);
    }
    // Things can change while the question is up.
    const why = opts.blocked?.();
    if (why) {
      opts.onDecline?.();
      toast.error(why);
      throw new AutomationError("BUSY", why);
    }
    await action();
    // The job can still back out after the user's yes (SLEAP asks to save
    // first, a check fails): say "started" only once it really is running.
    if (opts.running && !(await becomes(opts.running, jobEnv.startWaitMs))) return "requested" as const;
    return "started" as const;
  };
  const answer = ask().finally(release);
  const timeout = new Promise<"waiting">((r) => setTimeout(() => r("waiting"), waitMs));
  return Promise.race([answer, timeout]);
}

async function becomes(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  return check();
}

const outcome = (r: Answer, job: string, extra: Record<string, unknown> = {}) =>
  r === "requested"
    ? textResult({
        status: "requested",
        job_id: job,
        message: "The user said yes, but it isn't running yet: SLEAP may be asking them something first (like saving), or a check stopped it. Call get_jobs to see.",
        ...extra,
      })
    : r === "declined"
    ? textResult({ status: "declined", message: "The user said no in SLEAP. Don't retry unless they ask." })
    : r === "withdrawn"
    ? textResult({ status: "withdrawn", message: "SLEAP took its question back unanswered because an AI agent asked to stop a job. Ask again if the user still wants this." })
    : r === "waiting"
      ? textResult({ status: "waiting_for_user", job_id: job, message: "SLEAP is asking the user. Call get_jobs in a minute to see whether it started." })
      : textResult({ status: "started", job_id: job, message: "Running. Call get_jobs for progress.", ...extra });

export const listModelsTool: Tool = {
  name: "list_models",
  level: "look",
  description: "Trained models in the project's models/ folder, newest first: the model name (its folder), what it was trained as (head), and when. Use the names with start_inference.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "List trained models", readOnlyHint: true, openWorldHint: false },
  async handler() {
    requireLabels();
    requireDesktop();
    const models = await jobEnv.findModels(projectDir());
    return textResult({
      models: models.map((m) => ({
        model: runName(m),
        head: m.headKey,
        run_name: m.runName,
        trained: m.mtimeMs ? new Date(m.mtimeMs).toISOString() : null,
      })),
    });
  },
};

export const getJobsTool: Tool = {
  name: "get_jobs",
  level: "look",
  description: "Training and inference on this computer: state (idle, running, completed, error, stopped), per-model epochs and losses, inference progress, and the error if one failed.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "Get jobs", readOnlyHint: true, openWorldHint: false },
  async handler() {
    const t = useTrainingStore.getState();
    const i = useInferenceStore.getState();
    const round = (v: number | null) => (v === null ? null : Math.round(v * 10000) / 10000);
    return textResult({
      training: {
        job_id: "training",
        state: t.status,
        remote: t._isRemote || undefined,
        model_type: t.config.modelType,
        models: t.models.map((m) => ({
          model: m.label,
          state: m.status,
          epoch: m.epoch,
          max_epochs: m.maxEpochs,
          loss: round(m.loss),
          val_loss: round(m.valLoss),
          best_val_loss: round(m.bestValLoss),
        })),
        error: t.error,
      },
      inference: {
        job_id: "inference",
        state: i.status,
        progress: i.progress
          ? { frames_done: i.progress.nProcessed, frames_total: i.progress.nTotal, eta_seconds: Math.round(i.progress.eta) }
          : null,
        error: i.error,
      },
    });
  },
};

const MODEL_TYPES: ModelType[] = ["single_animal", "top_down", "bottom_up", "top_down_id", "bottom_up_id", "bbox", "top_down_bbox", "top_down_bbox_id"];

/** Wait (briefly) for the Training panel to load its settings for the model type. */
async function trainingConfigsReady(ms = 5000): Promise<boolean> {
  const ready = () => {
    const c = useTrainingStore.getState().config;
    return getConfigSlots(c.modelType).every((slot) => c.configs.some((x) => x.slot === slot));
  };
  const until = Date.now() + ms;
  while (!ready() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  return ready();
}

export const startTrainingTool: Tool = {
  name: "start_training",
  level: "jobs",
  description:
    "Train models on this computer exactly as the Training panel's Start Training button does: its settings, its checks, and the post-training inference it shows. Optionally another model type, and max epochs for this run only. SLEAP opens the Training panel and asks the user first, showing what will train. Returns job_id \"training\"; follow it with get_jobs. One training at a time.",
  inputSchema: {
    type: "object",
    properties: {
      model_type: { type: "string", enum: MODEL_TYPES, description: "Default: what the Training panel has selected." },
      max_epochs: { type: "integer", minimum: 1, maximum: 1000, description: "Max epochs for every model, this run only." },
    },
    additionalProperties: false,
  },
  annotations: { title: "Start training", ...JOB },
  async handler(args, ctx) {
    requireLabels();
    requireDesktop();
    projectDir();
    requireIdleView();
    requireStartable("training");
    const release = takeQuestion();
    try {
      return await askToTrain(args, ctx, release);
    } catch (e) {
      release();
      throw e;
    }
  },
};

/** start_training once it holds the question (`release`): nothing else may touch the Training panel's choice meanwhile. */
async function askToTrain(args: Record<string, unknown>, ctx: ToolContext, release: () => void) {
  const training = useTrainingStore.getState();
  const app = useAppStore.getState();
  app.openPanel("training");
  // The confirm lists the other model type's settings, so the panel switches
  // to it now; a no (or an error before asking) puts the user's choice back.
  const userType = training.config.modelType;
  const restoreType = () => {
    if (useTrainingStore.getState().config.modelType !== userType) useTrainingStore.getState().setConfig("modelType", userType);
  };
  if (args.model_type && args.model_type !== userType) {
    training.setConfig("modelType", args.model_type as ModelType);
  }
  if (!(await trainingConfigsReady()) || !(await panelReady())) {
    restoreType();
    throw new AutomationError("BUSY", "The Training panel hasn't loaded its settings yet. Try again in a few seconds.");
  }
  const panel = trainingPanelStart()!;
  if (panel.remote) {
    restoreType();
    throw new AutomationError(
      "BAD_INPUT",
      "The Training panel is set to train on a remote worker; AI agents can only start training on this computer. Ask the user to switch it to this computer.",
    );
  }
  if (panel.problem) {
    restoreType();
    throw new AutomationError("BAD_INPUT", `Start Training is disabled: ${panel.problem}`);
  }
  const { config } = useTrainingStore.getState();
  const epochs = args.max_epochs as number | undefined;
  const lines = getConfigSlots(config.modelType).map((slot) => {
    const c = config.configs.find((x) => x.slot === slot)!;
    const label = getSlotLabel(slot, config.modelType).replace(" Config", "");
    if (c.reuse?.model) return `• ${label}: use the trained model ${c.reuse.model.path}`;
    return `• ${label}: ${c.hyperparams.backbone || "default backbone"}, ${epochs ?? c.hyperparams.maxEpochs} epochs`;
  });
  const r = await askThenRun(
    ctx,
    {
      title: "Start training?",
      message:
        `Train ${config.modelType.replace(/_/g, "-")} on this computer, as Start Training in the Training panel would:\n${lines.join("\n")}` +
        (epochs !== undefined ? `\n\n${epochs} epochs is for this run only; your saved settings don't change.` : "") +
        "\n\nYou can stop it any time from the Training panel.",
      confirmLabel: "Start training",
    },
    () => {
      // Runs until training ends; don't hold the AI agent's request open.
      trackStart("training", trainingPanelStart()?.start({ maxEpochs: epochs }));
    },
    JOB_CONFIRM_WAIT_MS,
    { onDecline: restoreType, running: () => jobRunning("training"), blocked: () => startBlocked("training"), release },
  );
  return outcome(r, "training", { model_type: config.modelType, ...(epochs !== undefined ? { max_epochs_this_run: epochs } : {}) });
}

/** Wait for the Training panel to publish its Start Training (it just opened). */
async function panelReady(ms = 5000): Promise<boolean> {
  return becomes(() => trainingPanelStart() !== null, ms);
}

const TARGETS = ["suggestions", "all_videos", "video", "user_labeled", "predicted", "range"] as const;

/** Pipelines whose heads exactly match the chosen models. */
function pipelineFor(models: DiscoveredModel[]): PipelineType | null {
  for (const [p, heads] of Object.entries(PIPELINE_HEADS) as Array<[PipelineType, string[]]>) {
    if (heads.length !== models.length) continue;
    if (heads.every((h) => models.some((m) => headTypeMatches(h, m)))) return p;
  }
  return null;
}

export const startInferenceTool: Tool = {
  name: "start_inference",
  level: "jobs",
  description:
    "Predict poses on this computer with trained models (names from list_models; default: the newest models for the pipeline the Inference panel uses), on a target: suggestions, all_videos, video (one video), user_labeled, predicted, or range (one video, frames start..end). Other settings come from the Inference panel. SLEAP asks the user first. Returns job_id \"inference\"; follow it with get_jobs, then list_frames / get_frame to see the predictions.",
  inputSchema: {
    type: "object",
    properties: {
      models: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3, description: "Model names from list_models." },
      target: { type: "string", enum: [...TARGETS] },
      video: { type: "integer", minimum: 0, description: "For video / range. Default: the video on screen." },
      start: { type: "integer", minimum: 0, description: "For range." },
      end: { type: "integer", minimum: 0, description: "For range (inclusive)." },
    },
    required: ["target"],
    additionalProperties: false,
  },
  annotations: { title: "Start inference", ...JOB },
  async handler(args, ctx) {
    const labels = requireLabels();
    requireDesktop();
    requireIdleView();
    requireStartable("inference");
    const all = await jobEnv.findModels(projectDir());
    if (all.length === 0) throw new AutomationError("BAD_INPUT", "This project has no trained models (list_models is empty). Train first.");
    const saved = sanitizeSavedInferenceSettings(useAppStore.getState().inferenceSettings);
    let chosen: DiscoveredModel[];
    let pipeline: PipelineType;
    if (args.models) {
      chosen = (args.models as string[]).map((name) => {
        const m = all.find((x) => runName(x) === name);
        if (!m) throw new AutomationError("BAD_INPUT", `No model "${name}". Models: ${all.map(runName).join(", ")}.`);
        return m;
      });
      const p = pipelineFor(chosen);
      if (!p) throw new AutomationError("BAD_INPUT", `These models don't make a pipeline together (heads: ${chosen.map((m) => m.headKey).join(", ")}).`);
      pipeline = p;
    } else {
      pipeline = (saved.pipeline as PipelineType | undefined) ?? INFERENCE_DEFAULTS.pipeline;
      const paths = pickModelsForPipeline(all, pipeline);
      const problem = paths.length === 0 ? pipelineModelsProblem(pipeline, []) ?? `No trained models for ${pipeline}.` : null;
      if (problem) throw new AutomationError("BAD_INPUT", `${problem} Pass models (from list_models).`);
      chosen = paths.map((p) => all.find((m) => m.path === p)!);
    }

    const app = useAppStore.getState();
    const onScreen = app.video ? labels.videos.indexOf(app.video) : 0;
    const target = args.target as (typeof TARGETS)[number];
    const videoIdx = (args.video as number | undefined) ?? onScreen;
    if ((target === "video" || target === "range") && !labels.videos[videoIdx]) {
      throw new AutomationError("BAD_INPUT", `No video ${videoIdx}.`);
    }
    const video = labels.videos[videoIdx];
    // The config names the video by number: a yes to it must still mean that video.
    const videosMoved = () =>
      useAppStore.getState().labels !== labels || ((target === "video" || target === "range") && labels.videos[videoIdx] !== video)
        ? "The project's videos changed after the AI agent asked, so inference wasn't started. Ask it again."
        : null;
    let frameRange: InferenceConfig["frameRange"];
    if (target === "range") {
      const start = args.start as number | undefined;
      const end = args.end as number | undefined;
      if (start === undefined || end === undefined || end < start) throw new AutomationError("BAD_INPUT", "range needs start ≤ end.");
      frameRange = { start, end };
    } else {
      frameRange = target;
    }
    // The panel's own target fields aren't InferenceConfig settings.
    const panel: Record<string, unknown> = { ...saved };
    for (const k of ["target", "customStart", "customEnd"]) delete panel[k];
    const config: InferenceConfig = {
      ...INFERENCE_DEFAULTS,
      ...panel,
      pipeline,
      trackOnly: false,
      modelPaths: chosen.map((m) => m.path),
      videoIndex: target === "video" || target === "range" ? videoIdx : "all",
      frameRange,
    };
    const where =
      target === "range" ? `video ${videoIdx}, frames ${frameRange && typeof frameRange === "object" ? `${frameRange.start}–${frameRange.end}` : ""}` : target === "video" ? `video ${videoIdx}` : target.replace(/_/g, " ");
    const r = await askThenRun(
      ctx,
      {
        title: "Run inference?",
        message: `Predict on ${where} on this computer with:\n${chosen.map((m) => `• ${runName(m)} (${m.headKey})`).join("\n")}\n\nExisting predictions: ${config.existingPredictions}. Other settings come from the Inference panel.`,
        confirmLabel: "Run inference",
      },
      () => {
        useAppStore.getState().openPanel("inference");
        trackStart("inference", useInferenceStore.getState().startInference(config));
      },
      JOB_CONFIRM_WAIT_MS,
      { running: () => jobRunning("inference"), blocked: () => startBlocked("inference") ?? videosMoved() },
    );
    return outcome(r, "inference", { pipeline, models: chosen.map(runName), target });
  },
};

export const stopJobTool: Tool = {
  name: "stop_job",
  level: "jobs",
  description: 'Stop a job on this computer: "training" with mode stop (finish early, keeping the best model so far) or cancel (discard), or "inference" (cancel). SLEAP asks the user first.',
  inputSchema: {
    type: "object",
    properties: {
      job_id: { type: "string", enum: ["training", "inference"] },
      mode: { type: "string", enum: ["stop", "cancel"], description: "Training only (default stop)." },
    },
    required: ["job_id"],
    additionalProperties: false,
  },
  annotations: { title: "Stop a job", ...JOB, destructiveHint: true },
  async handler(args, ctx) {
    requireDesktop();
    const job = args.job_id as "training" | "inference";
    const cancel = job === "inference" || args.mode === "cancel";
    if (!jobRunning(job)) throw new AutomationError("BAD_INPUT", `No ${job} is running.`);
    const r = await askThenRun(
      ctx,
      {
        title: cancel ? `Cancel ${job}?` : "Stop training early?",
        message: cancel ? `Cancel the running ${job}. Its results so far are discarded.` : "Stop training now and keep the best model so far.",
        confirmLabel: cancel ? `Cancel ${job}` : "Stop early",
        cancelLabel: "Keep running",
        destructive: cancel,
      },
      () =>
        job === "inference"
          ? useInferenceStore.getState().cancelInference()
          : cancel
            ? useTrainingStore.getState().cancelTraining()
            : useTrainingStore.getState().stopTraining(),
      JOB_CONFIRM_WAIT_MS,
      { stop: true, blocked: () => (jobRunning(job) ? null : `No ${job} is running any more.`) },
    );
    return r === "started" ? textResult({ status: "stopping", job_id: job }) : outcome(r, job);
  },
};

export const saveProjectTool: Tool = {
  name: "save_project",
  level: "jobs",
  description: "Save the project to its current file (never somewhere else). SLEAP asks the user first. Training and inference read the saved file, so save after edits you want them to use.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "Save the project", ...JOB, idempotentHint: true },
  async handler(_args, ctx) {
    requireLabels();
    requireDesktop();
    const dir = projectDir();
    requireIdleView();
    const app = useAppStore.getState();
    if (!app.hasChanges) return textResult({ status: "unchanged", message: "Nothing to save." });
    const r = await askThenRun(
      ctx,
      {
        title: "Save the project?",
        message: `Save ${app.filename ?? "the project"} in ${dir}.`,
        confirmLabel: "Save",
      },
      async () => {
        const [{ commandContext }, { SaveProjectCommand }] = await Promise.all([
          import("@/commands/CommandContext"),
          import("@/commands/fileCommands"),
        ]);
        await commandContext.execute(SaveProjectCommand);
      },
    );
    return r === "started" ? textResult({ status: "saved" }) : outcome(r, "save");
  },
};

export const JOB_LOOK_TOOLS: Tool[] = [listModelsTool, getJobsTool];
export const JOB_TOOLS: Tool[] = [startTrainingTool, startInferenceTool, stopJobTool, saveProjectTool];
