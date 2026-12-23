/**
 * Box-detector model family (sleap-nn >= 0.3.5): which head keys are box
 * detectors, and how a trained run's head is matched to a config slot.
 *
 * sleap-nn has two detector heads (`BBOX_MODEL_TYPES` in
 * sleap_nn/config/model_config.py), `bbox_centernet` and `bbox_ssd`. The app
 * treats them as one slot ("bbox") whose detector style is picked by preset,
 * so a slot's head type is sometimes a family rather than one head key:
 *
 * - `"bbox"`: either detector head.
 * - `"centered_instance_bbox"`: a centered-instance model that crops each
 *   animal to its box (`data_config.preprocessing.crop_mode: bbox`), the second
 *   stage of sleap-nn's `topdown_bbox_*` pipelines.
 * - `"centered_instance"`: a centered-instance model with fixed-size crops (the
 *   classic top-down second stage). A box-crop model can't follow a centroid
 *   model (sleap-nn: "Box-scaled crops need a stage 1 that reports boxes"), so
 *   the two are kept apart.
 * - `"multi_class_topdown_bbox"` / `"multi_class_topdown"`: the same split for
 *   the multi-class (poses + identity) top-down model.
 *
 * A fixed-crop model can follow a detector too when it was trained on crops
 * centered on box centers (`centroid_method: bbox_center`, what the app writes
 * for a box pair's fixed-crop model), so that also fills a box family.
 *
 * Pure (no store / Tauri imports) so discovery and tests can use it.
 */
import { compareVersions } from "@/platform/inferenceArgs";
import { WORKER_ALL_TRACK_OPTIONS_FEATURE } from "@/lib/remoteInferenceSupport";
import { SLEAP_CONNECT_PRERELEASE_SPEC } from "@/lib/workerCommand";
import { BBOX_HEAD_KEYS } from "@/lib/models/pipelines";

/** sleap-nn head keys of the box-detector family. */
export { BBOX_HEAD_KEYS };

export type BboxHeadKey = (typeof BBOX_HEAD_KEYS)[number];

/** Whether a sleap-nn head key is a box detector. */
export function isBboxHeadKey(key: string | null | undefined): key is BboxHeadKey {
  return key === "bbox_centernet" || key === "bbox_ssd" || key === "bbox_detr";
}

/**
 * What a trained box model's saved `training_config.yaml` (parsed) says it
 * trained with (#659): the box source and padding, the box crops' size and
 * smallest window (sleap-nn fills both in when left on Auto), SSD's anchor
 * sizes and the detector's classes (filled in at training). Empty for other
 * models.
 */
export function describeBoxTraining(doc: unknown): { label: string; value: string }[] {
  const d = (doc ?? {}) as { data_config?: Record<string, unknown>; model_config?: { head_configs?: Record<string, unknown> } };
  const data = d.data_config ?? {};
  const pre = (data.preprocessing ?? {}) as Record<string, unknown>;
  const heads = d.model_config?.head_configs ?? {};
  const isDetector = BBOX_HEAD_KEY_LIST.some((k) => heads[k] != null);
  const boxCrops = pre.crop_mode === "bbox";
  if (!isDetector && !boxCrops) return [];
  const out: { label: string; value: string }[] = [];
  const SOURCE: Record<string, string> = { bboxes: "drawn boxes", instances: "boxes around poses", masks: "mask outlines", auto: "auto" };
  if (typeof data.bbox_source === "string") out.push({ label: "Training boxes", value: SOURCE[data.bbox_source] ?? data.bbox_source });
  if (typeof data.bbox_padding === "number") out.push({ label: "Box padding (px)", value: String(data.bbox_padding) });
  if (boxCrops) {
    if (typeof pre.crop_size === "number") out.push({ label: "Crop size (px)", value: String(pre.crop_size) });
    if (typeof pre.crop_bbox_min_size === "number") out.push({ label: "Min crop window (px)", value: String(Math.round(pre.crop_bbox_min_size)) });
  }
  const ssd = (heads.bbox_ssd as { ssd?: { anchor_sizes?: unknown } } | null | undefined)?.ssd;
  if (Array.isArray(ssd?.anchor_sizes)) out.push({ label: "SSD anchor sizes (px)", value: ssd.anchor_sizes.map((v) => (typeof v === "number" ? Math.round(v) : v)).join(", ") });
  const cats = detectorCategoriesOf(doc);
  if (cats.length > 0) out.push({ label: "Classes", value: cats.join(", ") });
  return out;
}

