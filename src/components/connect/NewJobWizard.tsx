/**
 * PR5b §5b.2 — the launcher wizard (design §4.3): start a new job on data
 * that already lives on a worker. Opened from `WorkerJobs`' "+ New job", or
 * seeded from a past run's config for "Run again" (`WorkerJobs`' row
 * action, §5b.3, via {@link seedWizardFromRun}).
 *
 * The worker is always pre-selected (step 1 — this wizard is opened already
 * scoped to one worker), so the interactive flow starts with a Train /
 * Inference job-type choice (`jobKind`), then step 2:
 *  - Train: browse to a worker-side `.slp`, pick where the training config
 *    comes from, and optionally chain post-train inference.
 *  - Inference: browse to a worker-side `.slp`, pick a completed training
 *    run on this worker (or browse a model folder manually — needed for a
 *    split top-down run's two model dirs), and a target. This is the ONLY
 *    way to start remote inference now — `WorkerJobs` used to offer a
 *    per-row "Run inference" action on every completed train job, which
 *    broke for a split multi-model run (centroid + centered_instance = two
 *    rows, two buttons, neither runnable alone).
 * Step 3 is a read-only summary before submitting via `submitJobsOn`
 * (fire-and-forget — this window doesn't wait for the job).
 *
 * The wizard's config state lives entirely here (`configs`/`modelType`), not
 * in `useTrainingStore` — `TrainingConfigDialog`'s `configActions` override
 * (PR5a.5) routes every edit through wizard-local state instead, so nothing
 * here ever touches the Training panel's own config.
 */
import { useEffect, useMemo, useState } from "react";
import { CheckIcon, Loader2 } from "lucide-react";
import { Select as SelectPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import { NumberInput } from "@/components/NumberInput";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/lib/notify";
import {
  distinctSkeletonCount,
  hasMultipleSkeletons,
  multiSkeletonBlock,
  multiSkeletonMessage,
} from "@/lib/multiSkeleton";
import type { Labels } from "@talmolab/sleap-io.js";
import type { JobStatus, JobSummary, WorkerClient } from "@/lib/protocolV1/client";
import { useConnectStore, pathRulesFor } from "@/stores/connectStore";
import {
  useTrainingStore,
  getConfigSlots,
  buildPostTrainingInferenceConfig,
  type ConfigFile,
  type ConfigHyperparams,
  type ModelType,
} from "@/stores/trainingStore";
import { getDefaultProfileForHead, slotToHeadType } from "@/lib/trainingProfiles";
import {
  loadWorkerLabels,
  checkWorkerFileVideos,
  fetchWorkerPreviewFrame,
  needsLabelsRepoint,
  videoChecksToVisibility,
  type WorkerFileVideoCheck,
  type WorkerLabelsProgress,
} from "@/lib/workerLabels";
import { inferRuleFromLocate } from "@/lib/remoteVisibility";
import {
  buildLauncherTrainSpec,
  buildRunInferenceSpecs,
  inferModelType,
  seedFromJobSpec,
} from "@/lib/launcherSpec";
import { projectTag } from "@/lib/projectTag";
import { timeAgo, modelRunTimestamp } from "@/lib/timestamp";
import { TrainingConfigDialog, type TrainingConfigActions } from "@/components/dialogs/TrainingConfigDialog";
import { RemoteFileBrowser } from "@/components/dialogs/RemoteFileBrowser";
import {
  remoteTrainingVersionProblem,
  remoteWorkerInferenceProblem,
} from "@/lib/remoteVersionGuard";

/** Last path segment of a worker path (handles both `/` and `\`). */
function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

const MODEL_TYPE_OPTIONS: { value: ModelType; label: string }[] = [
  { value: "single_animal", label: "Single Animal" },
  { value: "top_down", label: "Top-Down" },
  { value: "bottom_up", label: "Bottom-Up" },
  { value: "top_down_id", label: "Top-Down + ID" },
  { value: "bottom_up_id", label: "Bottom-Up + ID" },
  // Box models need sleap-nn >= 0.3.5 (CenterNet/SSD) or >= 0.4.0a0 + backbones (DETR).
  { value: "bbox", label: "Box Detector" },
  { value: "top_down_bbox", label: "Top-Down (Box Crops)" },
  { value: "top_down_bbox_id", label: "Top-Down + ID (Box Crops)" },
];

/**
 * Post-training inference targets valid for a worker-file launch — there's
 * no open project, so no "current frame"/"current video" the way
 * `TrainingPanel`'s own select offers (design §4.3; see `launcherSpec.ts`'s
 * `buildLauncherTrainSpec` doc on why `currentFrameIdx`/`activeVideoFrameCount`
 * are always 0 there).
 */
export const WORKER_FILE_INFERENCE_TARGETS: { value: string; label: string }[] = [
  { value: "suggestions", label: "Suggested frames" },
  { value: "user_labeled", label: "User labeled frames" },
  { value: "predicted", label: "Frames with predictions" },
  { value: "all_videos", label: "All videos" },
  { value: "random", label: "Random sample (all videos)" },
];

/** Reads a whole small worker-side text file (a YAML config) via repeated `fs.read` calls — unbounded by the worker's per-call cap, unlike a single `fsRead`. */
async function readWholeWorkerFile(client: WorkerClient, path: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (;;) {
    const { content, eof } = await client.fsRead(path, offset);
    chunks.push(content);
    offset += content.length;
    if (eof || content.length === 0) break;
  }
  const total = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) {
    total.set(c, pos);
    pos += c.length;
  }
  return new TextDecoder().decode(total);
}

/** One baseline config per slot `modelType` needs — the plain per-head default (`getDefaultProfileForHead`), not `TrainingConfigDialog`'s own size-aware recommendation (there's no labels loaded yet the moment a "defaults" start is first picked). Mirrors that dialog's own auto-load effect closely enough that opening "Edit hyperparameters…" afterward never re-seeds anything (every slot is already filled). */
function defaultConfigsFor(modelType: ModelType): ConfigFile[] {
  const { parseYamlConfig } = useTrainingStore.getState();
  const configs: ConfigFile[] = [];
  for (const slot of getConfigSlots(modelType)) {
    const headType = slotToHeadType(modelType, slot);
    const baseline = getDefaultProfileForHead(headType);
    if (!baseline) continue;
    const parsed = parseYamlConfig(baseline.content, baseline.filename, slot);
    // The preset's fixed max_stride, as in SLEAP (Auto is opt-in).
    if (parsed) configs.push(parsed);
  }
  return configs;
}

