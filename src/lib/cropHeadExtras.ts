/**
 * Experimental extra heads of a centered-instance model (sleap-nn 0.4,
 * `CenteredInstanceConfMapsConfig` in sleap_nn/config/model_config.py), and
 * the SimCC coordinate decoder of a plain-ViT one:
 *
 * - ProbPose (0.4.0a1): per node, calibrated probabilities that the point is
 *   in the crop / visible / outside it; at inference `--probpose_threshold`
 *   drops points it calls absent. Optional expected-OKS score per crop.
 * - Cosine head (0.4.0a1): a cosine-similarity 1x1 output conv.
 * - ImCorr (0.4.0a2): local sub-pixel coordinate refinement.
 * - Chirality (0.4.0a2; feature source and positive weight 0.4.0a3): a
 *   handedness logit; view-factored training permutes bilateral channels by
 *   the predicted handedness (`--chirality_view` at inference).
 * - SimCC (0.4.0a3): `pretrained.vit_decoder: "simcc_a:HxW"` / `"simcc_b:HxW"`,
 *   1-D coordinate classification for crops of exactly H x W, at output
 *   stride 16 / 8 (token stride 16).
 *
 * Each group's keys are written only when it is on, or when the config
 * already has them (then the off value is written), so a config without them
 * stays loadable by older sleap-nn.
 */

import { comparePep440Versions } from "@/lib/sleapNnVersion";

export type ChiralityFeatureSource = "decoder" | "encoder";
export type SimccVariant = "simcc_a" | "simcc_b";

export interface CropHeadExtras {
  probpose: boolean;
  probposeLossWeight: number;
  probposeEoks: boolean;
  probposeEoksLossWeight: number;
  cosine: boolean;
  cosineScale: number;
  imcorr: boolean;
  imcorrProjChannels: number;
  imcorrWindow: number;
  imcorrHiddenDim: number;
  imcorrMaxOffset: number;
  imcorrLossWeight: number;
  chirality: boolean;
  chiralityViewFactored: boolean;
  chiralityLossWeight: number;
  /** Node names (sleap-nn also takes indices; read as strings). */
  chiralityAnteriorNode: string | null;
  chiralityPosteriorNode: string | null;
  /** `[left, right]` node-name pairs. */
  chiralityBilateralPairs: [string, string][] | null;
  chiralityFeatureSource: ChiralityFeatureSource;
  chiralityPosWeight: number;
}

/** sleap-nn's attrs defaults. */
export const DEFAULT_CROP_HEAD_EXTRAS: CropHeadExtras = {
  probpose: false,
  probposeLossWeight: 0.002,
  probposeEoks: false,
  probposeEoksLossWeight: 0.002,
  cosine: false,
  cosineScale: 1.5,
  imcorr: false,
  imcorrProjChannels: 16,
  imcorrWindow: 5,
  imcorrHiddenDim: 32,
  imcorrMaxOffset: 4.0,
  imcorrLossWeight: 0.01,
  chirality: false,
  chiralityViewFactored: false,
  chiralityLossWeight: 0.0005,
  chiralityAnteriorNode: null,
  chiralityPosteriorNode: null,
  chiralityBilateralPairs: null,
  chiralityFeatureSource: "decoder",
  chiralityPosWeight: 1.0,
};

/** First sleap-nn with each group's keys. */
export const MIN_SLEAP_NN_PROBPOSE_VERSION = "0.4.0a1";
export const MIN_SLEAP_NN_IMCORR_CHIRALITY_VERSION = "0.4.0a2";
export const MIN_SLEAP_NN_CHIRALITY_SOURCE_SIMCC_VERSION = "0.4.0a3";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const nodeName = (v: unknown): string | null => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);

/** The confmaps block of a centered-instance head, or null for any other head. */
function centeredConfmaps(headConfigs: Obj | null | undefined): Obj | null {
  return obj(obj(headConfigs?.centered_instance)?.confmaps);
}

