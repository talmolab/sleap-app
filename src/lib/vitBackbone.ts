/**
 * sleap-nn 0.4's pretrained backbones as the app edits them: the
 * `backbone_config.pretrained` block (HuggingFace / timm encoders, plain ViTs
 * with their pyramid neck and decoder) and `backbone_config.dinov2_windowed`
 * (RF-DETR's windowed DINOv2, `bbox_detr` only), plus the optimizer keys that
 * go with fine-tuning one (`trainer_config.optimizer.encoder_lr_scale` /
 * `layer_decay`).
 *
 * Field names, defaults and allowed values follow sleap-nn `release/0.4`:
 * `PretrainedConfig` / `Dinov2WindowedConfig` in sleap_nn/config/model_config.py,
 * `OptimizerConfig` in sleap_nn/config/trainer_config.py, and
 * docs/guides/pretrained-backbones.md ("ViT knobs"). Keys the app doesn't edit
 * (layers, neck_channels, image_mean, revision, the experimental vit_* knobs)
 * are kept as they are in the YAML.
 */

/** `pretrained.vit_neck`. */
export type VitNeck = "dpt" | "sfp";

/** `pretrained.vit_decoder` values the app offers (a YAML's other values, e.g. `simcc_b:320x192`, are kept). */
export const VIT_DECODERS = ["unet", "classic", "simple", "pixshuf_s4", "pixshuf_s4_s8"] as const;
export type VitDecoderOption = (typeof VIT_DECODERS)[number];

export const VIT_DECODER_LABELS: Record<VitDecoderOption, string> = {
  unet: "Pyramid neck + UNet decoder",
  classic: "ViTPose classic (deconv)",
  simple: "ViTPose simple (bilinear)",
  pixshuf_s4: "Pixel-shuffle",
  pixshuf_s4_s8: "Pixel-shuffle + stride-8 stem",
};

/** The decoders that read only the last ViT layer and decode to `output_stride: 4` (no neck). */
export function isDirectVitDecoder(decoder: string): boolean {
  return decoder !== "unet";
}

export function isPixelShuffleDecoder(decoder: string): boolean {
  return decoder.startsWith("pixshuf_");
}

/** RF-DETR's windowed DINOv2 sizes: token width, heads and the DINOv2 checkpoint it starts from. */
export const WINDOWED_SIZES = {
  small: { label: "ViT-S (DINOv2-S)", hidden_size: 384, num_heads: 6, weights: "facebook/dinov2-small" },
  base: { label: "ViT-B (DINOv2-B)", hidden_size: 768, num_heads: 12, weights: "facebook/dinov2-base" },
} as const;
export type WindowedSize = keyof typeof WINDOWED_SIZES;

export interface VitSettings {
  /** `pretrained.model_name`: a HuggingFace or `timm/...` id. */
  modelName: string;
  /** `pretrained.weights`: download and load the pretrained weights (false = random init). */
  weights: boolean;
  /** `pretrained.freeze`: freeze the encoder (feature extraction). */
  freeze: boolean;
  /** `pretrained.token_stride` (plain ViTs): `null` = the power of two nearest the patch size (16). */
  tokenStride: number | null;
  /** `pretrained.vit_neck` (plain ViTs, UNet decoder). */
  neck: VitNeck;
  /** `pretrained.vit_decoder` (plain ViTs). */
  decoder: string;
  /** `pretrained.vit_decoder_channels`: classic deconv width; pixel-shuffle stride-8 width (256 = 96). */
  decoderChannels: number;
  /** `pretrained.detail_stem` (plain ViTs, UNet decoder): conv stream adding stride-2/4/8 skips. */
  detailStem: boolean;
  /** `pretrained.vit_detail_skip_channels`: width of the `pixshuf_s4_s8` stride-8 stem (>= 16). */
  detailSkipChannels: number;
  /** `pretrained.drop_path_rate`: stochastic depth (`null` = the checkpoint's own). */
  dropPathRate: number | null;
  /** `pretrained.gradient_checkpointing`: less memory, slower steps. */
  gradientCheckpointing: boolean;
  /** `trainer_config.optimizer.encoder_lr_scale`: encoder LR multiplier (`null` = 1). */
  encoderLrScale: number | null;
  /** `trainer_config.optimizer.layer_decay`: layer-wise LR decay of plain-ViT blocks (`null` = off). */
  layerDecay: number | null;
  /** `dinov2_windowed` size (hidden_size / num_heads / weights). */
  windowedSize: WindowedSize;
  /** `dinov2_windowed.num_windows`: attention windows per side (1 = global attention). */
  numWindows: number;
}

