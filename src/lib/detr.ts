/**
 * DETR box detectors (`bbox_detr`, sleap-nn 0.4; #659): the input-size and
 * box-padding rules of sleap-nn's config generator, the token stride of a
 * DETR backbone, and the checks sleap-nn applies before training.
 *
 * Pure (no store / Tauri imports).
 */
import { PredictedInstance, type Labels } from "@talmolab/sleap-io.js";
import yaml from "js-yaml";

/** ViT patch size (the DETR token stride) of every sleap-nn DETR preset. */
export const DETR_PATCH_SIZE = 16;
/** Input sides are rounded to multiples of this (the presets' `max_stride`). */
export const DETR_SIZE_MULTIPLE = 32;

/** Animal sizes (`sqrt(w * h)` of the training boxes) and the largest frame. */
export interface DetrSizeStats {
  /** 5th percentile of the box sizes. */
  small: number;
  median: number;
  frameHeight: number;
  frameWidth: number;
  /** How many boxes the sizes come from. */
  count: number;
}

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Sizes of the boxes a detector trains on: the drawn (user) boxes when the
 * project has any, as sleap-nn's `bbox_source: auto` does, else the tight box
 * of each user pose's visible points. `null` when there are none.
 */
export function detrSizeStats(labels: Labels | null): DetrSizeStats | null {
  if (!labels) return null;
  const drawn: number[] = [];
  const poses: number[] = [];
  for (const lf of labels.labeledFrames) {
    for (const b of lf.bboxes) {
      if (!b.isPredicted && b.width > 0 && b.height > 0) drawn.push(Math.sqrt(b.width * b.height));
    }
    for (const inst of lf.instances) {
      if (inst instanceof PredictedInstance || inst.isEmpty) continue;
      const box = inst.toBbox({ mode: "tight", padding: 0 });
      if (box.width > 0 && box.height > 0) poses.push(Math.sqrt(box.width * box.height));
    }
  }
  const sizes = (drawn.length > 0 ? drawn : poses).sort((a, b) => a - b);
  if (sizes.length === 0) return null;
  let frameHeight = 0;
  let frameWidth = 0;
  for (const v of labels.videos) {
    const shape = v.shape;
    if (shape) {
      frameHeight = Math.max(frameHeight, shape[1] ?? 0);
      frameWidth = Math.max(frameWidth, shape[2] ?? 0);
    }
  }
  if (!(frameHeight > 0 && frameWidth > 0)) return null;
  return { small: percentile(sizes, 0.05), median: percentile(sizes, 0.5), frameHeight, frameWidth, count: sizes.length };
}

/**
 * Box padding for DETR training boxes made from poses: 5% of the median
 * animal size (sleap-nn's `detr_bbox_padding`), since keypoints sit inside
 * the animal's outline.
 */
export function detrBboxPadding(stats: DetrSizeStats): number {
  return Math.round(0.05 * stats.median);
}

export interface DetrResolution {
  maxHeight: number;
  maxWidth: number;
  /** How wide (in tokens) small and median animals end up. */
  smallTokens: number;
  medianTokens: number;
  /** The animals would need a larger input than the 1280 px cap. */
  needsTiling: boolean;
}

/**
 * sleap-nn's `recommend_detr_resolution`: the smallest letterbox size at
 * which small animals are 3 tokens wide and the median one 4, never above the
 * native resolution, the longer side rounded up to a multiple of 32 between
 * 384 and 1280 px. Padding (px per side) is added to the animal sizes first.
 */
export function recommendDetrResolution(stats: DetrSizeStats, bboxPadding = 0): DetrResolution {
  const minTokens = 3;
  const targetTokens = 4;
  const minSide = 384;
  const maxSideCap = 1280;
  const m = DETR_SIZE_MULTIPLE;
  const longSide = Math.max(stats.frameHeight, stats.frameWidth);
  const small = Math.max(stats.small + 2 * bboxPadding, 1);
  const median = Math.max(stats.median + 2 * bboxPadding, small);
  const want = Math.max((minTokens * DETR_PATCH_SIZE) / small, (targetTokens * DETR_PATCH_SIZE) / median);
  let scale = Math.min(1, want);
  let side = Math.ceil((longSide * scale) / m) * m;
  side = Math.max(side, Math.min(minSide, Math.ceil(longSide / m) * m));
  const needsTiling = side > maxSideCap;
  side = Math.min(side, maxSideCap);
  scale = Math.min(1, side / longSide);
  const fit = (n: number) => Math.max(m, Math.ceil((n * scale) / m) * m);
  return {
    maxHeight: fit(stats.frameHeight),
    maxWidth: fit(stats.frameWidth),
    smallTokens: (small * scale) / DETR_PATCH_SIZE,
    medianTokens: (median * scale) / DETR_PATCH_SIZE,
    needsTiling,
  };
}