/** Merges a train run's sibling job specs (by `run.id`, ordered by `run.index`) into the one `seedFromJobSpec` expects, and resolves the run's own labels path — shared by the wizard's "a past job on this worker" start option and `WorkerJobs`' "Run again" row action so the two never drift. `null` when the specs don't parse into a recognized pipeline or no labels path is known. */
export async function seedWizardFromRun(
  jobDetail: (workerId: string, jobId: string) => Promise<JobStatus>,
  workerId: string,
  jobIds: string[],
): Promise<NewJobWizardSeed | null> {
  const details = await Promise.all(jobIds.map((id) => jobDetail(workerId, id)));
  const configContents: string[] = [];
  const modelTypes: string[] = [];
  for (const d of details) {
    const spec = d.spec as { config_contents?: string[]; model_types?: string[] } | undefined;
    configContents.push(...(spec?.config_contents ?? []));
    modelTypes.push(...(spec?.model_types ?? []));
  }
  const seeded = seedFromJobSpec({ config_contents: configContents, model_types: modelTypes });
  if (!seeded) return null;
  const labelsPath = details[0]?.labelsPath;
  if (!labelsPath) return null;
  return { labelsPath, modelType: seeded.modelType, configs: seeded.configs };
}

export interface NewJobWizardSeed {
  labelsPath: string;
  modelType: ModelType;
  configs: ConfigFile[];
}

export interface NewJobWizardProps {
  workerId: string;
  workerLabel: string;
  /** Pre-fills labels + config from a past run ("Run again", §5b.3) — the user can still change everything before submitting. */
  seed?: NewJobWizardSeed | null;
  onClose: () => void;
  /** Called after each successful submit, so `WorkerJobs` can refresh its job list. */
  onSubmitted?: () => void;
}

type StartFrom = "past" | "yaml" | "defaults";
type JobKind = "train" | "inference";
/** `RemoteFileBrowser` is shared by every browse target this wizard has — a worker-side `.slp` (train or inference), a training YAML, (Inference's Models step) a model folder, or (an unresolved video's "Locate on worker…") a video file. */
type BrowseTarget = "slp" | "yaml" | "model" | "locate";

/**
 * Per-video resolution summary lines for videos that needed something other
 * than their recorded path — "N video(s) found via a remembered location"
 * (a saved path rule) / "found next to the labels file" (SLEAP's usual
 * "videos live beside the .slp" layout). A video found at its exact recorded
 * path, or embedded, says nothing (matches the long-standing silent-when-fine
 * behavior). Exported for direct testing.
 */
export function summarizeVideoCheck(check: WorkerFileVideoCheck[]): string[] {
  const countVia = (via: WorkerFileVideoCheck["via"]) => check.filter((v) => v.via === via).length;
  const lines: string[] = [];
  const ruleCount = countVia("rule");
  if (ruleCount > 0) {
    lines.push(`${ruleCount} video${ruleCount === 1 ? "" : "s"} found via a remembered location`);
  }
  const nextToCount = countVia("next-to-labels");
  if (nextToCount > 0) {
    lines.push(`${nextToCount} video${nextToCount === 1 ? "" : "s"} found next to the labels file`);
  }
  return lines;
}

/**
 * A training run on this worker whose EVERY sibling job (by `run.count`, not
 * just however many happen to be `completed`) has finished. Shared by the
 * Inference flow's "Models" step (`buildRunInferenceSpecs` needs every
 * sibling's own trained model dir — a split top-down run's centroid +
 * centered_instance — and there's nowhere to get a still-running sibling's
 * dir from) and the Train flow's "Start config from" dropdown's "Recent
 * training runs" section (seeding a still-splitting run's config from just
 * its one finished sibling would silently drop the other head's edits).
 */
export interface CompletedRun {
  runId: string;
  jobIds: string[];
  /** Each sibling's own head type, in `run.index` order — `inferModelType`'s input. */
  modelTypes: string[];
  labelsPath: string;
  createdAt: string;
  /** Leading `YYMMDD_HHMMSS` shared by this run's model names (`modelRunTimestamp`), or `null` when none of its jobs carry a known one yet (an older worker). */
  timestamp: string | null;
}

/**
 * Groups `jobs` (a worker's full `listJobs` result) into {@link CompletedRun}s
 * for the Inference flow's "Models" step and the Train flow's "Start config
 * from" dropdown — pure so the "every sibling completed" rule is directly
 * unit-testable. A job without `run` is its own one-job run (`run.count`
 * defaults to 1). A run is included only once EVERY sibling `run.count`
 * expects is present in `jobs` AND `completed` — a top-down run with its
 * centered_instance job still `running`/`queued` (or missing from `jobs`
 * entirely) is left out, not offered with a partial model set.
 */
export function groupCompletedRuns(jobs: JobSummary[]): CompletedRun[] {
  const byRun = new Map<string, JobSummary[]>();
  for (const j of jobs) {
    if (j.kind !== "train") continue;
    const key = j.run?.id ?? j.jobId;
    byRun.set(key, [...(byRun.get(key) ?? []), j]);
  }
  const runs: CompletedRun[] = [];
  for (const [runId, runJobs] of byRun.entries()) {
    const expectedCount = runJobs[0]?.run?.count ?? 1;
    if (runJobs.length < expectedCount) continue;
    if (!runJobs.every((j) => j.state === "completed")) continue;
    const sorted = [...runJobs].sort((a, b) => (a.run?.index ?? 0) - (b.run?.index ?? 0));
    const last = sorted[sorted.length - 1]!;
    runs.push({
      runId,
      jobIds: sorted.map((j) => j.jobId),
      modelTypes: sorted.map((j) => j.modelTypes[0] ?? "model"),
      labelsPath: sorted[0]?.labelsPath ?? "",
      createdAt: last.createdAt,
      timestamp: sorted.map((j) => modelRunTimestamp(j.modelName)).find((t): t is string => t != null) ?? null,
    });
  }
  return runs;
}

