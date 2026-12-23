/**
 * Auto-detect trained sleap-nn models in a project's `models/` folder, so the
 * Inference panel can default to the most recently trained model per head
 * without the user manually browsing to it every time.
 *
 * Mirrors legacy SLEAP's `TrainingConfigsGetter` / `ConfigFileInfo.has_trained_model`
 * (sleap/gui/learning/configs.py): scan `{projectDir}/models/` one level deep,
 * keep only run dirs with a `training_config.yaml` AND a checkpoint file, and
 * prefer the most recently modified.
 *
 * File access is injectable so this is unit-testable without the Tauri runtime.
 */

import yaml from "js-yaml";
import { parseTrainingConfig } from "./metrics/loadModelMetrics";
import { PIPELINE_HEADS, PIPELINE_TYPE_LABELS, headLabel } from "./models/pipelines";
import { centroidMethodOf, cropModeOf, headTypeMatches, type CropMode } from "./bboxModels";
import { modelTargetOf, type ModelTarget } from "./models/library";
import { legacyHeadKey } from "./legacyTrainingConfig";
import type { PipelineType } from "@/stores/inferenceStore";

export interface ModelDirEntry {
  name: string;
  isDirectory: boolean;
}

/** Minimal filesystem surface this scanner needs (injectable for tests). */
export interface ModelFsAccess {
  readDir(path: string): Promise<ModelDirEntry[]>;
  readTextFile(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
  /** Last-modified time in epoch ms, or 0 if unavailable. */
  mtimeMs(path: string): Promise<number>;
}

/** Default reader backed by the Tauri fs plugin (desktop-only at runtime). */
function defaultFs(): ModelFsAccess {
  return {
    async readDir(path) {
      const { readDir } = await import("@tauri-apps/plugin-fs");
      const entries = await readDir(path);
      return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory }));
    },
    async readTextFile(path) {
      const { readTextFile } = await import("@tauri-apps/plugin-fs");
      return readTextFile(path);
    },
    async exists(path) {
      const { exists } = await import("@tauri-apps/plugin-fs");
      return exists(path);
    },
    async mtimeMs(path) {
      const { stat } = await import("@tauri-apps/plugin-fs");
      const info = await stat(path);
      return info.mtime ? info.mtime.getTime() : 0;
    },
  };
}

/** Join a directory and a filename using the directory's path separator. */
function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  const trimmed = dir.replace(/[/\\]+$/, "");
  return `${trimmed}${sep}${name}`;
}

/**
 * What a model folder holds:
 *  - `trained`: a sleap-nn training run (`training_config.yaml` + checkpoint).
 *  - `exported`: an `sleap-nn export` folder (`model.onnx` / `model.trt`).
 *  - `legacy`: a SLEAP 1.x model (`training_config.json` + `best_model.h5`).
 */
export type ModelKind = "trained" | "exported" | "legacy";

export interface DiscoveredModel {
  /** Path to the model's run directory — what `--model_paths` expects. */
  path: string;
  headKey: string;
  /**
   * How the model crops each instance (`preprocessing.crop_mode`): only
   * meaningful for centered-instance heads, where a box-crop model needs a box
   * detector in front of it. Optional so hand-built entries (tests, callers
   * without the YAML) still type-check; absent means unknown.
   */
  cropMode?: CropMode | null;
  /** `confmaps.centroid_method` of a crop model (`bbox_center`: trained to follow a box detector). */
  centroidMethod?: string | null;
  runName: string | null;
  mtimeMs: number;
  /**
   * Filename (not path) of the checkpoint to seed a Resume/Fine-tune from,
   * preferring `last.ckpt` (most recent epoch) over `best.ckpt` (best by
   * monitored metric, which sleap-nn's `ModelCheckpoint` always writes when
   * `save_top_k >= 1`), else the first other `*.ckpt` file found. `null` when
   * the folder has no `.ckpt` (an export, a legacy model, a safetensors run).
   */
  checkpointFile: string | null;
  /** Absent on hand-built entries, which count as `trained`. */
  kind?: ModelKind;
  /**
   * Whether `sleap-nn predict` can load the folder. A run loads from its
   * `best.ckpt` (or `model.safetensors`) only: one with just `last.ckpt`
   * (stopped before its first validation) can be resumed but not run.
   * Absent on hand-built entries, which count as runnable.
   */
  runnable?: boolean;
  /** Export folders inside a run (`exported/`, `exported_topdown/`, ...). */
  exports?: string[];
  /** What it was trained for (a skeleton, or box categories), from its config; absent when unknown. */
  target?: ModelTarget | null;
}

