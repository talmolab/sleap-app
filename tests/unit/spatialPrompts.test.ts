/**
 * Spatial keypoint prompts (sleap-nn 0.4.0a3): the keys the app writes for a
 * box-crop centered-instance model and its DETR detector. Field lists are
 * copied from sleap-nn `release/0.4` (PreprocessingConfig in
 * sleap_nn/config/data_config.py; UNetConfig / PretrainedConfig /
 * DetrKeypointsConfig in sleap_nn/config/model_config.py), and the channel
 * count must match check_spatial_crop_options there.
 */
import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import {
  applyHyperparamsToYaml,
  syncBboxPairPrompts,
  useTrainingStore,
  type ConfigFile,
  type ConfigHyperparams,
} from "@/stores/trainingStore";
import {
  DEFAULT_PROMPT_SETTINGS,
  promptChannels,
  promptEdgeLabel,
  promptNodeNames,
  promptProblems,
  readPromptSettings,
  type PromptSettings,
} from "@/lib/spatialPrompts";
import { remoteTrainingVersionProblem } from "@/lib/remoteVersionGuard";
import type { WorkerInfo } from "@/lib/protocolV1/client";

const PREPROCESSING_KEYS = new Set(
  ("ensure_rgb ensure_grayscale max_height max_width scale crop_size min_crop_size crop_padding crop_mode crop_bbox_aspect " +
    "crop_bbox_padding crop_bbox_min_size crop_pipeline gpu_confmaps crop_bbox_categories crop_bbox_source crop_bbox_detector " +
    "crop_bbox_min_score crop_bbox_fallback crop_bbox_jitter crop_bbox_jitter_tail crop_bbox_jitter_tail_p crop_bbox_jitter_min_cover " +
    "prompt_mode prompt_nodes prompt_edges prompt_symmetrize_pairs prompt_sigma prompt_dropout_p prompt_neighbor_dropout_p " +
    "prompt_max_neighbors prompt_kpt_drop_p prompt_jitter_sigma prompt_jitter_tail_sigma prompt_jitter_tail_p " +
    "prompt_single_corrupt_p prompt_vis_power prompt_role_nodes crop_truncate_p crop_truncate_scale_min crop_truncate_scale_max " +
    "crop_truncate_shift oriented_crop tiling burn_in background_fill crop_centering resize_mode file_scales chirality_no_swap_files").split(" "),
);
const UNET_KEYS = new Set(
  "in_channels kernel_size filters filters_rate max_stride stem_stride middle_block up_interpolate stacks convs_per_block output_stride prompt_channels prompt_sigma prompt_vis_power".split(" "),
);
const DETR_KEYPOINTS_KEYS = new Set(
  "part_names loss_weight visibility_loss_weight visibility_threshold set_cost_kpt kpt_warmup_epochs ksvf_weight ksvf_oks_sigma kpt_centerness_weight unmatched_vis_weight pose_lqe".split(" "),
);

const profilesDir = join(import.meta.dir, "../../src/assets/training_profiles");
const profile = (name: string) => readFileSync(join(profilesDir, name), "utf8");

type Doc = {
  data_config: { preprocessing: Record<string, unknown> };
  model_config: {
    backbone_config: Record<string, Record<string, unknown> | null>;
    head_configs: Record<string, Record<string, unknown> | null>;
  };
};

function parse(text: string, slot: string): ConfigFile {
  const cf = useTrainingStore.getState().parseYamlConfig(text, `${slot}.yaml`, slot);
  if (!cf) throw new Error("parse failed");
  return cf;
}

function write(text: string, slot: string, hp: Partial<ConfigHyperparams>): Doc {
  const cf = parse(text, slot);
  return yaml.load(applyHyperparamsToYaml(text, { ...cf.hyperparams, ...hp })) as Doc;
}

const ON: PromptSettings = {
  ...DEFAULT_PROMPT_SETTINGS,
  enabled: true,
  mode: "keypoints_neighbors",
  nodes: ["head", "thorax"],
  edges: [["head", "thorax"]],
};

describe("promptChannels", () => {
  it("counts nodes + lines, doubled with neighbours, and 0 when off", () => {
    expect(promptChannels(ON)).toBe(6);
    expect(promptChannels({ ...ON, mode: "keypoints" })).toBe(3);
    expect(promptChannels({ ...ON, enabled: false })).toBe(0);
  });
});