/**
 * Dropdown entry text for one {@link CompletedRun} in "Start config from"'s
 * "Recent training runs" section (user-approved design, 2026-10): primary
 * "(<types joined with ' + '>) · <timestamp>" (e.g. "(centroid +
 * centered_instance) · 260922_015758"), falling back to the run's own short
 * id when no `model_name` timestamp is known; secondary "<labels basename> ·
 * <age>". Appends the short run id to the primary line too when two entries
 * would otherwise read identically (e.g. two runs that both fell back to a
 * missing timestamp could coincidentally share everything else). Pure and
 * exported for direct testing — `runs` should already be filtered to one
 * model type and sorted newest-first (`NewJobWizard`'s own `recentRunsForType`).
 */
export function labelPastRuns(
  runs: CompletedRun[],
): Array<{ run: CompletedRun; primary: string; secondary: string }> {
  const base = runs.map((run) => ({
    run,
    primary: `(${run.modelTypes.join(" + ")}) · ${run.timestamp ?? run.runId.slice(0, 8)}`,
    secondary: `${basename(run.labelsPath) || "—"} · ${timeAgo(run.createdAt)}`,
  }));
  const primaryCounts = new Map<string, number>();
  for (const b of base) primaryCounts.set(b.primary, (primaryCounts.get(b.primary) ?? 0) + 1);
  return base.map((b) =>
    (primaryCounts.get(b.primary) ?? 0) > 1
      ? { ...b, primary: `${b.primary} · ${b.run.runId.slice(0, 8)}` }
      : b,
  );
}

/**
 * One "Recent training runs" dropdown entry (`labelPastRuns`'s shape):
 * renders two lines (primary · timestamp, secondary · labels/age) in the
 * OPEN list, but wraps only the primary line in `SelectPrimitive.ItemText`
 * — the part `@radix-ui/react-select` portals into the closed trigger on
 * selection, so the trigger stays single-line like every other Select in
 * this app. The shared shadcn `SelectItem` (`@/components/ui/select`) wraps
 * ALL of its children in one `ItemText`, which would portal the secondary
 * line into the trigger too; this uses the underlying Radix primitive
 * directly for just this item rather than hand-editing the generated
 * `ui/select.tsx`.
 */
function PastRunSelectItem({
  run,
  primary,
  secondary,
}: {
  run: CompletedRun;
  primary: string;
  secondary: string;
}) {
  return (
    <SelectPrimitive.Item
      value={`past:${run.runId}`}
      className="focus:bg-accent focus:text-accent-foreground relative flex w-full cursor-default flex-col items-start gap-0.5 rounded-sm py-1.5 pr-8 pl-2 text-xs outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
    >
      <span className="absolute top-1.5 right-2 flex size-3.5 items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <CheckIcon className="size-4" />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{primary}</SelectPrimitive.ItemText>
      <span className="text-[10px] text-muted-foreground">{secondary}</span>
    </SelectPrimitive.Item>
  );
}

/** Bytes as megabytes, one decimal under 10 MB. */
function formatMB(bytes: number): string {
  const mb = bytes / 1e6;
  return mb < 10 ? mb.toFixed(1) : Math.round(mb).toString();
}