export const DEFAULT_VIT_MODEL = "timm/vit_small_patch16_dinov3.lvd1689m";

export const DEFAULT_VIT_SETTINGS: VitSettings = {
  modelName: DEFAULT_VIT_MODEL,
  weights: true,
  freeze: false,
  tokenStride: null,
  neck: "dpt",
  decoder: "unet",
  decoderChannels: 256,
  detailStem: false,
  detailSkipChannels: 64,
  dropPathRate: null,
  gradientCheckpointing: false,
  encoderLrScale: null,
  layerDecay: null,
  windowedSize: "small",
  numWindows: 2,
};

export interface PretrainedModelOption {
  id: string;
  label: string;
  /** Plain (isotropic) ViT: neck/decoder knobs apply. False: hierarchical encoder (ConvNeXt, ResNet...). */
  plain: boolean;
  license: string;
}

/** sleap-nn 0.4's tested families (pretrained-backbones.md "Tested model families"). */
export const PRETRAINED_MODELS: PretrainedModelOption[] = [
  { id: "timm/vit_small_patch16_dinov3.lvd1689m", label: "DINOv3 ViT-S/16", plain: true, license: "DINOv3 License" },
  { id: "timm/vit_base_patch16_dinov3.lvd1689m", label: "DINOv3 ViT-B/16", plain: true, license: "DINOv3 License" },
  { id: "timm/vit_large_patch16_dinov3.lvd1689m", label: "DINOv3 ViT-L/16", plain: true, license: "DINOv3 License" },
  { id: "facebook/dinov2-with-registers-small", label: "DINOv2 + registers ViT-S/14", plain: true, license: "Apache-2.0" },
  { id: "facebook/dinov2-with-registers-base", label: "DINOv2 + registers ViT-B/14", plain: true, license: "Apache-2.0" },
  { id: "facebook/dinov2-small", label: "DINOv2 ViT-S/14", plain: true, license: "Apache-2.0" },
  { id: "facebook/dinov2-base", label: "DINOv2 ViT-B/14", plain: true, license: "Apache-2.0" },
  { id: "timm/vit_pe_spatial_small_patch16_512.fb", label: "PE-Spatial ViT-S/16", plain: true, license: "Apache-2.0" },
  { id: "timm/vit_pe_spatial_base_patch16_512.fb", label: "PE-Spatial ViT-B/16", plain: true, license: "Apache-2.0" },
  { id: "timm/eva02_small_patch14_224.mim_in22k", label: "EVA02 ViT-S/14", plain: true, license: "MIT" },
  { id: "openai/clip-vit-base-patch16", label: "CLIP ViT-B/16", plain: true, license: "MIT" },
  { id: "google/siglip2-base-patch16-224", label: "SigLIP2 ViT-B/16", plain: true, license: "Apache-2.0" },
  { id: "google/vit-base-patch16-224-in21k", label: "ViT-B/16 (ImageNet-21k)", plain: true, license: "Apache-2.0" },
  { id: "facebook/convnextv2-nano-22k-224", label: "ConvNeXtV2 Nano (hierarchical)", plain: false, license: "Apache-2.0" },
  { id: "timm/convnext_tiny.dinov3_lvd1689m", label: "DINOv3 ConvNeXt-T (hierarchical)", plain: false, license: "DINOv3 License" },
  { id: "microsoft/resnet-50", label: "ResNet-50 (hierarchical)", plain: false, license: "Apache-2.0" },
  { id: "microsoft/swinv2-tiny-patch4-window8-256", label: "Swinv2-T (hierarchical)", plain: false, license: "MIT" },
];

/**
 * Whether `modelName` is a plain ViT (sleap-nn's Case C). Known ids use the
 * table; another id is judged by its name, as sleap-nn reads it off the built
 * model: hierarchical families (ConvNeXt, ResNet, Swin, ...) are not plain.
 */
