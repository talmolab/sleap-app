/**
 * Spatial keypoint prompts for top-down centered-instance models (sleap-nn
 * 0.4, experimental). A keypoint-predicting box detector's points for an
 * instance are drawn into its crop as extra input maps; a zero-initialized
 * adapter adds them to the backbone, so the crop model learns which animal in a
 * crowded crop to pose. sleap-nn 0.4 takes them on plain ViTs
 * (`pretrained.prompt_channels`) and, new in 0.4 (#939), on hierarchical
 * backbones: the from-scratch UNet (`unet.prompt_channels`) and pretrained
 * CNNs, through a multi-scale `HierarchicalPromptAdapter`.
 *
 * Where they plug in (sleap-nn `release/0.4`):
 * - training: `data_config.preprocessing.prompt_*` (what to draw and how to
 *   corrupt it, sleap_nn/config/data_config.py), the backbone's
 *   `prompt_channels` (must equal the channels drawn), and
 *   `crop_pipeline: warp` with `crop_mode: bbox` (check_spatial_crop_options);
 * - inference: nothing to pass. `sleap-nn predict -m <detector> -m <instance>`
 *   draws each instance's prompt from the box detector's keypoints, matched to
 *   `prompt_nodes` by name, so the detector must predict them
 *   (`head_configs.bbox_detr.detr.keypoints`). Without them the prompt is
 *   empty and the model runs prompt-free (it trains with prompt dropout).
 */

/** `preprocessing.prompt_mode`. */
export type PromptMode = "keypoints" | "keypoints_neighbors";

/** A prompt node: a name, or alternatives (the first one a skeleton has is used). */
export type PromptNode = string | string[];

export interface PromptSettings {
  enabled: boolean;
  mode: PromptMode;
  /** `prompt_nodes`, one channel each. */
  nodes: PromptNode[];
  /** `prompt_edges`: `[start, end]` line channels (endpoints may be alternatives / midpoints, kept as read). */
  edges: unknown[];
  /** `prompt_symmetrize_pairs` (kept as read). */
  symmetrizePairs: unknown[] | null;
  /** `prompt_sigma`: Gaussian width in crop pixels (training and inference). */
  sigma: number;
  /** `prompt_vis_power`: power on stage-1 visibilities at inference. */
  visPower: number;
  // Training-time corruption (sleap-nn defaults).
  dropoutP: number;
  neighborDropoutP: number;
  maxNeighbors: number;
  kptDropP: number;
  jitterSigma: number;
  jitterTailSigma: number;
  jitterTailP: number;
  singleCorruptP: number;
  /** Box detector (DETR) also predicts the prompt nodes: `detr.keypoints.part_names`. */
  detectorKeypoints: boolean;
}

export const DEFAULT_PROMPT_SETTINGS: PromptSettings = {
  enabled: false,
  mode: "keypoints_neighbors",
  nodes: [],
  edges: [],
  symmetrizePairs: null,
  sigma: 16.0,
  visPower: 1.0,
  dropoutP: 0.3,
  neighborDropoutP: 0.5,
  maxNeighbors: 8,
  kptDropP: 0.1,
  jitterSigma: 0.06,
  jitterTailSigma: 0.14,
  jitterTailP: 0.25,
  singleCorruptP: 0.15,
  detectorKeypoints: true,
};

/** Backbones that take prompts in sleap-nn 0.4 (ConvNeXt / SwinT have no `prompt_channels`). */
export const PROMPT_BACKBONES = ["unet", "pretrained"] as const;

/** Channels the settings draw: (nodes + edges), doubled with neighbours. */
export function promptChannels(p: PromptSettings): number {
  if (!p.enabled) return 0;
  return (p.nodes.length + p.edges.length) * (p.mode === "keypoints_neighbors" ? 2 : 1);
}

/** A node entry as text: `a` or `a | b` for alternatives. */
export function promptNodeLabel(n: PromptNode): string {
  return Array.isArray(n) ? n.join(" | ") : n;
}

/** An edge entry as text: `a → b`, alternatives as `a | b`, midpoints as `mid(a, b)`. */
export function promptEdgeLabel(e: unknown): string {
  const end = (x: unknown): string => {
    if (typeof x === "string" || typeof x === "number") return String(x);
    if (Array.isArray(x)) return x.map((y) => (Array.isArray(y) ? `mid(${y.join(", ")})` : String(y))).join(" | ");
    return "?";
  };
  return Array.isArray(e) && e.length === 2 ? `${end(e[0])} → ${end(e[1])}` : JSON.stringify(e);
}

/** Node names the detector should predict: each entry's first name. */
export function promptNodeNames(p: PromptSettings): string[] {
  const names = p.nodes.map((n) => (Array.isArray(n) ? n[0] : n)).filter((n): n is string => typeof n === "string");
  return [...new Set(names)];
}

type Obj = Record<string, unknown>;
const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);

const LEGACY_MODES: Record<string, PromptMode> = { kpt4: "keypoints", kpt4_nbr: "keypoints_neighbors" };