describe("centered-instance (box crops) config", () => {
  const text = profile("baseline_medium_rf.topdown_bbox.yaml");

  it("off by default, and writes no prompt keys (a 0.3 worker can still load it)", () => {
    const cf = parse(text, "centered_instance");
    expect(cf.hyperparams.prompts.enabled).toBe(false);
    const doc = write(text, "centered_instance", {});
    const pre = doc.data_config.preprocessing;
    expect(Object.keys(pre).some((k) => k.startsWith("prompt_") || k === "crop_pipeline")).toBe(false);
    expect("prompt_channels" in doc.model_config.backbone_config.unet!).toBe(false);
  });

  it("on: writes the 0.4 prompt keys, the warp crop pipeline, and matching prompt_channels", () => {
    const doc = write(text, "centered_instance", { prompts: ON });
    const pre = doc.data_config.preprocessing;
    for (const k of Object.keys(pre)) expect([k, PREPROCESSING_KEYS.has(k)]).toEqual([k, true]);
    expect(pre).toMatchObject({
      crop_pipeline: "warp",
      crop_mode: "bbox",
      prompt_mode: "keypoints_neighbors",
      prompt_nodes: ["head", "thorax"],
      prompt_edges: [["head", "thorax"]],
      prompt_sigma: 16,
      prompt_dropout_p: 0.3,
    });
    const unet = doc.model_config.backbone_config.unet!;
    for (const k of Object.keys(unet)) expect([k, UNET_KEYS.has(k)]).toEqual([k, true]);
    expect(unet.prompt_channels).toBe(6);
    expect(unet.prompt_sigma).toBe(16);
  });

  it("reads back what it wrote", () => {
    const doc = write(text, "centered_instance", { prompts: { ...ON, sigma: 12, maxNeighbors: 4 } });
    const back = readPromptSettings(doc.data_config.preprocessing, doc.model_config.head_configs);
    expect(back).toMatchObject({ enabled: true, mode: "keypoints_neighbors", nodes: ["head", "thorax"], sigma: 12, maxNeighbors: 4 });
  });

  it("a Pretrained backbone carries prompt_channels too", () => {
    const doc = write(text, "centered_instance", { backbone: "pretrained", prompts: { ...ON, mode: "keypoints" } });
    expect(doc.model_config.backbone_config.pretrained?.prompt_channels).toBe(3);
  });

  it("ConvNeXt gets no prompt_channels (it has none in 0.4), and the dialog says so", () => {
    const doc = write(text, "centered_instance", { backbone: "convnext", prompts: ON });
    expect("prompt_channels" in doc.model_config.backbone_config.convnext!).toBe(false);
    expect(promptProblems(ON, { backbone: "convnext", cropMode: "bbox", skeletonNodes: [] })[0]).toContain("UNet or Pretrained");
  });

  it("reads sleap-nn's legacy prompt_mode spellings", () => {
    expect(readPromptSettings({ prompt_mode: "kpt4", prompt_nodes: ["a"] }, {})).toMatchObject({ enabled: true, mode: "keypoints" });
    expect(readPromptSettings({ prompt_mode: "kpt4_nbr", prompt_nodes: ["a"] }, {}).mode).toBe("keypoints_neighbors");
  });
});

describe("DETR detector", () => {
  const text = profile("baseline.bbox_detr.yaml");

  it("predicts the prompt nodes when prompts are on", () => {
    const doc = write(text, "bbox", { prompts: ON });
    const kp = (doc.model_config.head_configs.bbox_detr!.detr as Record<string, unknown>).keypoints as Record<string, unknown>;
    expect(kp.part_names).toEqual(["head", "thorax"]);
    for (const k of Object.keys(kp)) expect([k, DETR_KEYPOINTS_KEYS.has(k)]).toEqual([k, true]);
  });

  it("is left alone with prompts off or the option unticked", () => {
    for (const prompts of [DEFAULT_PROMPT_SETTINGS, { ...ON, detectorKeypoints: false }]) {
      const detr = write(text, "bbox", { prompts }).model_config.head_configs.bbox_detr!.detr as Record<string, unknown>;
      expect(detr.keypoints ?? null).toBeNull();
    }
  });

  it("alternatives predict their first name", () => {
    expect(promptNodeNames({ ...ON, nodes: [["nose", "snout"], "tail", "tail"] })).toEqual(["nose", "tail"]);
  });
});

describe("syncBboxPairPrompts", () => {
  it("copies the crop model's prompts to the detector", () => {
    const ci = parse(profile("baseline_medium_rf.topdown_bbox.yaml"), "centered_instance");
    const det = parse(profile("baseline.bbox_detr.yaml"), "bbox");
    const configs = [det, { ...ci, hyperparams: { ...ci.hyperparams, prompts: ON } }];
    const out = syncBboxPairPrompts(configs);
    expect(out.find((c) => c.slot === "bbox")!.hyperparams.prompts).toBe(ON);
    expect(syncBboxPairPrompts(out)).toBe(out);
  });
});

describe("promptProblems", () => {
  const ctx = { backbone: "unet", cropMode: "bbox", skeletonNodes: ["head", "thorax", "tail"] };
  it("is empty for a usable setup", () => {
    expect(promptProblems(ON, ctx)).toEqual([]);
  });
  it("needs box crops, nodes, and nodes in the skeleton", () => {
    expect(promptProblems(ON, { ...ctx, cropMode: "fixed" })).toEqual(["Prompts need box crops (Crop Mode: Box)."]);
    expect(promptProblems({ ...ON, nodes: [] }, ctx)).toEqual(["Pick at least one prompt node."]);
    expect(promptProblems({ ...ON, nodes: ["wing"] }, ctx)).toEqual(["Not in the skeleton: wing."]);
    expect(promptProblems({ ...ON, nodes: [["wing", "head"]] }, ctx)).toEqual([]);
  });
});

describe("promptEdgeLabel", () => {
  it("shows alternatives and midpoints", () => {
    expect(promptEdgeLabel(["a", "d"])).toBe("a → d");
    expect(promptEdgeLabel([["a", ["b", "c"]], "d"])).toBe("a | mid(b, c) → d");
  });
});

describe("remote worker version", () => {
  const worker = (v: string) => ({ sleapNnVersion: v, sleapNnExtras: { backbones: true }, features: [] }) as unknown as WorkerInfo;
  const configs = [{ modelType: "centered_instance", hyperparams: { backbone: "unet", prompts: { enabled: true } } }];
  it("prompts need sleap-nn 0.4.0a3", () => {
    expect(remoteTrainingVersionProblem({ modelType: "top_down_bbox", configs, workerInfo: worker("0.4.0a2") })).toContain("0.4.0a3");
    expect(remoteTrainingVersionProblem({ modelType: "top_down_bbox", configs, workerInfo: worker("0.4.0a3") })).toBeNull();
  });
});
