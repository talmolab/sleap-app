import { describe, it, expect, beforeEach } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import {
  convertLegacyConfig,
  isLegacySleapConfig,
  isTrainingConfigFilename,
  legacyHeadKey,
} from "@/lib/legacyTrainingConfig";
import { applyHyperparamsToYaml, useTrainingStore } from "@/stores/trainingStore";

type Dict = Record<string, unknown>;

// Legacy SLEAP (TF) configs, copied from sleap-nn's own converter tests
// (tests/assets/legacy_sleap_json_configs, legacy_models).
const FIXTURES = join(import.meta.dir, "../fixtures/legacy_training_configs");
const readFixture = (name: string) => readFileSync(join(FIXTURES, `${name}_training_config.json`), "utf8");
const loadFixture = (name: string) => JSON.parse(readFixture(name)) as Dict;
const at = (doc: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Dict)[k] : undefined), doc);

describe("isLegacySleapConfig / legacyHeadKey", () => {
  it("recognizes legacy configs and maps their head to sleap-nn's key", () => {
    const cases: [string, string][] = [
      ["single_instance", "single_instance"],
      ["centroid", "centroid"],
      ["centered_instance", "centered_instance"],
      ["bottomup", "bottomup"],
      ["bottomup_multiclass", "multi_class_bottomup"],
      ["topdown_multiclass", "multi_class_topdown"],
    ];
    for (const [fixture, head] of cases) {
      const doc = loadFixture(fixture);
      expect(isLegacySleapConfig(doc)).toBe(true);
      expect(legacyHeadKey(doc)).toBe(head);
    }
  });

  it("does not treat a sleap-nn config as legacy", () => {
    const profile = yaml.load(
      readFileSync(join(import.meta.dir, "../../src/assets/training_profiles/baseline_medium_rf.centroid.yaml"), "utf8"),
    );
    expect(isLegacySleapConfig(profile)).toBe(false);
    expect(convertLegacyConfig(profile)).toBeNull();
  });

  it("accepts .json alongside .yaml/.yml", () => {
    expect(isTrainingConfigFilename("training_config.json")).toBe(true);
    expect(isTrainingConfigFilename("a.YML")).toBe(true);
    expect(isTrainingConfigFilename("a.slp")).toBe(false);
  });
});

describe("convertLegacyConfig", () => {
  it("maps a top-down ID config onto the multi-class top-down preset", () => {
    const { doc, warnings } = convertLegacyConfig(loadFixture("topdown_multiclass"))!;
    expect(warnings).toEqual([]);
    const head = "model_config.head_configs.multi_class_topdown";
    expect(at(doc, `${head}.confmaps.sigma`)).toBe(1.5);
    expect(at(doc, `${head}.confmaps.anchor_part`)).toBe("thorax");
    expect(at(doc, `${head}.class_vectors.num_fc_layers`)).toBe(3);
    expect(at(doc, `${head}.class_vectors.num_fc_units`)).toBe(64);
    expect(at(doc, `${head}.class_vectors.loss_weight`)).toBe(0.01);
    // Project-specific lists are not carried over.
    expect(at(doc, `${head}.class_vectors.classes`)).toBeNull();
    expect(at(doc, "model_config.backbone_config.unet.filters")).toBe(8);
    expect(at(doc, "model_config.backbone_config.unet.filters_rate")).toBe(1.5);
    expect(at(doc, "data_config.preprocessing.crop_size")).toBe(128);
    expect(at(doc, "trainer_config.max_epochs")).toBe(200);
    // The file's batches_per_epoch (200) is the value the old run computed, not a setting.
    expect(at(doc, "trainer_config.train_steps_per_epoch")).toBeNull();
    expect(at(doc, "trainer_config.min_train_steps_per_epoch")).toBe(200);
    expect(at(doc, "trainer_config.optimizer_name")).toBe("Adam");
    expect(at(doc, "trainer_config.lr_scheduler.reduce_lr_on_plateau.factor")).toBe(0.1);
    expect(at(doc, "trainer_config.lr_scheduler.reduce_lr_on_plateau.patience")).toBe(10);
    expect(at(doc, "trainer_config.early_stopping.patience")).toBe(20);
    // Legacy rotate:false → no rotation.
    expect(at(doc, "data_config.augmentation_config.geometric.rotation_max")).toBe(0);
  });

  it("maps bottom-up PAF settings", () => {
    const legacy = loadFixture("bottomup");
    const lPafs = at(legacy, "model.heads.multi_instance.pafs") as Dict;
    const { doc } = convertLegacyConfig(legacy)!;
    expect(at(doc, "model_config.head_configs.bottomup.pafs.sigma")).toBe(lPafs.sigma as number);
    expect(at(doc, "model_config.head_configs.bottomup.pafs.output_stride")).toBe(lPafs.output_stride as number);
    expect(at(doc, "model_config.head_configs.bottomup.pafs.edges")).toBeNull();
  });

  it("maps flips, clamps intensities, and warns about what it drops", () => {
    const legacy = loadFixture("centroid");
    const aug = at(legacy, "optimization.augmentation_config") as Dict;
    Object.assign(aug, {
      random_flip: true,
      flip_horizontal: true,
      translate: true,
      uniform_noise: true,
      uniform_noise_max_val: 10,
      rotate: true,
      rotation_min_angle: -45,
      rotation_max_angle: 45,
    });
    (at(legacy, "model") as Dict).base_checkpoint = "/old/machine/model";
    const { doc, warnings } = convertLegacyConfig(legacy)!;
    const geo = "data_config.augmentation_config.geometric";
    expect(at(doc, `${geo}.flip_p`)).toBe(0.5);
    expect(at(doc, `${geo}.rotation_min`)).toBe(-45);
    expect(at(doc, `${geo}.rotation_max`)).toBe(45);
    expect(at(doc, "data_config.augmentation_config.intensity.uniform_noise_max")).toBe(1);
    expect(at(doc, "data_config.augmentation_config.intensity.uniform_noise_p")).toBe(1);
    expect(at(doc, "model_config.pretrained_backbone_weights")).toBeNull();
    expect(warnings.some((w) => w.includes("Translation"))).toBe(true);
    expect(warnings.some((w) => w.includes("base checkpoint"))).toBe(true);

    aug.flip_horizontal = false;
    const vertical = convertLegacyConfig(legacy)!;
    expect(at(vertical.doc, `${geo}.flip_p`)).toBeUndefined();
    expect(vertical.warnings.some((w) => w.includes("Vertical flip"))).toBe(true);
  });

  it("maps 'adamw' to sleap-nn's AdamW", () => {
    const legacy = loadFixture("single_instance");
    (at(legacy, "optimization") as Dict).optimizer = "adamw";
    expect(at(convertLegacyConfig(legacy)!.doc, "trainer_config.optimizer_name")).toBe("AdamW");
  });
});