export function readCropHeadExtras(headConfigs: Obj | null | undefined): CropHeadExtras {
  const D = DEFAULT_CROP_HEAD_EXTRAS;
  const c = centeredConfmaps(headConfigs);
  if (!c) return D;
  const pairs = Array.isArray(c.chirality_bilateral_pairs)
    ? c.chirality_bilateral_pairs
        .filter((p): p is unknown[] => Array.isArray(p) && p.length === 2)
        .map((p) => [nodeName(p[0]), nodeName(p[1])])
        .filter((p): p is [string, string] => p[0] !== null && p[1] !== null)
    : null;
  return {
    probpose: c.probpose_head === true,
    probposeLossWeight: num(c.probpose_loss_weight, D.probposeLossWeight),
    probposeEoks: c.probpose_eoks_head === true,
    probposeEoksLossWeight: num(c.probpose_eoks_loss_weight, D.probposeEoksLossWeight),
    cosine: c.cosine_head === true,
    cosineScale: num(c.cosine_scale, D.cosineScale),
    imcorr: c.imcorr_head === true,
    imcorrProjChannels: num(c.imcorr_proj_channels, D.imcorrProjChannels),
    imcorrWindow: num(c.imcorr_window, D.imcorrWindow),
    imcorrHiddenDim: num(c.imcorr_hidden_dim, D.imcorrHiddenDim),
    imcorrMaxOffset: num(c.imcorr_max_offset, D.imcorrMaxOffset),
    imcorrLossWeight: num(c.imcorr_loss_weight, D.imcorrLossWeight),
    chirality: c.chirality_head === true,
    chiralityViewFactored: c.chirality_view_factored === true,
    chiralityLossWeight: num(c.chirality_loss_weight, D.chiralityLossWeight),
    chiralityAnteriorNode: nodeName(c.chirality_anterior_node),
    chiralityPosteriorNode: nodeName(c.chirality_posterior_node),
    chiralityBilateralPairs: pairs && pairs.length > 0 ? pairs : null,
    chiralityFeatureSource: c.chirality_feature_source === "encoder" ? "encoder" : "decoder",
    chiralityPosWeight: num(c.chirality_pos_weight, D.chiralityPosWeight),
  };
}

/** Write `fields` when `on`, or when the config already has any of them (then as given, i.e. off). */
function writeGroup(c: Obj, on: boolean, fields: Obj): void {
  if (!on && !Object.keys(fields).some((k) => k in c)) return;
  Object.assign(c, fields);
}

/** Write the extras into `head_configs` (in place). Only a centered-instance head takes them. */
export function writeCropHeadExtras(headConfigs: Obj | null | undefined, x: CropHeadExtras): void {
  const c = centeredConfmaps(headConfigs);
  if (!c) return;
  writeGroup(c, x.probpose, {
    probpose_head: x.probpose,
    probpose_loss_weight: x.probposeLossWeight,
    probpose_eoks_head: x.probpose && x.probposeEoks,
    probpose_eoks_loss_weight: x.probposeEoksLossWeight,
  });
  writeGroup(c, x.cosine, { cosine_head: x.cosine, cosine_scale: x.cosineScale });
  writeGroup(c, x.imcorr, {
    imcorr_head: x.imcorr,
    imcorr_proj_channels: Math.max(1, Math.round(x.imcorrProjChannels)),
    imcorr_window: oddWindow(x.imcorrWindow),
    imcorr_hidden_dim: Math.max(1, Math.round(x.imcorrHiddenDim)),
    imcorr_max_offset: x.imcorrMaxOffset,
    imcorr_loss_weight: x.imcorrLossWeight,
  });
  writeGroup(c, x.chirality, {
    chirality_head: x.chirality,
    chirality_view_factored: x.chirality && x.chiralityViewFactored,
    chirality_loss_weight: x.chiralityLossWeight,
    chirality_anterior_node: x.chiralityAnteriorNode,
    chirality_posterior_node: x.chiralityPosteriorNode,
    chirality_bilateral_pairs: x.chiralityBilateralPairs && x.chiralityBilateralPairs.length > 0 ? x.chiralityBilateralPairs : null,
  });
  // 0.4.0a3 keys: only when changed from sleap-nn's default (or already in the file), so 0.4.0a2 still parses.
  writeGroup(c, x.chirality && x.chiralityFeatureSource !== "decoder", { chirality_feature_source: x.chiralityFeatureSource });
  writeGroup(c, x.chirality && x.chiralityPosWeight !== 1.0, { chirality_pos_weight: x.chiralityPosWeight });
}

/** The ImCorr window must be odd. */
function oddWindow(n: number): number {
  const w = Math.max(1, Math.round(n));
  return w % 2 === 1 ? w : w + 1;
}

// ── SimCC (a plain-ViT `vit_decoder`) ─────────────────────────────

/** `vit_decoder` → its SimCC variant, or null when it isn't one. */
export function simccVariant(decoder: string | null | undefined): SimccVariant | null {
  const base = decoder?.trim().toLowerCase().split(":", 1)[0];
  return base === "simcc_a" || base === "simcc_b" ? base : null;
}

/** The output stride sleap-nn requires of a SimCC variant (token stride 16). */
export function simccOutputStride(variant: SimccVariant): number {
  return variant === "simcc_b" ? 8 : 16;
}

/**
 * A SimCC `vit_decoder` for square crops of `cropSize`, keeping any other
 * option suffix (`:s2`, `:k16`, `:ubilinear`) of `previous`.
 */
export function simccDecoder(variant: SimccVariant, cropSize: number, previous?: string | null): string {
  const suffix = (previous && simccVariant(previous) ? previous.split(":").slice(1) : []).filter(
    (t) => !/^\d+x\d+$/i.test(t.trim()),
  );
  return [variant, `${cropSize}x${cropSize}`, ...suffix].join(":");
}