export function isPlainVit(modelName: string): boolean {
  const known = PRETRAINED_MODELS.find((m) => m.id === modelName);
  if (known) return known.plain;
  const id = modelName.toLowerCase();
  if (/convnext|resnet|swin|bit-|focalnet|efficientnet|mobilenet|regnet|hgnet/.test(id)) return false;
  return /vit|dino|clip|siglip|eva|mae|beit|deit|pe_spatial|ijepa/.test(id);
}

type Obj = Record<string, unknown>;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Read the app's settings from a config's backbone blocks and optimizer. */
export function readVitSettings(backboneConfig: Obj, optimizer: Obj): VitSettings {
  const p = (backboneConfig.pretrained && typeof backboneConfig.pretrained === "object"
    ? backboneConfig.pretrained
    : {}) as Obj;
  const w = (backboneConfig.dinov2_windowed && typeof backboneConfig.dinov2_windowed === "object"
    ? backboneConfig.dinov2_windowed
    : {}) as Obj;
  const d = DEFAULT_VIT_SETTINGS;
  // `encoder_lr_scale` / `layer_decay` moved to the optimizer in 0.4; the
  // block's (deprecated) values are still read by sleap-nn when the
  // optimizer's are unset, so take them as the starting value.
  const blockLrScale = num(p.encoder_lr_scale);
  return {
    modelName: typeof p.model_name === "string" && p.model_name ? p.model_name : d.modelName,
    weights: p.weights !== false,
    freeze: p.freeze === true,
    tokenStride: num(p.token_stride),
    neck: p.vit_neck === "sfp" ? "sfp" : "dpt",
    decoder: typeof p.vit_decoder === "string" && p.vit_decoder ? p.vit_decoder : d.decoder,
    decoderChannels: num(p.vit_decoder_channels) ?? d.decoderChannels,
    detailStem: p.detail_stem === true,
    detailSkipChannels: num(p.vit_detail_skip_channels) ?? d.detailSkipChannels,
    dropPathRate: num(p.drop_path_rate),
    gradientCheckpointing: p.gradient_checkpointing === true,
    encoderLrScale: num(optimizer.encoder_lr_scale) ?? (blockLrScale !== null && blockLrScale !== 1 ? blockLrScale : null),
    layerDecay: num(optimizer.layer_decay) ?? num(p.layer_decay),
    windowedSize: num(w.hidden_size) === 768 ? "base" : "small",
    numWindows: num(w.num_windows) ?? d.numWindows,
  };
}

/**
 * A `pretrained` block with every key sleap-nn 0.4's `PretrainedConfig`
 * documents in its ViT sample config, at their defaults — what a config gets
 * when Pretrained is picked for a backbone it didn't ship with.
 */
export function defaultPretrainedBlock(): Obj {
  return {
    source: "hf",
    model_name: DEFAULT_VIT_MODEL,
    weights: true,
    mode: "auto",
    freeze: false,
    revision: null,
    normalize: true,
    image_mean: null,
    image_std: null,
    out_indices: null,
    in_channels: 3,
    filters_rate: 2.0,
    convs_per_block: 2,
    kernel_size: 3,
    up_interpolate: true,
    output_stride: 2,
    max_stride: 32,
    token_stride: null,
    layers: null,
    vit_neck: "dpt",
    neck_channels: null,
    gradient_checkpointing: false,
    drop_path_rate: null,
    detail_stem: false,
    detail_channels: null,
    vit_decoder: "unet",
    vit_decoder_channels: 256,
    vit_final_norm: null,
  };
}

/** A `dinov2_windowed` block at sleap-nn's defaults (RF-DETR-M: DINOv2-S at 576 px). */
export function defaultWindowedBlock(): Obj {
  return {
    in_channels: 3,
    hidden_size: 384,
    num_layers: 12,
    num_heads: 6,
    mlp_ratio: 4.0,
    patch_size: 16,
    pos_embed_grid: 36,
    out_indices: [3, 6, 9, 12],
    num_windows: 2,
    window_block_indexes: null,
    drop_path_rate: 0.0,
    weights: "facebook/dinov2-small",
    revision: null,
    output_stride: 16,
    max_stride: 32,
  };
}

/**
 * Write `vit` into a `pretrained` block (in place). `outputStride` is the
 * finest head output stride: the decoder's finest output must match it.
 * Keys the app doesn't edit are left as they are.
 */