/** Read prompt settings from a config's preprocessing (and its DETR head, for a detector config). */
export function readPromptSettings(preprocessing: Obj, headConfigs: Obj): PromptSettings {
  const d = DEFAULT_PROMPT_SETTINGS;
  const rawMode = typeof preprocessing.prompt_mode === "string" ? preprocessing.prompt_mode : null;
  const mode = rawMode ? (LEGACY_MODES[rawMode] ?? (rawMode as PromptMode)) : null;
  const detr = ((headConfigs.bbox_detr as Obj | null)?.detr ?? null) as Obj | null;
  const nodes = Array.isArray(preprocessing.prompt_nodes)
    ? (preprocessing.prompt_nodes.filter((n) => typeof n === "string" || Array.isArray(n)) as PromptNode[])
    : [];
  return {
    enabled: mode === "keypoints" || mode === "keypoints_neighbors",
    mode: mode === "keypoints" ? "keypoints" : d.mode,
    nodes,
    edges: Array.isArray(preprocessing.prompt_edges) ? preprocessing.prompt_edges : [],
    symmetrizePairs: Array.isArray(preprocessing.prompt_symmetrize_pairs) ? preprocessing.prompt_symmetrize_pairs : null,
    sigma: num(preprocessing.prompt_sigma, d.sigma),
    visPower: num(preprocessing.prompt_vis_power, d.visPower),
    dropoutP: num(preprocessing.prompt_dropout_p, d.dropoutP),
    neighborDropoutP: num(preprocessing.prompt_neighbor_dropout_p, d.neighborDropoutP),
    maxNeighbors: num(preprocessing.prompt_max_neighbors, d.maxNeighbors),
    kptDropP: num(preprocessing.prompt_kpt_drop_p, d.kptDropP),
    jitterSigma: num(preprocessing.prompt_jitter_sigma, d.jitterSigma),
    jitterTailSigma: num(preprocessing.prompt_jitter_tail_sigma, d.jitterTailSigma),
    jitterTailP: num(preprocessing.prompt_jitter_tail_p, d.jitterTailP),
    singleCorruptP: num(preprocessing.prompt_single_corrupt_p, d.singleCorruptP),
    detectorKeypoints: detr ? detr.keypoints != null : d.detectorKeypoints,
  };
}

/**
 * Write the prompt keys of a centered-instance config (in place): the
 * preprocessing keys, `crop_pipeline: warp`, and the active backbone block's
 * `prompt_channels` / `prompt_sigma` / `prompt_vis_power`. Off, it clears the
 * keys a config already has and leaves the others out, so a config without
 * prompts stays loadable by sleap-nn 0.3.
 */
export function writeInstancePrompts(preprocessing: Obj, backboneBlock: Obj | null, p: PromptSettings): void {
  if (p.enabled) {
    preprocessing.crop_pipeline = "warp";
    preprocessing.prompt_mode = p.mode;
    preprocessing.prompt_nodes = p.nodes;
    preprocessing.prompt_edges = p.edges.length > 0 ? p.edges : null;
    preprocessing.prompt_symmetrize_pairs = p.symmetrizePairs;
    preprocessing.prompt_sigma = p.sigma;
    preprocessing.prompt_vis_power = p.visPower;
    preprocessing.prompt_dropout_p = p.dropoutP;
    preprocessing.prompt_neighbor_dropout_p = p.neighborDropoutP;
    preprocessing.prompt_max_neighbors = Math.max(1, Math.round(p.maxNeighbors));
    preprocessing.prompt_kpt_drop_p = p.kptDropP;
    preprocessing.prompt_jitter_sigma = p.jitterSigma;
    preprocessing.prompt_jitter_tail_sigma = p.jitterTailSigma;
    preprocessing.prompt_jitter_tail_p = p.jitterTailP;
    preprocessing.prompt_single_corrupt_p = p.singleCorruptP;
    if (backboneBlock) {
      backboneBlock.prompt_channels = promptChannels(p);
      backboneBlock.prompt_sigma = p.sigma;
      backboneBlock.prompt_vis_power = p.visPower;
    }
  } else {
    if ("prompt_mode" in preprocessing) preprocessing.prompt_mode = null;
    if ("prompt_nodes" in preprocessing) preprocessing.prompt_nodes = null;
    if ("prompt_edges" in preprocessing) preprocessing.prompt_edges = null;
    if (backboneBlock && "prompt_channels" in backboneBlock) backboneBlock.prompt_channels = 0;
  }
}

/**
 * Write the detector side (in place) for a `bbox_detr` head: with prompts on
 * and `detectorKeypoints`, it predicts the prompt nodes
 * (`detr.keypoints.part_names`), which sleap-nn then draws as the crop
 * model's prompts. Otherwise its keypoints section is cleared if present.
 */
export function writeDetectorPromptKeypoints(detr: Obj, p: PromptSettings): void {
  const names = promptNodeNames(p);
  if (p.enabled && p.detectorKeypoints && names.length > 0) {
    const existing = detr.keypoints && typeof detr.keypoints === "object" ? (detr.keypoints as Obj) : {};
    detr.keypoints = { ...existing, part_names: names };
  } else if ("keypoints" in detr) {
    detr.keypoints = null;
  }
}

/**
 * Problems sleap-nn 0.4 would refuse, or that make prompts useless, as
 * messages for the user (empty when fine).
 */
export function promptProblems(
  p: PromptSettings,
  ctx: { backbone: string; cropMode: string; skeletonNodes: string[] },
): string[] {
  if (!p.enabled) return [];
  const problems: string[] = [];
  if (ctx.cropMode !== "bbox") problems.push("Prompts need box crops (Crop Mode: Box).");
  if (!(PROMPT_BACKBONES as readonly string[]).includes(ctx.backbone || "unet")) {
    problems.push("Prompts need a UNet or Pretrained backbone (ConvNeXt / Swin Transformer can't take them).");
  }
  if (p.nodes.length === 0) problems.push("Pick at least one prompt node.");
  if (ctx.skeletonNodes.length > 0) {
    const missing = p.nodes.filter((n) => {
      const alts = Array.isArray(n) ? n : [n];
      return !alts.some((a) => ctx.skeletonNodes.includes(a));
    });
    if (missing.length > 0) {
      problems.push(`Not in the skeleton: ${missing.map(promptNodeLabel).join(", ")}.`);
    }
  }
  return problems;
}