/**
 * Keep a SimCC decoder's crop size in step with the config's crop size (in
 * place on the `pretrained` block): sleap-nn needs crops of exactly H x W.
 */
export function syncSimccCropSize(pretrainedBlock: Obj | null | undefined, cropSize: number | null): void {
  const decoder = pretrainedBlock?.vit_decoder;
  if (!pretrainedBlock || typeof decoder !== "string" || cropSize == null) return;
  const variant = simccVariant(decoder);
  if (variant) pretrainedBlock.vit_decoder = simccDecoder(variant, cropSize, decoder);
}

// ── Checks ────────────────────────────────────────────────────────

/** What sleap-nn refuses (or what would train nothing), as messages; empty when fine. */
export function cropHeadExtrasProblems(
  x: CropHeadExtras,
  ctx: { skeletonNodes?: string[]; simcc?: SimccVariant | null; cropSize?: number | null; maxStride?: number | null; outputStride?: number } = {},
): string[] {
  const problems: string[] = [];
  const nodes = ctx.skeletonNodes;
  const missing = (n: string | null) => n !== null && nodes !== undefined && nodes.length > 0 && !nodes.includes(n);
  if (x.chirality) {
    if (!x.chiralityAnteriorNode || !x.chiralityPosteriorNode) {
      problems.push("The chirality head needs a front and a back node (they define the body axis).");
    } else if (x.chiralityAnteriorNode === x.chiralityPosteriorNode) {
      problems.push("The chirality front and back nodes must differ.");
    }
    for (const n of [x.chiralityAnteriorNode, x.chiralityPosteriorNode, ...(x.chiralityBilateralPairs ?? []).flat()]) {
      if (missing(n)) problems.push(`Chirality node "${n}" isn't in the skeleton.`);
    }
    if (x.chiralityViewFactored && !(x.chiralityBilateralPairs && x.chiralityBilateralPairs.length > 0)) {
      problems.push("View-factored chirality needs left/right node pairs.");
    }
  }
  if (ctx.simcc) {
    if (ctx.cropSize == null) {
      problems.push("A SimCC decoder reads crops of one exact size: turn off Auto crop size and set one.");
    } else if (ctx.maxStride && ctx.cropSize % ctx.maxStride !== 0) {
      problems.push(`The SimCC crop size (${ctx.cropSize}) must be a multiple of the max stride (${ctx.maxStride}).`);
    }
    const stride = simccOutputStride(ctx.simcc);
    if (ctx.outputStride !== undefined && ctx.outputStride !== stride) {
      problems.push(`SimCC ${ctx.simcc === "simcc_b" ? "B" : "A"} needs Output Stride ${stride}.`);
    }
  }
  return problems;
}

/** Whether the extras (or SimCC) are in use at all. */
export function usesCropHeadExtras(x: CropHeadExtras | undefined, decoder?: string | null): boolean {
  return !!x && (x.probpose || x.cosine || x.imcorr || x.chirality || !!simccVariant(decoder));
}

/** The newest sleap-nn feature in use, as [version, what], or null. */
export function cropHeadExtrasMinVersion(
  x: CropHeadExtras | undefined,
  decoder?: string | null,
): { version: string; what: string } | null {
  if (!x) x = DEFAULT_CROP_HEAD_EXTRAS;
  if (simccVariant(decoder)) return { version: MIN_SLEAP_NN_CHIRALITY_SOURCE_SIMCC_VERSION, what: "The SimCC decoder" };
  if (x.chirality && (x.chiralityFeatureSource !== "decoder" || x.chiralityPosWeight !== 1.0)) {
    return { version: MIN_SLEAP_NN_CHIRALITY_SOURCE_SIMCC_VERSION, what: "Chirality feature source / positive weight" };
  }
  if (x.imcorr) return { version: MIN_SLEAP_NN_IMCORR_CHIRALITY_VERSION, what: "The ImCorr head" };
  if (x.chirality) return { version: MIN_SLEAP_NN_IMCORR_CHIRALITY_VERSION, what: "The chirality head" };
  if (x.probpose) return { version: MIN_SLEAP_NN_PROBPOSE_VERSION, what: "The ProbPose head" };
  if (x.cosine) return { version: MIN_SLEAP_NN_PROBPOSE_VERSION, what: "The cosine head" };
  return null;
}

/** Why a sleap-nn of `version` can't train these extras, or null. An unknown version passes. */
export function cropHeadExtrasVersionProblem(
  x: CropHeadExtras | undefined,
  decoder: string | null | undefined,
  version: string | null | undefined,
): string | null {
  const need = cropHeadExtrasMinVersion(x, decoder);
  if (!need) return null;
  const cmp = comparePep440Versions(version, need.version);
  if (cmp === null || cmp >= 0) return null;
  return `${need.what} needs sleap-nn ${need.version} or newer (this one has ${version}).`;
}