/** Pick the preferred checkpoint filename from a run directory's entries. */
function pickCheckpointFile(runEntries: ModelDirEntry[]): string | null {
  const ckptFiles = runEntries.filter((e) => !e.isDirectory && e.name.endsWith(".ckpt"));
  return (
    ckptFiles.find((e) => e.name === "last.ckpt")?.name ??
    ckptFiles.find((e) => e.name === "best.ckpt")?.name ??
    ckptFiles[0]?.name ??
    null
  );
}

/** The last path segment, either separator. */
function baseName(p: string): string {
  const parts = p.replace(/[/\\]+$/, "").split(/[/\\]/);
  return parts[parts.length - 1] || p;
}

/** Export folders sleap-nn writes inside a run: `exported/`, `exported_topdown/`, `exported_safetensors/`. */
const EXPORT_DIR = /^exported(_.+)?$/;

/**
 * Read one folder as a model, or `null` when it isn't one (no readable
 * config, no head). The one reader behind every scan here and behind
 * `readModelHead`, so every window agrees on what a model is.
 *
 * A folder with a config but no checkpoint is still returned (with
 * `checkpointFile: null`, `runnable: false`): a folder the user picked by
 * hand should still say what head it has. Scans leave those out.
 */
export async function readModelDir(
  dir: string,
  fs: ModelFsAccess = defaultFs()
): Promise<DiscoveredModel | null> {
  let entries: ModelDirEntry[] = [];
  try {
    entries = await fs.readDir(dir);
  } catch {
    // Fall back to `exists` checks below.
  }
  const has = async (name: string) =>
    entries.some((e) => e.name === name) || (await fs.exists(joinPath(dir, name)).catch(() => false));
  const mtime = () => fs.mtimeMs(dir).catch(() => 0);

  if (await has("training_config.yaml")) {
    let yamlText: string;
    try {
      yamlText = await fs.readTextFile(joinPath(dir, "training_config.yaml"));
    } catch {
      return null;
    }
    const cfg = parseTrainingConfig(yamlText);
    if (!cfg.headKey) return null;
    let cropMode: CropMode | null = null;
    let centroidMethod: string | null = null;
    let target: ModelTarget | null = null;
    try {
      const doc = yaml.load(yamlText);
      cropMode = cropModeOf(doc);
      centroidMethod = centroidMethodOf(doc);
      target = modelTargetOf(doc, cfg.headKey);
    } catch {
      // parseTrainingConfig already read it; unknown crop mode is fine.
    }
    const exported = (await has("model.onnx")) || (await has("model.trt"));
    const checkpointFile = exported ? null : pickCheckpointFile(entries);
    const runnable = exported || (await has("best.ckpt")) || (await has("model.safetensors"));
    const exports: string[] = [];
    for (const e of entries) {
      if (e.isDirectory && EXPORT_DIR.test(e.name) && (await fs.exists(joinPath(joinPath(dir, e.name), "export_metadata.json")).catch(() => false))) {
        exports.push(joinPath(dir, e.name));
      }
    }
    return {
      path: dir,
      kind: exported ? "exported" : "trained",
      headKey: cfg.headKey,
      cropMode,
      centroidMethod,
      runName: cfg.runName,
      mtimeMs: await mtime(),
      checkpointFile,
      runnable,
      exports,
      target,
    };
  }

  if ((await has("training_config.json")) && (await has("best_model.h5"))) {
    let headKey: string | null = null;
    try {
      const doc = JSON.parse(await fs.readTextFile(joinPath(dir, "training_config.json")));
      headKey = legacyHeadKey(doc && typeof doc === "object" ? (doc as Record<string, unknown>) : {});
    } catch {
      return null;
    }
    if (!headKey) return null;
    return {
      path: dir,
      kind: "legacy",
      headKey,
      runName: baseName(dir),
      mtimeMs: await mtime(),
      checkpointFile: null,
      runnable: true,
      exports: [],
    };
  }
  return null;
}

/**
 * Every model folder one level under each of `roots`, newest first and
 * de-duplicated by path: trained runs, exports and legacy SLEAP models.
 * Folders with a config but no checkpoint or weights (not trained) are left
 * out; a root that can't be listed is skipped.
 */