/** The DETR augmentation's crop branch for an input size (sleap-nn's config generator rule). */
export function detrCropAugmentation(maxHeight: number, maxWidth: number): { shortest_sides: number[]; crop_range: number[] } {
  const short = Math.round(Math.min(maxHeight, maxWidth));
  return { shortest_sides: [short], crop_range: [Math.round((short * 2) / 3), short] };
}

/**
 * What input sides must be multiples of for a DETR backbone block (parsed
 * YAML `model_config.backbone_config`): patch × windows for RF-DETR's windowed
 * DINOv2, the token stride (16) for a pretrained ViT.
 */
export function detrInputMultiple(backboneConfig: unknown): number {
  const bc = (backboneConfig ?? {}) as Record<string, Record<string, unknown> | null>;
  const win = bc.dinov2_windowed;
  if (win) {
    const patch = typeof win.patch_size === "number" ? win.patch_size : DETR_PATCH_SIZE;
    const windows = typeof win.num_windows === "number" ? win.num_windows : 2;
    return patch * windows;
  }
  const pre = bc.pretrained;
  if (pre && typeof pre.token_stride === "number") return pre.token_stride;
  return DETR_PATCH_SIZE;
}

/** The DETR settings sleap-nn checks before training. */
export interface DetrSettings {
  maxHeight: number | null;
  maxWidth: number | null;
  scale: number;
  numQueries: number | null;
  /** From `detrInputMultiple`. */
  inputMultiple: number;
}

/** Why sleap-nn would refuse these DETR settings, or null. */
export function detrProblem(s: DetrSettings): string | null {
  if (s.scale !== 1) return "A DETR detector sizes frames with its input size: set Input scale to 1.";
  if (!s.maxHeight || !s.maxWidth) return "A DETR detector needs an input size (height and width).";
  if (s.maxHeight % s.inputMultiple !== 0 || s.maxWidth % s.inputMultiple !== 0) {
    return `The DETR input size must be a multiple of ${s.inputMultiple} on each side for this backbone.`;
  }
  const tokens = (s.maxHeight / DETR_PATCH_SIZE) * (s.maxWidth / DETR_PATCH_SIZE);
  if (s.numQueries != null && s.numQueries > tokens) {
    return `${s.numQueries} queries is more than the ${tokens} tokens of a ${s.maxHeight} × ${s.maxWidth} input: use fewer queries or a larger input.`;
  }
  return null;
}

/** RF-DETR's Apache-2.0 checkpoints (`sleap-nn import-rfdetr`), their preset and training resolution. */
export const RFDETR_SIZES = [
  { size: "nano", label: "RF-DETR-N", preset: "baseline.bbox_detr_rfdetr_n.yaml", resolution: 384 },
  { size: "small", label: "RF-DETR-S", preset: "baseline.bbox_detr_rfdetr_s.yaml", resolution: 512 },
  { size: "medium", label: "RF-DETR-M", preset: "baseline.bbox_detr.yaml", resolution: 576 },
  { size: "large", label: "RF-DETR-L", preset: "baseline.bbox_detr_rfdetr_l.yaml", resolution: 704 },
] as const;

export type RfdetrSize = (typeof RFDETR_SIZES)[number]["size"];

/** `sleap-nn import-rfdetr …` argv (without the program). */
export function buildImportRfdetrArgs(size: RfdetrSize | string, outputDir: string): string[] {
  return ["import-rfdetr", size, "--output", outputDir];
}

/**
 * Parse a class mapping typed as `new: source` pairs (comma or newline
 * separated) into `init_from.node_map`. `__extra__` is never mapped (sleap-nn
 * warns against it). Empty → null.
 */
export function parseClassMapping(text: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const part of text.split(/[,\n]/)) {
    const [k, v] = part.split(":").map((x) => x?.trim() ?? "");
    if (k && v && k !== "__extra__") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** The inverse of `parseClassMapping`. */
export function formatClassMapping(map: Record<string, string> | null | undefined): string {
  return map ? Object.entries(map).map(([k, v]) => `${k}: ${v}`).join(", ") : "";
}

/**
 * `detrProblem` for a training config of the app (a DETR detector's), or null
 * for any other config. `hyperparams` are what the app will write.
 */
export function detrConfigProblem(cf: {
  modelType: string;
  content: string;
  hyperparams: { maxHeight: number | null; maxWidth: number | null; scale: number; detrNumQueries: number | null };
}): string | null {
  if (cf.modelType !== "bbox_detr") return null;
  let backboneConfig: unknown = null;
  try {
    backboneConfig = (yaml.load(cf.content) as { model_config?: { backbone_config?: unknown } } | null)?.model_config?.backbone_config;
  } catch {
    /* unparseable: default stride */
  }
  return detrProblem({
    maxHeight: cf.hyperparams.maxHeight,
    maxWidth: cf.hyperparams.maxWidth,
    scale: cf.hyperparams.scale,
    numQueries: cf.hyperparams.detrNumQueries,
    inputMultiple: detrInputMultiple(backboneConfig),
  });
}
