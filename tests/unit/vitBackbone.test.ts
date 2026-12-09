/**
 * Pretrained ViT / HuggingFace and DINOv2 windowed backbones (sleap-nn 0.4):
 * the settings the Full Configuration window edits, and the YAML the app
 * writes for them. Field lists are copied from sleap-nn `release/0.4`
 * (sleap_nn/config/model_config.py PretrainedConfig / Dinov2WindowedConfig,
 * sleap_nn/config/trainer_config.py OptimizerConfig): every key the app
 * writes must be one of them, since sleap-nn refuses unknown keys.
 */
import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { applyHyperparamsToYaml, defaultHyperparams, useTrainingStore } from "@/stores/trainingStore";
import {
  DEFAULT_VIT_SETTINGS,
  isPlainVit,
  readVitSettings,
  vitSettingsProblems,
  type VitSettings,
} from "@/lib/vitBackbone";
import { getBaselineProfilesForHead } from "@/lib/trainingProfiles";

/** sleap-nn 0.4 PretrainedConfig fields. */
const PRETRAINED_KEYS = new Set([
  "source", "model_name", "weights", "mode", "freeze", "revision", "normalize", "image_mean", "image_std",
  "out_indices", "in_channels", "filters_rate", "convs_per_block", "kernel_size", "up_interpolate",
  "output_stride", "max_stride", "layers", "vit_neck", "neck_channels", "token_stride",
  "gradient_checkpointing", "encoder_lr_scale", "layer_decay", "detail_stem", "detail_channels",
  "drop_path_rate", "vit_decoder", "vit_decoder_channels", "vit_final_norm", "vit_decoder_norm",
  "vit_decoder_upsample", "vit_decoder_pepa_tcsu", "vit_decoder_pepa_tcsu_norm", "vit_detail_skip",
  "vit_detail_skip_channels", "vit_detail_skip_norm", "vit_detail_skip_strip", "vit_detail_skip_anchor_gate",
  "vit_sage_layers", "vit_sage_bottleneck", "vit_sage_norm", "prompt_channels", "prompt_sigma",
  "prompt_vis_power", "prompt_token_space",
]);
/** sleap-nn 0.4 Dinov2WindowedConfig fields. */
const WINDOWED_KEYS = new Set([
  "in_channels", "hidden_size", "num_layers", "num_heads", "mlp_ratio", "patch_size", "pos_embed_grid",
  "out_indices", "num_windows", "window_block_indexes", "drop_path_rate", "weights", "revision",
  "output_stride", "max_stride",
]);
/** sleap-nn 0.4 OptimizerConfig fields. */
const OPTIMIZER_KEYS = new Set(["lr", "amsgrad", "weight_decay", "encoder_lr_scale", "layer_decay", "spd_lambda"]);
const BACKBONE_KEYS = ["unet", "convnext", "swint", "pretrained", "dinov2_windowed"];

const profilesDir = join(import.meta.dir, "../../src/assets/training_profiles");
const profile = (name: string) => readFileSync(join(profilesDir, name), "utf8");

type Doc = {
  model_config: { backbone_config: Record<string, Record<string, unknown> | null>; head_configs: Record<string, unknown> };
  trainer_config: { optimizer: Record<string, unknown> };
  data_config: { preprocessing: Record<string, unknown> };
};

function write(yamlText: string, hp: Partial<typeof defaultHyperparams>): Doc {
  const parsed = useTrainingStore.getState().parseYamlConfig(yamlText, "c.yaml", "centered_instance");
  if (!parsed) throw new Error("parse failed");
  return yaml.load(applyHyperparamsToYaml(yamlText, { ...parsed.hyperparams, ...hp })) as Doc;
}

function vitOf(yamlText: string): VitSettings {
  const parsed = useTrainingStore.getState().parseYamlConfig(yamlText, "c.yaml", "centered_instance");
  if (!parsed) throw new Error("parse failed");
  return parsed.hyperparams.vit;
}

function expectValidSleapNn04(doc: Doc) {
  const bb = doc.model_config.backbone_config;
  const active = BACKBONE_KEYS.filter((k) => bb[k] != null);
  expect(active.length).toBe(1);
  if (bb.pretrained) for (const k of Object.keys(bb.pretrained)) expect([k, PRETRAINED_KEYS.has(k)]).toEqual([k, true]);
  if (bb.dinov2_windowed) for (const k of Object.keys(bb.dinov2_windowed)) expect([k, WINDOWED_KEYS.has(k)]).toEqual([k, true]);
  for (const k of Object.keys(doc.trainer_config.optimizer)) expect([k, OPTIMIZER_KEYS.has(k)]).toEqual([k, true]);
}