export async function scanModels(
  roots: string[],
  fs: ModelFsAccess = defaultFs()
): Promise<DiscoveredModel[]> {
  const seen = new Set<string>();
  const results: DiscoveredModel[] = [];
  for (const root of roots) {
    if (!root) continue;
    let entries: ModelDirEntry[];
    try {
      entries = await fs.readDir(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      const dir = joinPath(root, entry.name);
      if (seen.has(dir)) continue;
      const model = await readModelDir(dir, fs);
      if (!model || (!model.runnable && !model.checkpointFile)) continue;
      seen.add(dir);
      results.push(model);
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

/**
 * Trained runs in `{projectDir}/models/` (one level deep), most recently
 * trained first. Returns `[]` if there's no `models/` folder or it has no
 * trained runs. A run with only `last.ckpt` is listed (it can be resumed) but
 * marked not `runnable`.
 */
export async function findTrainedModels(
  projectDir: string,
  fs: ModelFsAccess = defaultFs()
): Promise<DiscoveredModel[]> {
  const modelsDir = joinPath(projectDir, "models");
  if (!(await fs.exists(modelsDir))) return [];
  return (await scanModels([modelsDir], fs)).filter((m) => m.kind === "trained");
}

/**
 * Head families each pipeline requires (lib/models/pipelines.ts), mirroring
 * legacy's `_get_head_names_for_pipeline`. Box pipelines use the head families
 * of `headTypeMatches` (lib/bboxModels.ts).
 */
export { PIPELINE_HEADS };


/**
 * Pick the most recently trained model for each head `pipeline` requires, in
 * head order, among models sleap-nn can load (`runnable`). Returns `[]` if any required head has no trained model — a
 * partial set can't run inference, so it's better left for the user to fill
 * in manually than to hand back an incomplete `--model_paths` list.
 */
export function pickModelsForPipeline(
  models: DiscoveredModel[],
  pipeline: PipelineType
): string[] {
  const heads = PIPELINE_HEADS[pipeline];
  const paths: string[] = [];
  for (const head of heads) {
    const match = models.find((m) => m.runnable !== false && headTypeMatches(head, m));
    if (!match) return [];
    paths.push(match.path);
  }
  return paths;
}

/**
 * The head a model directory was trained for, read from its
 * `training_config.yaml`, or `null` when it can't be read.
 */
export async function readModelHead(
  runDir: string,
  fs: ModelFsAccess = defaultFs()
): Promise<ModelHead | null> {
  const m = await readModelDir(runDir, fs);
  if (!m || m.kind === "legacy") return null;
  return { headKey: m.headKey, cropMode: m.cropMode ?? null, centroidMethod: m.centroidMethod ?? null, exported: m.kind === "exported" };
}

/**
 * The head a model directory was trained for, read from its
 * `training_config.yaml`, or `null` when it can't be read.
 */
export async function readModelHeadKey(
  runDir: string,
  fs: ModelFsAccess = defaultFs()
): Promise<string | null> {
  try {
    return parseTrainingConfig(await fs.readTextFile(joinPath(runDir, "training_config.yaml"))).headKey;
  } catch {
    return null;
  }
}

/** A model's head and, when known, its crop mode (what a pipeline slot needs). */
export interface ModelHead {
  headKey: string | null;
  cropMode?: CropMode | null;
  centroidMethod?: string | null;
  /** An `sleap-nn export` folder (`model.onnx` / `model.trt`), not a checkpoint run. */
  exported?: boolean;
}

/**
 * Why the chosen models can't run `pipeline`, or `null` when they can. Like
 * legacy SLEAP's `_validate_pipeline`, inference needs a trained model for
 * every head the pipeline uses. `headKeys` holds each model's head, `null`
 * where it is unknown (a worker path, or an unreadable config); then only the
 * number of models is checked.
 */
export function pipelineModelsProblem(
  pipeline: PipelineType,
  heads: (string | ModelHead | null)[]
): string | null {
  const required = PIPELINE_HEADS[pipeline];
  const label = headLabel;
  // Plain head keys still work; a ModelHead also carries the crop mode, so a
  // box-crop centered-instance model only fills a Box Crops slot.
  const headKeys = heads.map((h) => (h === null || typeof h === "string" ? h : h.headKey));
  const runs: ModelHead[] = heads
    .filter((h): h is string | ModelHead => h !== null)
    .map((h) => (typeof h === "string" ? { headKey: h, cropMode: null } : h));
  const needs = `${PIPELINE_TYPE_LABELS[pipeline]} needs ${required.length === 1 ? "a" : "these"} model${required.length === 1 ? "" : "s"}: ${required.map(label).join(" + ")}.`;
  if (headKeys.length === 0) return null;
  if (headKeys.length < required.length) return `${needs} Add the missing one.`;
  if (headKeys.some((h) => h == null)) return null;
  const missing = required.filter((h) => !runs.some((r) => headTypeMatches(h, r)));
  if (missing.length > 0) return `${needs} Missing: ${missing.map(label).join(", ")}.`;
  // sleap-nn runs given boxes through the crop model alone: it refuses a box
  // detector (or a second model) next to it.
  if (pipeline === "pose-from-boxes" && runs.length > 1) {
    const others = runs.filter((r) => !headTypeMatches("box_crop_model", r)).map((r) => label(r.headKey ?? "?"));
    const extra = others.length > 0 ? others.join(", ") : "a second pose model";
    return `${PIPELINE_TYPE_LABELS[pipeline]} runs one box-crop pose model on your boxes, with no other model. Remove ${extra}.`;
  }
  return null;
}