describe("parseYamlConfig with a legacy .json", () => {
  beforeEach(() => useTrainingStore.getState().reset());

  it("loads into hyperparams the dialog shows", () => {
    const parsed = useTrainingStore
      .getState()
      .parseYamlConfig(readFixture("topdown_multiclass"), "training_config.json", "centered_instance");
    expect(parsed).not.toBeNull();
    const hp = parsed!.hyperparams;
    expect(parsed!.modelType).toBe("multi_class_topdown");
    expect(hp.sigma).toBe(1.5);
    expect(hp.outputStride).toBe(2);
    expect(hp.anchorPart).toBe("thorax");
    expect(hp.classVectorsFcLayers).toBe(3);
    expect(hp.classVectorsFcUnits).toBe(64);
    expect(hp.classVectorsGlobalPool).toBe(true);
    expect(hp.classLossWeight).toBe(0.01);
    expect(hp.maxEpochs).toBe(200);
    expect(hp.trainStepsPerEpoch).toBeNull();
    expect(hp.minTrainStepsPerEpoch).toBe(200);
    expect(hp.rotationPreset).toBe("off");
    expect(hp.lrSchedulerType).toBe("reduce_lr_on_plateau");
    expect(hp.reduceLRFactor).toBe(0.1);
    expect(hp.earlyStoppingPatience).toBe(20);
    expect(hp.cropSize).toBe(128);
  });

  it("produces YAML that applyHyperparamsToYaml accepts, with no legacy keys left", () => {
    const parsed = useTrainingStore
      .getState()
      .parseYamlConfig(readFixture("bottomup"), "training_config.json", "config")!;
    const out = yaml.load(applyHyperparamsToYaml(parsed.content, parsed.hyperparams)) as Dict;
    expect(Object.keys(out).sort()).toEqual(expect.arrayContaining(["data_config", "model_config", "trainer_config"]));
    for (const legacyKey of ["model", "optimization", "outputs", "data"]) expect(legacyKey in out).toBe(false);
    expect(at(out, "model_config.head_configs.bottomup.pafs.sigma")).toBe(parsed.hyperparams.pafsSigma);
  });

  it("rejects a legacy config with no trainable head", () => {
    const legacy = loadFixture("centroid");
    (at(legacy, "model") as Dict).heads = { centroid: null };
    expect(useTrainingStore.getState().parseYamlConfig(JSON.stringify(legacy), "x.json", "centroid")).toBeNull();
  });
});