describe("ViT presets", () => {
  it("are offered after each head's UNet presets, needing the backbones extra", () => {
    for (const head of ["centered_instance", "single_instance", "bottomup"]) {
      const presets = getBaselineProfilesForHead(head);
      const vit = presets.filter((p) => p.filename.startsWith("baseline_vit."));
      expect(vit.length).toBe(1);
      expect(vit[0].requiresBackbones).toBe(true);
      expect(presets[0].filename.startsWith("baseline_vit.")).toBe(false);
    }
  });

  it("load as a Pretrained DINOv3 ViT-S backbone and write a valid sleap-nn 0.4 config", () => {
    for (const name of ["baseline_vit.topdown.yaml", "baseline_vit.single.yaml", "baseline_vit.bottomup.yaml"]) {
      const text = profile(name);
      const parsed = useTrainingStore.getState().parseYamlConfig(text, name, "config");
      expect(parsed?.hyperparams.backbone).toBe("pretrained");
      expect(parsed?.hyperparams.vit.modelName).toBe("timm/vit_small_patch16_dinov3.lvd1689m");
      const doc = write(text, {});
      expectValidSleapNn04(doc);
      expect(doc.data_config.preprocessing.ensure_rgb).toBe(true);
      expect(doc.model_config.backbone_config.pretrained?.in_channels).toBe(3);
    }
  });
});

describe("readVitSettings", () => {
  it("defaults when there is no pretrained block", () => {
    expect(readVitSettings({}, {})).toEqual(DEFAULT_VIT_SETTINGS);
  });

  it("reads the optimizer's encoder LR keys, falling back to the deprecated block ones", () => {
    const bb = { pretrained: { model_name: "facebook/dinov2-small", encoder_lr_scale: 0.2, layer_decay: 0.8 } };
    expect(readVitSettings(bb, {}).encoderLrScale).toBe(0.2);
    expect(readVitSettings(bb, {}).layerDecay).toBe(0.8);
    expect(readVitSettings(bb, { encoder_lr_scale: 0.1, layer_decay: 0.65 }).encoderLrScale).toBe(0.1);
    expect(readVitSettings(bb, { encoder_lr_scale: 0.1, layer_decay: 0.65 }).layerDecay).toBe(0.65);
  });

  it("reads a windowed DINOv2-B block as base", () => {
    expect(readVitSettings({ dinov2_windowed: { hidden_size: 768, num_windows: 4 } }, {})).toMatchObject({
      windowedSize: "base",
      numWindows: 4,
    });
  });
});

describe("writing a pretrained block", () => {
  const vitTopdown = profile("baseline_vit.topdown.yaml");

  it("writes the edited knobs and the encoder LR keys on the optimizer", () => {
    const vit: VitSettings = {
      ...vitOf(vitTopdown),
      modelName: "facebook/dinov2-with-registers-base",
      freeze: true,
      tokenStride: 8,
      neck: "sfp",
      detailStem: true,
      dropPathRate: 0.1,
      gradientCheckpointing: true,
      encoderLrScale: 0.1,
      layerDecay: 0.75,
    };
    const doc = write(vitTopdown, { vit });
    expectValidSleapNn04(doc);
    expect(doc.model_config.backbone_config.pretrained).toMatchObject({
      model_name: "facebook/dinov2-with-registers-base",
      freeze: true,
      token_stride: 8,
      vit_neck: "sfp",
      detail_stem: true,
      drop_path_rate: 0.1,
      gradient_checkpointing: true,
      max_stride: 32,
    });
    expect(doc.trainer_config.optimizer).toMatchObject({ encoder_lr_scale: 0.1, layer_decay: 0.75 });
  });

  it("a direct decoder decodes at output stride 4, on the backbone and the head", () => {
    const vit = { ...vitOf(vitTopdown), decoder: "pixshuf_s4_s8", detailSkipChannels: 48 };
    const doc = write(vitTopdown, { vit, outputStride: 4 });
    expectValidSleapNn04(doc);
    const block = doc.model_config.backbone_config.pretrained!;
    expect(block.vit_decoder).toBe("pixshuf_s4_s8");
    expect(block.vit_detail_skip_channels).toBe(48);
    expect(block.output_stride).toBe(4);
    expect(block.detail_stem).toBe(false);
  });

  it("drops the deprecated block-level encoder LR keys", () => {
    const text = vitTopdown.replace("      vit_final_norm: null", "      vit_final_norm: null\n      encoder_lr_scale: 0.5\n      layer_decay: 0.9");
    const doc = write(text, {});
    const block = doc.model_config.backbone_config.pretrained!;
    expect("encoder_lr_scale" in block).toBe(false);
    expect("layer_decay" in block).toBe(false);
    expect(doc.trainer_config.optimizer).toMatchObject({ encoder_lr_scale: 0.5, layer_decay: 0.9 });
  });

  it("switching a UNet config to Pretrained starts from sleap-nn's ViT block", () => {
    const doc = write(profile("baseline_medium_rf.topdown.yaml"), { backbone: "pretrained" });
    expectValidSleapNn04(doc);
    const block = doc.model_config.backbone_config.pretrained!;
    expect(block.model_name).toBe("timm/vit_small_patch16_dinov3.lvd1689m");
    expect(block.vit_decoder).toBe("unet");
    expect(doc.model_config.backbone_config.unet).toBeNull();
  });

  it("switching back to UNet nulls the pretrained block", () => {
    const doc = write(vitTopdown, { backbone: "unet" });
    expect(doc.model_config.backbone_config.pretrained).toBeNull();
    expect(doc.model_config.backbone_config.unet).not.toBeNull();
  });

  it("a hierarchical encoder gets no plain-ViT knobs written", () => {
    const doc = write(profile("baseline_medium_rf.topdown.yaml"), {
      backbone: "pretrained",
      vit: { ...DEFAULT_VIT_SETTINGS, modelName: "facebook/convnextv2-nano-22k-224", tokenStride: 8 },
    });
    expectValidSleapNn04(doc);
    expect(doc.model_config.backbone_config.pretrained?.token_stride).toBeNull();
  });
});