const BBOX_HEAD_KEY_LIST = ["bbox_centernet", "bbox_ssd", "bbox_detr"];

/**
 * A trained detector's classes, as its saved `training_config.yaml` (already
 * parsed) lists them (sleap-nn fills `categories` at training; a detector
 * trained on boxes with no category has `["object"]`). Empty when unknown.
 */
export function detectorCategoriesOf(doc: unknown): string[] {
  const heads = (doc as { model_config?: { head_configs?: Record<string, unknown> } } | null)?.model_config?.head_configs;
  const leaves: [string, string][] = [["bbox_centernet", "center"], ["bbox_ssd", "ssd"], ["bbox_detr", "detr"]];
  for (const [head, leaf] of leaves) {
    const cats = ((heads?.[head] as Record<string, { categories?: unknown }> | null | undefined)?.[leaf])?.categories;
    if (Array.isArray(cats)) return cats.filter((c): c is string => typeof c === "string");
  }
  return [];
}

/**
 * Set a detector training config's (already parsed) fixed classes on each
 * detector head it has: `categories` (sleap-nn 0.4 then skips boxes of other
 * categories), or `null` for sleap-nn to take every drawn box's category.
 * Returns whether the doc has a detector head.
 */
export function setDetectorCategories(doc: unknown, categories: readonly string[] | null): boolean {
  const heads = (doc as { model_config?: { head_configs?: Record<string, unknown> } } | null)?.model_config?.head_configs;
  if (!heads) return false;
  const leaves: [string, string][] = [["bbox_centernet", "center"], ["bbox_ssd", "ssd"], ["bbox_detr", "detr"]];
  let found = false;
  for (const [head, leaf] of leaves) {
    const h = heads[head];
    if (!h || typeof h !== "object") continue;
    const rec = h as Record<string, unknown>;
    if (!rec[leaf] || typeof rec[leaf] !== "object") rec[leaf] = {};
    (rec[leaf] as Record<string, unknown>).categories = categories ? [...categories] : null;
    found = true;
  }
  return found;
}

/** How a centered-instance model cuts its crops (`preprocessing.crop_mode`). */
export type CropMode = "fixed" | "bbox";

/**
 * The crop mode a training config's YAML (already parsed) sets. sleap-nn's
 * default, and the only option before 0.3.5, is `fixed`.
 */
export function cropModeOf(doc: unknown): CropMode {
  const pre = (doc as { data_config?: { preprocessing?: { crop_mode?: unknown } } } | null)
    ?.data_config?.preprocessing;
  return pre?.crop_mode === "bbox" ? "bbox" : "fixed";
}

/**
 * What a training config's YAML (already parsed) centers its crops on
 * (`confmaps.centroid_method` of its crop head), or null when unset.
 */
export function centroidMethodOf(doc: unknown): string | null {
  const heads = (doc as { model_config?: { head_configs?: Record<string, unknown> } } | null)?.model_config
    ?.head_configs;
  for (const key of ["centered_instance", "multi_class_topdown"]) {
    const confmaps = (heads?.[key] as { confmaps?: { centroid_method?: unknown } } | null | undefined)?.confmaps;
    if (typeof confmaps?.centroid_method === "string") return confmaps.centroid_method;
  }
  return null;
}

