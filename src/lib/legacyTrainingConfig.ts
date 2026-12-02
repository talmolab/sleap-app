/**
 * Legacy SLEAP (TensorFlow, <= 1.4) `training_config.json` → sleap-nn config.
 *
 * A port of sleap-nn's own converter (`TrainingJobConfig.load_sleap_config`:
 * `data_mapper`, `model_mapper`, `trainer_mapper`). sleap-nn's CLI only reads
 * YAML, so the app converts on load. The legacy values are laid over the
 * bundled preset for the same head, so the result has every key sleap-nn
 * expects, and keys legacy SLEAP never had (eval, viz, …) keep the preset's.
 *
 * Left out on purpose, as `parseYamlConfig` does for YAML: label paths,
 * skeletons, node/edge/class name lists, run names and folders, and the base
 * checkpoint path. These belong to the project and machine the file came from.
 */

import yaml from "js-yaml";
import { getDefaultProfileForHead } from "@/lib/trainingProfiles";

type Dict = Record<string, unknown>;

/** File types the training config pickers take: sleap-nn YAML and legacy SLEAP JSON. */
export const TRAINING_CONFIG_ACCEPT = ".yaml,.yml,.json";

export function isTrainingConfigFilename(name: string): boolean {
  return /\.(ya?ml|json)$/i.test(name);
}

/** Legacy head key → sleap-nn head key. */
const HEAD_KEYS: Record<string, string> = {
  single_instance: "single_instance",
  centroid: "centroid",
  centered_instance: "centered_instance",
  multi_instance: "bottomup",
  multi_class_bottomup: "multi_class_bottomup",
  multi_class_topdown: "multi_class_topdown",
};

const isDict = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const dict = (v: unknown): Dict => (isDict(v) ? v : {});
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** True for a parsed legacy SLEAP config (`model.heads` + `optimization`). */
export function isLegacySleapConfig(doc: unknown): boolean {
  return isDict(doc) && isDict(doc.model) && isDict(doc.model.heads) && isDict(doc.optimization) && !("model_config" in doc);
}

/** The sleap-nn head key of a legacy config's active head, or null. */
export function legacyHeadKey(doc: Dict): string | null {
  const heads = dict(dict(doc.model).heads);
  const legacy = Object.keys(HEAD_KEYS).find((k) => heads[k] != null);
  return legacy ? HEAD_KEYS[legacy] : null;
}

export interface LegacyConversion {
  doc: Dict;
  /** Settings that couldn't be carried over, worded for the user. */
  warnings: string[];
}

/** Copy `from[fromKey]` onto `to[toKey]` when it's a number (or boolean, with `bool`). */
function copy(to: Dict, toKey: string, from: Dict, fromKey = toKey, bool = false) {
  const v = from[fromKey];
  if (bool ? typeof v === "boolean" : isNum(v)) to[toKey] = v;
}

/**
 * Convert a parsed legacy config. Returns null when it isn't one, or when its
 * head has no bundled preset to build on.
 */