describe("DINOv2 windowed (bbox_detr)", () => {
  it("ViT-B sets width, heads and the DINOv2-B checkpoint together", () => {
    const text = profile("baseline.bbox_detr.yaml");
    const parsed = useTrainingStore.getState().parseYamlConfig(text, "d.yaml", "bbox");
    expect(parsed?.hyperparams.backbone).toBe("dinov2_windowed");
    const doc = yaml.load(
      applyHyperparamsToYaml(text, { ...parsed!.hyperparams, vit: { ...parsed!.hyperparams.vit, windowedSize: "base", numWindows: 4 } }),
    ) as Doc;
    expectValidSleapNn04(doc);
    expect(doc.model_config.backbone_config.dinov2_windowed).toMatchObject({
      hidden_size: 768,
      num_heads: 12,
      weights: "facebook/dinov2-base",
      num_windows: 4,
      max_stride: 64,
    });
  });
});

describe("vitSettingsProblems", () => {
  const vit = DEFAULT_VIT_SETTINGS;
  it("is empty for the defaults", () => {
    expect(vitSettingsProblems(vit, [2])).toEqual([]);
    expect(vitSettingsProblems(vit, [4, 8])).toEqual([]);
  });
  it("direct decoders emit one stride", () => {
    expect(vitSettingsProblems({ ...vit, decoder: "classic" }, [4, 8]).length).toBe(1);
    expect(vitSettingsProblems({ ...vit, decoder: "classic" }, [4, 4])).toEqual([]);
    expect(vitSettingsProblems({ ...vit, decoder: "classic" }, [2])).toEqual([]);
  });
  it("pixel-shuffle needs output stride 4 and token stride 16", () => {
    expect(vitSettingsProblems({ ...vit, decoder: "pixshuf_s4" }, [2]).length).toBe(1);
    expect(vitSettingsProblems({ ...vit, decoder: "pixshuf_s4", tokenStride: 8 }, [4])).toEqual([
      "Pixel-shuffle decoders need token stride 16.",
    ]);
  });
  it("UNet decoder output stride at most the token stride", () => {
    expect(vitSettingsProblems({ ...vit, tokenStride: 8 }, [16]).length).toBe(1);
  });
  it("ignores hierarchical encoders", () => {
    expect(vitSettingsProblems({ ...vit, modelName: "microsoft/resnet-50", decoder: "classic" }, [2, 8])).toEqual([]);
  });
});

describe("isPlainVit", () => {
  it("knows the tested families and guesses others by name", () => {
    expect(isPlainVit("timm/vit_base_patch16_dinov3.lvd1689m")).toBe(true);
    expect(isPlainVit("timm/convnext_tiny.dinov3_lvd1689m")).toBe(false);
    expect(isPlainVit("facebook/dinov2-large")).toBe(true);
    expect(isPlainVit("microsoft/resnet-101")).toBe(false);
  });
});