/** The crop-model head key of each box-pair family. */
const BOX_CROP_FAMILIES: Record<string, string> = {
  centered_instance_bbox: "centered_instance",
  multi_class_topdown_bbox: "multi_class_topdown",
};

/**
 * Whether a trained run (its active head key and, when known, its crop mode
 * and centroid method) can fill a slot of `headType` — a real head key, or
 * one of the families above. `cropMode: null` means unknown and matches
 * either kind of crop model.
 */
export function headTypeMatches(
  headType: string,
  run: { headKey: string | null; cropMode?: CropMode | null; centroidMethod?: string | null },
): boolean {
  const cropMode = run.cropMode ?? null;
  // "Poses on Boxes" (#659): either crop model trained to follow boxes.
  if (headType === "box_crop_model") {
    return (run.headKey === "centered_instance" || run.headKey === "multi_class_topdown") &&
      (cropMode !== "fixed" || run.centroidMethod === "bbox_center");
  }
  const boxFamilyHead = BOX_CROP_FAMILIES[headType];
  if (boxFamilyHead) {
    return run.headKey === boxFamilyHead && (cropMode !== "fixed" || run.centroidMethod === "bbox_center");
  }
  switch (headType) {
    case "bbox":
      return isBboxHeadKey(run.headKey);
    case "centered_instance":
    case "multi_class_topdown":
      return run.headKey === headType && cropMode !== "bbox";
    default:
      return run.headKey === headType;
  }
}

/** First sleap-nn that trains and runs box detectors. */
export const MIN_SLEAP_NN_BBOX_VERSION = "0.3.5";

/**
 * Why a worker can't train box models, or null when it can. `sleapNnVersion`
 * is what the worker reports in `worker.info` ("unknown" when sleap-nn isn't
 * installed or its version couldn't be read). Unlike a local run, an unknown
 * version is refused: a worker has nothing else to say it's ready, and a
 * too-old one only fails after the labels are uploaded.
 */
export function bboxRemoteProblem(sleapNnVersion: string | null | undefined): string | null {
  const raw = sleapNnVersion?.trim() ?? "";
  // The release numbers only: a 0.3.5 pre-release or dev build counts as 0.3.5.
  const core = raw.replace(/^v/i, "").match(/^\d+(\.\d+)*/)?.[0];
  if (core && compareVersions(core, MIN_SLEAP_NN_BBOX_VERSION) >= 0) return null;
  const has = core ? `has sleap-nn ${raw}` : "didn't report its sleap-nn version";
  return (
    `Box models need sleap-nn ${MIN_SLEAP_NN_BBOX_VERSION} or newer on the worker, which ${has}. ` +
    `On the worker, run: uv tool install "${SLEAP_CONNECT_PRERELEASE_SPEC}" --torch-backend auto --reinstall ` +
    `(or uv tool upgrade sleap-nn if it's installed on its own), then restart the worker.`
  );
}

/** `worker.info.features` entry: the worker runs box models' inference with `sleap-nn predict`. */
export const BBOX_INFERENCE_FEATURE = "bbox_inference";

/**
 * Why a worker can't run inference with box models, or null when it can.
 * Older sleap-connect workers run every inference job as `sleap-nn track`,
 * which refuses box detectors (alone or as a top-down first stage), so the
 * job would fail only after it starts. Both `bbox_inference` and
 * `track_options_v2` (sleap-connect >= 0.1.0a0) run box inference with
 * `sleap-nn predict`.
 */
export function bboxRemoteInferenceProblem(features: readonly string[] | null | undefined): string | null {
  if (
    features?.includes(BBOX_INFERENCE_FEATURE) ||
    features?.includes(WORKER_ALL_TRACK_OPTIONS_FEATURE)
  ) {
    return null;
  }
  return (
    "This worker's sleap-connect can't run inference with box models yet. " +
    `On the worker, run: uv tool install "${SLEAP_CONNECT_PRERELEASE_SPEC}" --torch-backend auto --reinstall, ` +
    `then restart it. Or run inference on this computer.`
  );
}