export function convertLegacyConfig(legacy: unknown): LegacyConversion | null {
  if (!isLegacySleapConfig(legacy)) return null;
  const src = legacy as Dict;
  const headKey = legacyHeadKey(src);
  const profile = headKey ? getDefaultProfileForHead(headKey) : undefined;
  if (!headKey || !profile) return null;

  const doc = yaml.load(profile.content) as Dict;
  const warnings: string[] = [];
  const data = dict(doc.data_config);
  const model = dict(doc.model_config);
  const trainer = dict(doc.trainer_config);
  doc.data_config = data;
  doc.model_config = model;
  doc.trainer_config = trainer;

  // ── Data ──
  const lData = dict(src.data);
  const lLabels = dict(lData.labels);
  const lPre = dict(lData.preprocessing);
  copy(data, "validation_fraction", lLabels);
  const pre = dict(data.preprocessing);
  data.preprocessing = pre;
  copy(pre, "ensure_rgb", lPre, "ensure_rgb", true);
  copy(pre, "ensure_grayscale", lPre, "ensure_grayscale", true);
  copy(pre, "scale", lPre, "input_scaling");
  copy(pre, "max_height", lPre, "target_height");
  copy(pre, "max_width", lPre, "target_width");
  copy(pre, "crop_size", dict(lData.instance_cropping));

  // ── Augmentation ──
  const lOpt = dict(src.optimization);
  const lAug = dict(lOpt.augmentation_config);
  const aug = dict(data.augmentation_config);
  data.augmentation_config = aug;
  const intensity = dict(aug.intensity);
  const geometric = dict(aug.geometric);
  aug.intensity = intensity;
  aug.geometric = geometric;
  // Clamps as in sleap-nn's mapper (its noise and brightness work on [0, 1]).
  if (isNum(lAug.uniform_noise_min_val)) intensity.uniform_noise_min = Math.max(lAug.uniform_noise_min_val, 0);
  if (isNum(lAug.uniform_noise_max_val)) intensity.uniform_noise_max = Math.min(lAug.uniform_noise_max_val, 1);
  copy(intensity, "gaussian_noise_mean", lAug);
  copy(intensity, "gaussian_noise_std", lAug, "gaussian_noise_stddev");
  if (isNum(lAug.contrast_min_gamma)) intensity.contrast_min = Math.max(lAug.contrast_min_gamma, 0);
  if (isNum(lAug.contrast_max_gamma)) intensity.contrast_max = Math.max(lAug.contrast_max_gamma, 0);
  if (isNum(lAug.brightness_min_val)) intensity.brightness_min = Math.min(Math.max(lAug.brightness_min_val, 0), 2);
  if (isNum(lAug.brightness_max_val)) intensity.brightness_max = Math.min(lAug.brightness_max_val, 2);
  for (const [flag, key] of [
    ["uniform_noise", "uniform_noise_p"],
    ["gaussian_noise", "gaussian_noise_p"],
    ["contrast", "contrast_p"],
    ["brightness", "brightness_p"],
  ] as const) {
    if (typeof lAug[flag] === "boolean") intensity[key] = lAug[flag] ? 1 : 0;
  }
  // Legacy applies rotation and scale whenever their flag is on. The app reads
  // a zero range as "off", so a disabled transform gets one.
  if (lAug.rotate === true) {
    copy(geometric, "rotation_min", lAug, "rotation_min_angle");
    copy(geometric, "rotation_max", lAug, "rotation_max_angle");
    geometric.affine_p = 1;
  } else {
    geometric.rotation_min = 0;
    geometric.rotation_max = 0;
    geometric.affine_p = 0;
  }
  if (lAug.scale === true) {
    copy(geometric, "scale_min", lAug);
    copy(geometric, "scale_max", lAug);
  } else {
    geometric.scale_min = 1;
    geometric.scale_max = 1;
  }
  if (lAug.random_flip === true) {
    if (lAug.flip_horizontal === false) {
      warnings.push("Vertical flip isn't supported by sleap-nn and was left off.");
    } else {
      geometric.flip_p = 0.5;
    }
  }
  if (lAug.translate === true) {
    warnings.push("Translation augmentation was left off: legacy SLEAP sets it in pixels, sleap-nn as a fraction of the image.");
  }

  // ── Model: backbone ──
  const lModel = dict(src.model);
  const lBackbone = dict(lModel.backbone);
  const backboneConfig = dict(model.backbone_config);
  model.backbone_config = backboneConfig;
  const lUnet = lBackbone.unet;
  if (isDict(lUnet)) {
    const unet = dict(backboneConfig.unet);
    backboneConfig.unet = unet;
    for (const k of ["filters", "filters_rate", "max_stride", "stacks", "output_stride"]) copy(unet, k, lUnet);
    copy(unet, "middle_block", lUnet, "middle_block", true);
    copy(unet, "up_interpolate", lUnet, "up_interpolate", true);
    unet.stem_stride = isNum(lUnet.stem_stride) ? lUnet.stem_stride : null;
  } else {
    const other = Object.entries(lBackbone).find(([, v]) => v != null)?.[0];
    if (other) warnings.push(`The "${other}" backbone has no sleap-nn equivalent; the preset's UNet is used instead.`);
  }

  // ── Model: heads ──
  const headConfigs = dict(model.head_configs);
  model.head_configs = headConfigs;
  const lHeads = dict(lModel.heads);
  const legacyKey = Object.keys(HEAD_KEYS).find((k) => HEAD_KEYS[k] === headKey)!;
  const lHead = dict(lHeads[legacyKey]);
  const head = dict(headConfigs[headKey]);
  headConfigs[headKey] = head;
  const confmaps = dict(head.confmaps);
  head.confmaps = confmaps;
  // Single-head types keep their fields at the head's top level in legacy.
  const lConfmaps = isDict(lHead.confmaps) ? lHead.confmaps : lHead;
  copy(confmaps, "sigma", lConfmaps);
  copy(confmaps, "output_stride", lConfmaps);
  if (headKey !== "centroid" && headKey !== "single_instance") copy(confmaps, "loss_weight", lConfmaps);
  if ("anchor_part" in confmaps || typeof lConfmaps.anchor_part === "string") {
    confmaps.anchor_part = typeof lConfmaps.anchor_part === "string" ? lConfmaps.anchor_part : null;
  }
  for (const [sub, keys] of [
    ["pafs", ["sigma", "output_stride", "loss_weight"]],
    ["class_maps", ["sigma", "output_stride", "loss_weight"]],
    ["class_vectors", ["num_fc_layers", "num_fc_units", "output_stride", "loss_weight"]],
  ] as const) {
    if (!isDict(lHead[sub])) continue;
    const target = dict(head[sub]);
    head[sub] = target;
    for (const k of keys) copy(target, k, lHead[sub] as Dict);
    if (sub === "class_vectors") copy(target, "global_pool", lHead[sub] as Dict, "global_pool", true);
  }
  if (typeof lModel.base_checkpoint === "string" && lModel.base_checkpoint) {
    warnings.push("The base checkpoint path wasn't carried over; pick a model to fine-tune from in the Training panel.");
  }

  // ── Trainer ──
  for (const loader of ["train_data_loader", "val_data_loader"]) {
    const l = dict(trainer[loader]);
    trainer[loader] = l;
    copy(l, "batch_size", lOpt);
  }
  copy(trainer, "max_epochs", lOpt, "epochs");
  copy(trainer, "min_train_steps_per_epoch", lOpt, "min_batches_per_epoch");
  // Unlike sleap-nn's mapper, `batches_per_epoch` is not carried over: legacy
  // SLEAP's dialog never set it, and its trainer writes the value it computed
  // into the run's training_config.json. Keeping it would pin a new run's
  // epoch length to the old dataset's size.
  trainer.train_steps_per_epoch = null;
  if (typeof lOpt.optimizer === "string") {
    trainer.optimizer_name = lOpt.optimizer.toLowerCase() === "adamw" ? "AdamW" : "Adam";
  }
  const optimizer = dict(trainer.optimizer);
  trainer.optimizer = optimizer;
  copy(optimizer, "lr", lOpt, "initial_learning_rate");

  const lSchedule = dict(lOpt.learning_rate_schedule);
  const lrScheduler = dict(trainer.lr_scheduler);
  trainer.lr_scheduler = lrScheduler;
  if (typeof lSchedule.reduce_on_plateau === "boolean") {
    for (const k of Object.keys(lrScheduler)) lrScheduler[k] = null;
    if (lSchedule.reduce_on_plateau) {
      const plateau: Dict = { threshold_mode: "abs" };
      copy(plateau, "threshold", lSchedule, "plateau_min_delta");
      copy(plateau, "cooldown", lSchedule, "plateau_cooldown");
      copy(plateau, "factor", lSchedule, "reduction_factor");
      copy(plateau, "patience", lSchedule, "plateau_patience");
      copy(plateau, "min_lr", lSchedule, "min_learning_rate");
      lrScheduler.reduce_lr_on_plateau = plateau;
    }
  }

  const lEarly = dict(lOpt.early_stopping);
  if (typeof lEarly.stop_training_on_plateau === "boolean") {
    const early = dict(trainer.early_stopping);
    trainer.early_stopping = early;
    early.stop_training_on_plateau = lEarly.stop_training_on_plateau;
    copy(early, "min_delta", lEarly, "plateau_min_delta");
    copy(early, "patience", lEarly, "plateau_patience");
  }

  const lMining = dict(lOpt.hard_keypoint_mining);
  if (typeof lMining.online_mining === "boolean") {
    const mining = dict(trainer.online_hard_keypoint_mining);
    trainer.online_hard_keypoint_mining = mining;
    mining.online_mining = lMining.online_mining;
    for (const k of ["hard_to_easy_ratio", "min_hard_keypoints", "loss_scale"]) copy(mining, k, lMining);
    mining.max_hard_keypoints = isNum(lMining.max_hard_keypoints) ? lMining.max_hard_keypoints : null;
  }

  const lOutputs = dict(src.outputs);
  const lCkpt = dict(lOutputs.checkpointing);
  if (typeof lCkpt.latest_model === "boolean") {
    const modelCkpt = dict(trainer.model_ckpt);
    trainer.model_ckpt = modelCkpt;
    modelCkpt.save_last = lCkpt.latest_model;
  }

  return { doc, warnings };
}