export function writePretrainedBlock(block: Obj, vit: VitSettings, outputStride: number): void {
  if (block.source == null) block.source = "hf";
  if (block.mode == null) block.mode = "auto";
  block.model_name = vit.modelName;
  block.weights = vit.weights;
  block.freeze = vit.freeze;
  // Pretrained stems are 3-channel (sleap-nn forces it and ensure_rgb anyway).
  block.in_channels = 3;
  block.output_stride = outputStride;
  // Hierarchical encoders reach stride 32; a plain ViT needs a multiple of
  // 2 x token_stride (32 for token stride 8 or 16), the direct decoders a
  // multiple of token_stride. 32 fits every case the app offers.
  block.max_stride = 32;
  block.drop_path_rate = vit.dropPathRate;
  block.gradient_checkpointing = vit.gradientCheckpointing;
  if (isPlainVit(vit.modelName)) {
    block.token_stride = vit.tokenStride;
    block.vit_neck = vit.neck;
    block.vit_decoder = vit.decoder;
    block.vit_decoder_channels = vit.decoderChannels;
    block.detail_stem = vit.decoder === "unet" ? vit.detailStem : false;
    if (vit.decoder === "pixshuf_s4_s8" || "vit_detail_skip_channels" in block) {
      block.vit_detail_skip_channels = vit.detailSkipChannels;
    }
  }
  // Deprecated on the block since 0.4: the optimizer's keys replace them.
  delete block.encoder_lr_scale;
  delete block.layer_decay;
}

/** Write the encoder LR keys onto `trainer_config.optimizer` (in place). */
export function writeVitOptimizer(optimizer: Obj, vit: VitSettings): void {
  optimizer.encoder_lr_scale = vit.encoderLrScale;
  optimizer.layer_decay = vit.layerDecay;
}

/** Write `vit` into a `dinov2_windowed` block (in place). */
export function writeWindowedBlock(block: Obj, vit: VitSettings): void {
  const size = WINDOWED_SIZES[vit.windowedSize];
  block.hidden_size = size.hidden_size;
  block.num_heads = size.num_heads;
  // Only swap the checkpoint when it is one of the two sizes' own (a local
  // directory or a pinned id is kept).
  const known = Object.values(WINDOWED_SIZES).map((s) => s.weights as string);
  if (block.weights == null || known.includes(String(block.weights))) block.weights = size.weights;
  block.num_windows = Math.max(1, Math.round(vit.numWindows));
  // Inputs are padded to patch_size x num_windows.
  const patch = num(block.patch_size) ?? 16;
  block.max_stride = Math.max(32, patch * (block.num_windows as number));
}

/**
 * What sleap-nn 0.4 would refuse in these settings, as messages for the
 * user (empty when fine). `headStrides` are the output strides of the
 * model's map heads (confidence maps, and PAFs / class maps where present).
 */
export function vitSettingsProblems(vit: VitSettings, headStrides: number[]): string[] {
  if (!isPlainVit(vit.modelName)) return [];
  const problems: string[] = [];
  const s = vit.tokenStride ?? 16;
  const finest = Math.min(...headStrides);
  if (vit.tokenStride !== null && (vit.tokenStride < 4 || (vit.tokenStride & (vit.tokenStride - 1)) !== 0)) {
    problems.push("Token stride must be a power of two of at least 4.");
  }
  if (isDirectVitDecoder(vit.decoder) && !vit.decoder.startsWith("simcc_")) {
    const label = VIT_DECODER_LABELS[vit.decoder as VitDecoderOption] ?? vit.decoder;
    // A direct decoder emits one map, at the finest head's stride.
    if (new Set(headStrides).size > 1) {
      problems.push(`The ${label} decoder outputs one stride: set every head's Output Stride to the same value (4).`);
    }
    if (isPixelShuffleDecoder(vit.decoder)) {
      if (finest !== 4) problems.push(`The ${label} decoder needs Output Stride 4.`);
      if (s !== 16) problems.push("Pixel-shuffle decoders need token stride 16.");
    } else if (finest > s) {
      problems.push(`Output Stride can be at most the token stride (${s}).`);
    }
  }
  if (vit.decoder === "unet" && finest > s) {
    problems.push(`Output Stride can be at most the token stride (${s}).`);
  }
  if (vit.detailSkipChannels < 16) problems.push("Stem channels must be at least 16.");
  return problems;
}