export function NewJobWizard({ workerId, workerLabel, seed, onClose, onSubmitted }: NewJobWizardProps) {
  const clientFor = useConnectStore((s) => s.clientFor);
  const listJobs = useConnectStore((s) => s.listJobs);
  const jobDetail = useConnectStore((s) => s.jobDetail);
  const mountsFor = useConnectStore((s) => s.mountsFor);
  const submitJobsOn = useConnectStore((s) => s.submitJobsOn);
  const addPathRule = useConnectStore((s) => s.addPathRule);

  const [jobKind, setJobKind] = useState<JobKind>("train");

  const [mounts, setMounts] = useState<string[]>([]);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserTarget, setBrowserTarget] = useState<BrowseTarget>("slp");
  /** Which unresolved video's "Locate on worker…" opened the browser — read by its `onSelect` when `browserTarget === "locate"`. */
  const [browsingVideoIndex, setBrowsingVideoIndex] = useState<number | null>(null);

  const [labelsPath, setLabelsPath] = useState<string | null>(seed?.labelsPath ?? null);
  const [labels, setLabels] = useState<Labels | null>(null);
  const [loadingLabels, setLoadingLabels] = useState(false);
  const [labelsProgress, setLabelsProgress] = useState<WorkerLabelsProgress | null>(null);
  const [labelsError, setLabelsError] = useState<string | null>(null);
  const [videoCheck, setVideoCheck] = useState<WorkerFileVideoCheck[] | null>(null);

  const [modelType, setModelType] = useState<ModelType>(seed?.modelType ?? "top_down");
  const [configs, setConfigs] = useState<ConfigFile[]>(
    () => seed?.configs ?? defaultConfigsFor(seed?.modelType ?? "top_down"),
  );
  const [startFrom, setStartFrom] = useState<StartFrom>(seed ? "past" : "defaults");
  // Which `completedRuns` entry "Start config from" last seeded, if any —
  // `startFrom === "past"` alone doesn't say which (there can be several
  // runs of the current model type); null for a "Run again" seed (its own
  // run id isn't threaded through `NewJobWizardSeed`) or before any run is
  // picked, in which case the dropdown just shows its placeholder.
  const [selectedPastRunId, setSelectedPastRunId] = useState<string | null>(null);
  const [seedingFromPast, setSeedingFromPast] = useState(false);
  const [configDialogOpen, setConfigDialogOpen] = useState(false);

  const [postInferenceEnabled, setPostInferenceEnabled] = useState(false);
  const [inferenceTarget, setInferenceTarget] = useState("suggestions");
  const [sampleCount, setSampleCount] = useState(20);

  // Completed runs on this worker — the Train flow's "Start config from"
  // dropdown (filtered to the selected model type) and the Inference flow's
  // "Models" step both read this; the latter also tracks the
  // currently-chosen model dir(s) (from a picked run, manually browsed
  // folders, or both) and the head types behind them (just for
  // inferModelType's cosmetic `pipeline` guess — see its own doc).
  const [completedRuns, setCompletedRuns] = useState<CompletedRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [loadingRunModels, setLoadingRunModels] = useState(false);
  const [modelDirs, setModelDirs] = useState<string[]>([]);
  const [modelHeadTypes, setModelHeadTypes] = useState<string[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [justSubmitted, setJustSubmitted] = useState(false);

  // Worker capabilities & sleap-nn version, for box models, 0.4 backbones, and
  // SLP 3.0 worker-files. The Connect window usually has it already; otherwise
  // ask once.
  const workerInfo = useConnectStore((s) => s.workerInfo[workerId]);
  const workerInfoError = useConnectStore((s) => s.workerErrors[workerId] ?? null);
  const refreshWorkerInfo = useConnectStore((s) => s.refreshWorkerInfo);
  useEffect(() => {
    if (!workerInfo) void refreshWorkerInfo(workerId);
  }, [workerInfo, workerId, refreshWorkerInfo]);

  // TrainingConfigDialog's own post-training-inference controls (target/
  // sample-count/skip-user-labeled/existing-predictions) are hidden entirely
  // in mode="worker-file" (this wizard owns that toggle + its own restricted
  // target list instead — see the dialog's own doc on why), so the inferenceTarget/
  // sampleCount/skipUserLabeled/existingPredictions props below are supplied
  // as plain literals: unreachable, nothing renders that could read or write
  // them. W&B auto-open and export format/use-for-inference stay visible
  // regardless of mode (not post-training-inference controls), so those keep
  // real state.
  const [dlgAutoOpenWandb, setDlgAutoOpenWandb] = useState(false);
  const [dlgExportFormat, setDlgExportFormat] = useState<"none" | "onnx" | "tensorrt">("none");
  const [dlgUseExportedForInference, setDlgUseExportedForInference] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void mountsFor(workerId)
      .then((m) => {
        if (!cancelled) setMounts(m.map((x) => x.path));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [workerId, mountsFor]);

  useEffect(() => {
    let cancelled = false;
    void listJobs(workerId)
      .then((jobs) => {
        if (cancelled) return;
        setCompletedRuns(groupCompletedRuns(jobs));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [workerId, listJobs]);

  const loadLabels = useMemo(
    () => async (path: string) => {
      setLabelsPath(path);
      setLabels(null);
      setVideoCheck(null);
      setLabelsError(null);
      setLoadingLabels(true);
      setLabelsProgress(null);
      try {
        const client = await clientFor(workerId);
        const loaded = await loadWorkerLabels(client, path, { onProgress: setLabelsProgress });
        setLabels(loaded);
        const check = await checkWorkerFileVideos(client, loaded, path, pathRulesFor(workerId));
        setVideoCheck(check);
      } catch (err) {
        setLabelsError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingLabels(false);
      }
    },
    [clientFor, workerId],
  );

  // A "Run again" seed's own labels path auto-loads once, on open.
  useEffect(() => {
    if (seed?.labelsPath) void loadLabels(seed.labelsPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * "Locate on worker…" for one unresolved video (`RemoteFileBrowser`'s
   * `onSelect` when `browserTarget === "locate"`): saves a path rule from
   * the recorded path to the one the user just picked (same convention the
   * Training panel's own Locate flow uses, `remoteVisibility.ts`'s
   * `inferRuleFromLocate`), then re-runs `checkWorkerFileVideos` against the
   * already-loaded `labels` — no need to re-fetch the worker's own `.slp`
   * structure just to pick up one new rule.
   */
  const handleLocateVideo = async (index: number, pickedPath: string) => {
    if (!labels || !labelsPath || !videoCheck) return;
    const recorded = videoCheck.find((v) => v.index === index)?.path;
    if (recorded === undefined) return;
    addPathRule(workerId, inferRuleFromLocate(recorded, pickedPath));
    try {
      const client = await clientFor(workerId);
      const check = await checkWorkerFileVideos(client, labels, labelsPath, pathRulesFor(workerId));
      setVideoCheck(check);
    } catch (err) {
      setLabelsError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleModelTypeChange = (mt: ModelType) => {
    setModelType(mt);
    if (startFrom === "defaults") setConfigs(defaultConfigsFor(mt));
  };

  const chooseDefaults = () => {
    setStartFrom("defaults");
    setSelectedPastRunId(null);
    setConfigs(defaultConfigsFor(modelType));
  };

  const choosePastRun = async (run: Pick<CompletedRun, "runId" | "jobIds">) => {
    setStartFrom("past");
    setSelectedPastRunId(run.runId);
    setSeedingFromPast(true);
    try {
      const seeded = await seedWizardFromRun(jobDetail, workerId, run.jobIds);
      if (!seeded) {
        toast.error("Couldn't read that job's configuration.");
        return;
      }
      setModelType(seeded.modelType);
      setConfigs(seeded.configs);
      void loadLabels(seeded.labelsPath);
    } catch (err) {
      toast.error("Couldn't read that job's configuration.", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSeedingFromPast(false);
    }
  };

  const chooseYaml = () => {
    setStartFrom("yaml");
    setSelectedPastRunId(null);
    setBrowserTarget("yaml");
    setBrowserOpen(true);
  };

  const handleYamlPicked = async (path: string) => {
    try {
      const client = await clientFor(workerId);
      const text = await readWholeWorkerFile(client, path);
      const slot = getConfigSlots(modelType)[0] ?? "config";
      const { parseYamlConfig } = useTrainingStore.getState();
      const parsed = parseYamlConfig(text, basename(path), slot);
      if (!parsed) {
        toast.error("Couldn't parse that YAML file.");
        return;
      }
      setConfigs((prev) => [...prev.filter((c) => c.slot !== slot), parsed]);
    } catch (err) {
      toast.error("Couldn't read that file.", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /** Inference flow's "Models" step: fetches each sibling's own trained model dir (`jobDetail(...).result.model_dir`, `run.index` order) and replaces `modelDirs` with the run's own — mirrors the removed `WorkerJobs` row action's `RunInferenceDialog`. */
  const chooseModelsFromRun = async (run: CompletedRun) => {
    setSelectedRunId(run.runId);
    setLoadingRunModels(true);
    try {
      const details = await Promise.all(run.jobIds.map((id) => jobDetail(workerId, id)));
      const dirs = details
        .map((d) => (d.result as { model_dir?: string } | null)?.model_dir)
        .filter((d): d is string => !!d);
      if (dirs.length !== run.jobIds.length) {
        toast.error("Couldn't find this run's trained model(s).");
        setSelectedRunId(null);
        return;
      }
      setModelDirs(dirs);
      setModelHeadTypes(run.modelTypes);
    } catch (err) {
      toast.error("Couldn't read that job's configuration.", {
        description: err instanceof Error ? err.message : String(err),
      });
      setSelectedRunId(null);
    } finally {
      setLoadingRunModels(false);
    }
  };

  /** Manually browsed model folder (directory mode) — appended rather than replacing, since a split top-down run needs two. Deselects any picked run: the list no longer reflects that run's own dirs alone. */
  const handleModelFolderPicked = (path: string) => {
    setModelDirs((prev) => (prev.includes(path) ? prev : [...prev, path]));
    setSelectedRunId(null);
    setModelHeadTypes([]);
  };

  const removeModelDir = (path: string) => {
    setModelDirs((prev) => prev.filter((d) => d !== path));
    setSelectedRunId(null);
    setModelHeadTypes([]);
  };

  const onUpdateSlot = (slot: string, updates: Partial<ConfigHyperparams>) =>
    setConfigs((prev) =>
      prev.map((c) => (c.slot === slot ? { ...c, hyperparams: { ...c.hyperparams, ...updates } } : c)),
    );

  const configActions: TrainingConfigActions = useMemo(
    () => ({
      addConfigFile: (file) => setConfigs((prev) => [...prev.filter((c) => c.slot !== file.slot), file]),
      updateConfigCheckpointPath: (slot, path) =>
        setConfigs((prev) => prev.map((c) => (c.slot === slot ? { ...c, checkpointPath: path } : c))),
      resetConfigHyperparams: (slot) =>
        setConfigs((prev) =>
          prev.map((c) => (c.slot === slot ? { ...c, hyperparams: { ...c.originalHyperparams } } : c)),
        ),
    }),
    [],
  );

  const modelTypeLabel = MODEL_TYPE_OPTIONS.find((o) => o.value === modelType)?.label ?? modelType;
  // "Start config from"'s "Recent training runs" section: completed runs
  // whose own pipeline matches the currently selected Model Type, newest
  // first — `inferModelType` reverses a run's ordered head types
  // (`modelTypes`) back to the pipeline `ModelType` it trained (the same
  // reverse mapping the Inference flow's "Models" step pipeline guess uses).
  const recentRunsForType = useMemo(
    () =>
      completedRuns
        .filter((r) => inferModelType(r.modelTypes) === modelType)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    [completedRuns, modelType],
  );
  // The Select's bound value: a chosen past run (`past:<runId>`), or the
  // plain `startFrom` token for "yaml"/"defaults". A "Run again" seed starts
  // `startFrom` at "past" with no known `selectedPastRunId` (its run id
  // isn't threaded through `NewJobWizardSeed`) — that falls through to ""
  // here, so the trigger shows its placeholder rather than a wrong entry.
  const startFromValue =
    startFrom === "past" ? (selectedPastRunId ? `past:${selectedPastRunId}` : "") : startFrom;

  // The receptive-field preview's frame: decoded on the worker, since its
  // video lives there. Stable per loaded labels + video check, so the preview
  // fetches once rather than on every render.
  const remoteFrame = useMemo(
    () =>
      labels && videoCheck
        ? async (videoIndex: number, frameIdx: number) =>
            fetchWorkerPreviewFrame(
              await clientFor(workerId),
              labels,
              labelsPath ?? "",
              videoCheck,
              videoIndex,
              frameIdx,
            )
        : undefined,
    [labels, labelsPath, videoCheck, clientFor, workerId],
  );

  const missingVideos = videoCheck?.filter((v) => !v.found) ?? [];
  const allVideosFound = videoCheck != null && missingVideos.length === 0;
  // At least one video only resolved via a remembered rule or next-to-labels
  // (workerLabels.ts's needsLabelsRepoint) — its .slp-recorded path isn't one
  // the worker (or sleap-nn running on it) can actually open, so the job
  // needs re-pointed labels_content instead of a bare labels_path.
  const needsRepoint = needsLabelsRepoint(videoCheck ?? []);
  const slots = getConfigSlots(modelType);
  const configsReady = slots.every((slot) => configs.some((c) => c.slot === slot));
  // Re-pointed labels are rebuilt from the structure-only copy read off the
  // worker (no video backends), so an embedded video in the same file would
  // lose its frames. Rare (a pkg.slp that also references external videos);
  // blocked rather than sent broken.
  const repointLosesEmbedded = needsRepoint && (videoCheck ?? []).some((v) => v.embedded);
  const isSlp3Labels = (labels?.sourceFormat?.formatId ?? 0) >= 3;
  // Split-policy version/capability guard (box models, bbox_detr, 0.4 backbones,
  // SLP 3.0 worker-files, and box post-training inference).
  const trainVersionProblem = remoteTrainingVersionProblem({
    modelType,
    configs,
    workerInfo,
    postInference: postInferenceEnabled,
    labelsSource: "worker-file",
    isSlp3Labels,
    workerInfoError,
    pendingMessage: "Checking the worker's sleap-nn version…",
  });
  const canSubmit =
    !!labels &&
    !!labelsPath &&
    allVideosFound &&
    !repointLosesEmbedded &&
    configsReady &&
    !trainVersionProblem &&
    !submitting;
  // Inference needs the videos too (it reads them, not just the .slp's
  // metadata) — same allVideosFound gate as Train. Unlike Train, a
  // TrackJobSpec has no labels_content concept at all (sleap-connect's
  // `_materialize_labels_content` is a no-op for it), so re-pointed videos
  // block Inference outright instead of being sent inline.
  // Inference version/capability guard (box models, bbox_detr, SLP 3.0 labels).
  const inferenceVersionProblem = remoteWorkerInferenceProblem({
    modelHeadTypes,
    workerInfo,
    isSlp3Labels,
  });
  const canSubmitInference =
    !!labels &&
    !!labelsPath &&
    allVideosFound &&
    !needsRepoint &&
    modelDirs.length > 0 &&
    !inferenceVersionProblem &&
    !submitting;

  const handleSubmit = async () => {
    if (!labels || !labelsPath) return;
    if (multiSkeletonBlock(labels, "Training")) return;
    setSubmitting(true);
    try {
      let labelsContent: string | null = null;
      if (needsRepoint && videoCheck) {
        const { sleapNnSupportsSlp3 } = await import("@/lib/sleapNnVersion");
        const wInfo = useConnectStore.getState().workerInfo[workerId];
        const workerSupportsSlp3 = sleapNnSupportsSlp3(wInfo?.sleapNnVersion);
        if (!workerSupportsSlp3) {
          // Legacy worker gets a 2.x copy of the file: nodes not labeled train as
          // hidden nodes. Say so once.
          const { confirmUnlabeledAsHidden } = await import("@/lib/slpAccess");
          if (!(await confirmUnlabeledAsHidden(labels, "training"))) return;
        }
        const { buildRemoteLabelsPayload } = await import("@/lib/remoteLabelsPayload");
        const visibility = videoChecksToVisibility(videoCheck);
        const payload = await buildRemoteLabelsPayload(labels, visibility, {
          embedFramesToPredict: false,
          allowViewOnlyCopy: true,
          slpVersion: workerSupportsSlp3 ? "v3" : "v2",
        });
        labelsContent = payload.labelsContent;
      }
      const postInference = postInferenceEnabled
        ? buildPostTrainingInferenceConfig({
            modelType,
            modelPaths: [], // filled in by the worker once training finishes (sleap-connect PR5w) — see buildLauncherTrainSpec's post_inference doc.
            inferenceTarget,
            videoIndex: "all",
            sampleCount,
          })
        : null;
      const spec = buildLauncherTrainSpec({
        labels,
        labelsPath,
        labelsContent,
        modelType,
        configs,
        postInference,
        project: projectTag(labelsPath),
      });
      await submitJobsOn(workerId, spec, { source: "worker-file" });
      toast.success(`Added to ${workerLabel} queue`, {
        description: `Train ${modelType.replace(/_/g, " ")} on ${basename(labelsPath)}`,
      });
      onSubmitted?.();
      setJustSubmitted(true);
    } catch (err) {
      toast.error("Couldn't submit job", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSubmitting(false);
    }
  };

  /** Submits standalone track job(s) against `modelDirs` — unlike `handleSubmit`'s `post_inference` (chained by the worker once training finishes), these model dirs are already known, so this calls `submitJobsOn` directly per spec `buildRunInferenceSpecs` returns (one, except "random sample", which returns one per video — see its own doc). */
  const handleSubmitInference = async () => {
    if (!labels || !labelsPath || modelDirs.length === 0) return;
    if (multiSkeletonBlock(labels, "Running inference")) return;
    setSubmitting(true);
    try {
      const config = buildPostTrainingInferenceConfig({
        modelType: inferModelType(modelHeadTypes) ?? "top_down",
        modelPaths: modelDirs,
        inferenceTarget,
        videoIndex: "all",
        sampleCount,
      });
      const specs = buildRunInferenceSpecs(labelsPath, modelDirs, config, labels);
      for (const spec of specs) {
        await submitJobsOn(workerId, spec, { source: "worker-file" });
      }
      toast.success(`Added to ${workerLabel} queue`, {
        description: `Inference on ${basename(labelsPath)}`,
      });
      onSubmitted?.();
      setJustSubmitted(true);
    } catch (err) {
      toast.error("Couldn't submit inference job", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[560px] max-h-[85vh] overflow-y-auto overflow-x-hidden">
        <DialogHeader>
          <DialogTitle className="text-sm">New job on {workerLabel}</DialogTitle>
          <DialogDescription className="text-xs">
            Starts a job on data that already lives on this worker.
          </DialogDescription>
        </DialogHeader>

        {justSubmitted ? (
          <div className="space-y-3">
            <div className="rounded-md border border-green-800 bg-green-950/40 p-3 text-xs text-green-300">
              Added to {workerLabel}&apos;s queue.
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setJustSubmitted(false)}>
                Add another
              </Button>
              <Button onClick={onClose}>Done</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 min-w-0">
            <div className="flex gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className={`flex-1 h-7 text-xs ${jobKind === "train" ? "border-primary" : ""}`}
                onClick={() => setJobKind("train")}
              >
                Train
              </Button>
              <Button
                variant="outline"
                size="sm"
                className={`flex-1 h-7 text-xs ${jobKind === "inference" ? "border-primary" : ""}`}
                onClick={() => setJobKind("inference")}
              >
                Inference
              </Button>
            </div>

            <div className="space-y-1.5">
              <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                Labels (on {workerLabel})
              </p>
              <div className="flex gap-2 min-w-0">
                <div className="flex-1 min-w-0 flex items-center h-8 px-2.5 border border-border rounded-md bg-muted/30">
                  {/* A long worker path gets its own horizontally scrollable
                      line (`overflow-x-auto` + `whitespace-nowrap`) rather
                      than `truncate` — the user asked to be able to scroll
                      to read the whole thing. `truncate` on the OUTER `flex`
                      div alone doesn't stop it widening the dialog either:
                      that div is itself a flex container (`items-center`),
                      so its text becomes an anonymous flex child with no
                      `min-width: 0` of its own, and `min-w-0` here (plus on
                      the row above) is what actually lets it shrink. */}
                  <div className="overflow-x-auto whitespace-nowrap font-mono text-xs">
                    {labelsPath ?? "No file selected"}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setBrowserTarget("slp");
                    setBrowserOpen(true);
                  }}
                >
                  Browse…
                </Button>
              </div>
              {loadingLabels && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Reading worker file…
                  {labelsProgress && (
                    <span className="tabular-nums">
                      {labelsProgress.stage} · {formatMB(labelsProgress.bytesRead)} MB read
                    </span>
                  )}
                </div>
              )}
              {labelsError && <p className="text-xs text-red-400">{labelsError}</p>}
              {labels && !loadingLabels && (
                <p className="text-xs text-muted-foreground">
                  {hasMultipleSkeletons(labels)
                    ? `${distinctSkeletonCount(labels)} skeletons`
                    : (labels.skeletons[0]?.name ?? "Skeleton")} · {labels.videos.length} video
                  {labels.videos.length === 1 ? "" : "s"} · {labels.labeledFrames.length} labeled frame
                  {labels.labeledFrames.length === 1 ? "" : "s"}
                </p>
              )}
              {labels && !loadingLabels && hasMultipleSkeletons(labels) && (
                <p className="text-xs text-amber-500">
                  {multiSkeletonMessage("Training")}
                </p>
              )}
              {videoCheck && !loadingLabels && (
                <>
                  {summarizeVideoCheck(videoCheck).map((line) => (
                    <p key={line} className="text-xs text-muted-foreground">
                      {line}
                    </p>
                  ))}
                  {missingVideos.length > 0 && (
                    <div className="space-y-1">
                      <p className="text-xs text-yellow-400">
                        {missingVideos.length} of {videoCheck.length} video{videoCheck.length === 1 ? "" : "s"} not
                        found on {workerLabel}:
                      </p>
                      {missingVideos.map((v) => (
                        <div
                          key={v.index}
                          className="flex items-center gap-2 h-7 px-2 border border-border rounded-md bg-muted/30 font-mono text-[11px]"
                        >
                          <span className="flex-1 min-w-0 truncate" title={v.path}>
                            {basename(v.path)}
                          </span>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 shrink-0 px-2 text-[11px] font-sans"
                            onClick={() => {
                              setBrowsingVideoIndex(v.index);
                              setBrowserTarget("locate");
                              setBrowserOpen(true);
                            }}
                          >
                            Locate on worker…
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                  {jobKind === "inference" && needsRepoint && (
                    <p className="text-xs text-yellow-400">
                      This file&apos;s video paths point to another computer, and inference reads them straight
                      from the file on {workerLabel}. Train on it (the training job saves a corrected copy, and
                      &quot;Run inference after training&quot; uses that), or fix the paths in the file.
                    </p>
                  )}
                  {jobKind === "train" && repointLosesEmbedded && (
                    <p className="text-xs text-yellow-400">
                      This file mixes embedded frames with videos that point to another computer, which
                      can&apos;t be corrected without losing the embedded frames. Fix the video paths in the
                      file, or move the videos to where it expects them.
                    </p>
                  )}
                </>
              )}
            </div>

            {jobKind === "train" ? (
              <>
                <div className="space-y-1.5">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                    Model type
                  </p>
                  <Select value={modelType} onValueChange={(v) => handleModelTypeChange(v as ModelType)}>
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MODEL_TYPE_OPTIONS.map((o) => (
                        <SelectItem key={o.value} value={o.value}>
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {trainVersionProblem && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400" data-testid="wizard-bbox-problem">
                      {trainVersionProblem}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                    Start config from
                  </p>
                  <Select
                    value={startFromValue}
                    onValueChange={(v) => {
                      if (v === "yaml") chooseYaml();
                      else if (v === "defaults") chooseDefaults();
                      else if (v.startsWith("past:")) {
                        const run = recentRunsForType.find((r) => r.runId === v.slice("past:".length));
                        if (run) void choosePastRun(run);
                      }
                    }}
                  >
                    <SelectTrigger className="h-8 text-xs w-full" disabled={seedingFromPast}>
                      <SelectValue placeholder="Choose a starting point…" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectLabel>Recent training runs ({modelTypeLabel})</SelectLabel>
                        {recentRunsForType.length > 0 ? (
                          labelPastRuns(recentRunsForType).map(({ run, primary, secondary }) => (
                            <PastRunSelectItem key={run.runId} run={run} primary={primary} secondary={secondary} />
                          ))
                        ) : (
                          <SelectItem value="_none" disabled>
                            No finished runs for {modelTypeLabel}
                          </SelectItem>
                        )}
                      </SelectGroup>
                      <SelectSeparator />
                      <SelectGroup>
                        <SelectLabel>From a file</SelectLabel>
                        <SelectItem value="yaml">Config file on {workerLabel}…</SelectItem>
                      </SelectGroup>
                      <SelectSeparator />
                      <SelectGroup>
                        <SelectLabel>Defaults</SelectLabel>
                        <SelectItem value="defaults">Baseline profile for {modelTypeLabel} (recommended)</SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 text-xs"
                    disabled={!labels || !configsReady}
                    onClick={() => setConfigDialogOpen(true)}
                  >
                    Edit hyperparameters…
                  </Button>
                  {!labels && (
                    <p className="text-[10px] text-muted-foreground">Pick a labels file first</p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={postInferenceEnabled}
                      onChange={(e) => setPostInferenceEnabled(e.target.checked)}
                    />
                    Run inference after training
                  </label>
                  {postInferenceEnabled && (
                    <div className="flex items-center gap-2 pl-5">
                      <Select value={inferenceTarget} onValueChange={setInferenceTarget}>
                        <SelectTrigger className="h-7 text-xs w-56">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {WORKER_FILE_INFERENCE_TARGETS.map((o) => (
                            <SelectItem key={o.value} value={o.value}>
                              {o.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {inferenceTarget === "random" && (
                        <NumberInput min={1} integer

                          value={sampleCount}
                          onCommit={(n) => setSampleCount(n)}
                          className="h-7 text-xs w-20"
                        />
                      )}
                    </div>
                  )}
                </div>

                {labels && labelsPath && (
                  <div className="flex flex-col gap-1 min-w-0 rounded-md border border-border bg-muted/30 p-2.5 text-xs">
                    <span>
                      {modelTypeLabel} · {configs.length} config
                      {configs.length === 1 ? "" : "s"}
                    </span>
                    <span
                      className="min-w-0 truncate text-muted-foreground font-mono"
                      title={`Labels: ${labelsPath}`}
                    >
                      Labels: {labelsPath}
                    </span>
                    <span className="text-muted-foreground">
                      Then: {postInferenceEnabled
                        ? `inference on ${WORKER_FILE_INFERENCE_TARGETS.find((o) => o.value === inferenceTarget)?.label.toLowerCase()}`
                        : "nothing"}
                    </span>
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="space-y-1.5">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Models</p>
                  <div className="space-y-1">
                    {completedRuns.map((run) => (
                      <Button
                        key={run.runId}
                        variant="outline"
                        size="sm"
                        className={`w-full justify-start h-8 text-xs ${selectedRunId === run.runId ? "border-primary" : ""}`}
                        disabled={loadingRunModels}
                        onClick={() => void chooseModelsFromRun(run)}
                      >
                        {run.modelTypes.join(" + ")} · {basename(run.labelsPath) || "—"} · {timeAgo(run.createdAt)}
                      </Button>
                    ))}
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full justify-start h-8 text-xs"
                      onClick={() => {
                        setBrowserTarget("model");
                        setBrowserOpen(true);
                      }}
                    >
                      Browse model folder on {workerLabel}…
                    </Button>
                  </div>
                  {inferenceVersionProblem && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400" data-testid="wizard-bbox-inference-problem">
                      {inferenceVersionProblem}
                    </p>
                  )}
                  {modelDirs.length > 0 && (
                    <div className="space-y-1">
                      {modelDirs.map((dir) => (
                        <div
                          key={dir}
                          className="flex items-center gap-2 h-7 px-2 border border-border rounded-md bg-muted/30 font-mono text-[11px]"
                        >
                          <span className="flex-1 min-w-0 truncate" title={dir}>
                            {dir}
                          </span>
                          <button
                            type="button"
                            aria-label={`Remove ${dir}`}
                            className="text-muted-foreground hover:text-foreground shrink-0"
                            onClick={() => removeModelDir(dir)}
                          >
                            &times;
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-1.5">
                  <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                    Inference on
                  </p>
                  <div className="flex items-center gap-2">
                    <Select value={inferenceTarget} onValueChange={setInferenceTarget}>
                      <SelectTrigger className="h-8 text-xs flex-1">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {WORKER_FILE_INFERENCE_TARGETS.map((o) => (
                          <SelectItem key={o.value} value={o.value}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {inferenceTarget === "random" && (
                      <NumberInput min={1} integer

                        value={sampleCount}
                        onCommit={(n) => setSampleCount(n)}
                        className="h-8 text-xs w-20"
                      />
                    )}
                  </div>
                </div>

                {labels && labelsPath && (
                  <div className="flex flex-col gap-1 min-w-0 rounded-md border border-border bg-muted/30 p-2.5 text-xs">
                    <span>
                      Inference · {modelDirs.length} model dir{modelDirs.length === 1 ? "" : "s"}
                    </span>
                    <span
                      className="min-w-0 truncate text-muted-foreground font-mono"
                      title={`Labels: ${labelsPath}`}
                    >
                      Labels: {labelsPath}
                    </span>
                    <span className="text-muted-foreground">
                      On: {WORKER_FILE_INFERENCE_TARGETS.find((o) => o.value === inferenceTarget)?.label.toLowerCase()}
                    </span>
                  </div>
                )}
              </>
            )}

            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button
                disabled={jobKind === "train" ? !canSubmit : !canSubmitInference}
                onClick={() => void (jobKind === "train" ? handleSubmit() : handleSubmitInference())}
              >
                {submitting ? "Adding…" : "Add to queue"}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>

      <RemoteFileBrowser
        open={browserOpen}
        onClose={() => setBrowserOpen(false)}
        onSelect={(path) => {
          if (browserTarget === "slp") void loadLabels(path);
          else if (browserTarget === "yaml") void handleYamlPicked(path);
          else if (browserTarget === "locate") {
            if (browsingVideoIndex !== null) void handleLocateVideo(browsingVideoIndex, path);
          } else handleModelFolderPicked(path);
        }}
        mounts={mounts}
        workerId={workerId}
        mode={browserTarget === "model" ? "directory" : "file"}
        fileFilter={browserTarget === "slp" ? ".slp" : browserTarget === "yaml" ? ".yaml" : undefined}
      />

      {configDialogOpen && labels && (
        <TrainingConfigDialog
          open={configDialogOpen}
          onClose={() => setConfigDialogOpen(false)}
          modelType={modelType}
          configs={configs}
          onUpdateSlot={onUpdateSlot}
          configActions={configActions}
          labelsOverride={labels}
          remoteFrame={remoteFrame}
          mode="worker-file"
          // Unreachable: TrainingConfigDialog hides its post-training-
          // inference controls entirely in mode="worker-file" (this wizard's
          // own toggle below owns that instead), so nothing ever reads or
          // calls these.
          inferenceTarget="nothing"
          onInferenceTargetChange={() => {}}
          remoteEnabled={false}
          onRemoteEnabledChange={() => {}}
          sampleCount={20}
          onSampleCountChange={() => {}}
          skipUserLabeled={false}
          onSkipUserLabeledChange={() => {}}
          existingPredictions="replace"
          onExistingPredictionsChange={() => {}}
          autoOpenWandb={dlgAutoOpenWandb}
          onAutoOpenWandbChange={setDlgAutoOpenWandb}
          exportFormat={dlgExportFormat}
          onExportFormatChange={setDlgExportFormat}
          useExportedForInference={dlgUseExportedForInference}
          onUseExportedForInferenceChange={setDlgUseExportedForInference}
        />
      )}
    </Dialog>
  );
}
