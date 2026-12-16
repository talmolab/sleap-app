/**
 * Experimental centered-instance heads (ProbPose, cosine, ImCorr, chirality)
 * and the SimCC decoder (sleap-nn 0.4.0a1–a3): the keys the app writes and
 * reads back. Field names and defaults are copied from sleap-nn `main`
 * (CenteredInstanceConfMapsConfig in sleap_nn/config/model_config.py;
 * SimCCSpec in sleap_nn/architectures/simcc_head.py).
 */
import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import {
  applyHyperparamsToYaml,
  useTrainingStore,
  type ConfigFile,
  type ConfigHyperparams,
} from "@/stores/trainingStore";
import {
  DEFAULT_CROP_HEAD_EXTRAS,
  cropHeadExtrasMinVersion,
  cropHeadExtrasProblems,
  cropHeadExtrasVersionProblem,
  readCropHeadExtras,
  simccDecoder,
  simccVariant,
  type CropHeadExtras,
} from "@/lib/cropHeadExtras";
import { trainingFeatureVersionProblem } from "@/lib/trainingFeatureGates";
import { remoteTrainingVersionProblem } from "@/lib/remoteVersionGuard";
import type { WorkerInfo } from "@/lib/protocolV1/client";

/** CenteredInstanceConfMapsConfig's fields (sleap-nn main). */
const CONFMAPS_KEYS = new Set(
  ("part_names anchor_part centroid_method centroid_fallback sigma output_stride loss_weight probpose_head probpose_loss_weight " +
    "probpose_eoks_head probpose_eoks_loss_weight cosine_head cosine_scale imcorr_head imcorr_proj_channels imcorr_window " +
    "imcorr_hidden_dim imcorr_max_offset imcorr_loss_weight chirality_head chirality_view_factored chirality_loss_weight " +
    "chirality_anterior_node chirality_posterior_node chirality_bilateral_pairs chirality_feature_source chirality_pos_weight").split(" "),
);
/** The keys sleap-nn 0.3.x / 0.4.0a0 know (none of the extras). */
const LEGACY_KEYS = new Set("part_names anchor_part centroid_method centroid_fallback sigma output_stride loss_weight".split(" "));

const profilesDir = join(import.meta.dir, "../../src/assets/training_profiles");
const TOPDOWN = readFileSync(join(profilesDir, "baseline_medium_rf.topdown.yaml"), "utf8");
const VIT_TOPDOWN = readFileSync(join(profilesDir, "baseline_vit.topdown.yaml"), "utf8");
const MULTI_CLASS = readFileSync(join(profilesDir, "baseline.multi_class_topdown.yaml"), "utf8");

type Obj = Record<string, unknown>;
type Doc = { model_config: { backbone_config: Record<string, Obj | null>; head_configs: Record<string, Obj | null> } };

function parse(text: string, slot = "centered_instance"): ConfigFile {
  const cf = useTrainingStore.getState().parseYamlConfig(text, `${slot}.yaml`, slot);
  if (!cf) throw new Error("parse failed");
  return cf;
}
function writeText(text: string, hp: Partial<ConfigHyperparams> = {}, slot = "centered_instance"): string {
  return applyHyperparamsToYaml(text, { ...parse(text, slot).hyperparams, ...hp });
}
const write = (text: string, hp: Partial<ConfigHyperparams> = {}, slot?: string) => yaml.load(writeText(text, hp, slot)) as Doc;
const confmaps = (d: Doc, head = "centered_instance") => (d.model_config.head_configs[head] as Obj).confmaps as Obj;

const ALL_ON: CropHeadExtras = {
  probpose: true,
  probposeLossWeight: 0.004,
  probposeEoks: true,
  probposeEoksLossWeight: 0.003,
  cosine: true,
  cosineScale: 2.0,
  imcorr: true,
  imcorrProjChannels: 24,
  imcorrWindow: 7,
  imcorrHiddenDim: 48,
  imcorrMaxOffset: 3.0,
  imcorrLossWeight: 0.02,
  chirality: true,
  chiralityViewFactored: true,
  chiralityLossWeight: 0.001,
  chiralityAnteriorNode: "head",
  chiralityPosteriorNode: "tail",
  chiralityBilateralPairs: [["left_ear", "right_ear"]],
  chiralityFeatureSource: "encoder",
  chiralityPosWeight: 2.0,
};

describe("experimental centered-instance heads: YAML", () => {
  it("a config without them reads as off, and gains no keys when written", () => {
    expect(parse(TOPDOWN).hyperparams.cropExtras).toEqual(DEFAULT_CROP_HEAD_EXTRAS);
    for (const k of Object.keys(confmaps(write(TOPDOWN)))) expect(LEGACY_KEYS.has(k)).toBe(true);
  });

  it("every field survives write → read", () => {
    const text = writeText(TOPDOWN, { cropExtras: ALL_ON });
    expect(parse(text).hyperparams.cropExtras).toEqual(ALL_ON);
  });

  it("writes sleap-nn's key names, all known to its schema", () => {
    const c = confmaps(write(TOPDOWN, { cropExtras: ALL_ON }));
    for (const k of Object.keys(c)) expect(CONFMAPS_KEYS.has(k)).toBe(true);
    expect(c).toMatchObject({
      probpose_head: true,
      probpose_loss_weight: 0.004,
      probpose_eoks_head: true,
      probpose_eoks_loss_weight: 0.003,
      cosine_head: true,
      cosine_scale: 2.0,
      imcorr_head: true,
      imcorr_proj_channels: 24,
      imcorr_window: 7,
      imcorr_hidden_dim: 48,
      imcorr_max_offset: 3.0,
      imcorr_loss_weight: 0.02,
      chirality_head: true,
      chirality_view_factored: true,
      chirality_loss_weight: 0.001,
      chirality_anterior_node: "head",
      chirality_posterior_node: "tail",
      chirality_bilateral_pairs: [["left_ear", "right_ear"]],
      chirality_feature_source: "encoder",
      chirality_pos_weight: 2.0,
    });
  });

  it("writes only the groups that are on", () => {
    const c = confmaps(write(TOPDOWN, { cropExtras: { ...DEFAULT_CROP_HEAD_EXTRAS, imcorr: true } }));
    expect(c.imcorr_head).toBe(true);
    for (const k of ["probpose_head", "cosine_head", "chirality_head"]) expect(k in c).toBe(false);
  });

  it("chirality at sleap-nn's defaults stays loadable by 0.4.0a2 (no 0.4.0a3 keys)", () => {
    const x = { ...ALL_ON, chiralityFeatureSource: "decoder" as const, chiralityPosWeight: 1.0 };
    const c = confmaps(write(TOPDOWN, { cropExtras: x }));
    expect("chirality_feature_source" in c).toBe(false);
    expect("chirality_pos_weight" in c).toBe(false);
  });

  it("turning a group off writes it off where the file already has it", () => {
    const on = writeText(TOPDOWN, { cropExtras: ALL_ON });
    const c = confmaps(write(on, { cropExtras: DEFAULT_CROP_HEAD_EXTRAS }));
    expect(c.probpose_head).toBe(false);
    expect(c.probpose_eoks_head).toBe(false);
    expect(c.cosine_head).toBe(false);
    expect(c.imcorr_head).toBe(false);
    expect(c.chirality_head).toBe(false);
    expect(c.chirality_view_factored).toBe(false);
  });

  it("keeps the ImCorr window odd", () => {
    expect(confmaps(write(TOPDOWN, { cropExtras: { ...DEFAULT_CROP_HEAD_EXTRAS, imcorr: true, imcorrWindow: 6 } })).imcorr_window).toBe(7);
  });

  it("reads node indices as strings", () => {
    const x = readCropHeadExtras({
      centered_instance: { confmaps: { chirality_head: true, chirality_anterior_node: 0, chirality_posterior_node: 3, chirality_bilateral_pairs: [[1, 2]] } },
    });
    expect([x.chiralityAnteriorNode, x.chiralityPosteriorNode, x.chiralityBilateralPairs]).toEqual(["0", "3", [["1", "2"]]]);
  });

  it("never touches a multi-class top-down head (its schema has none of these)", () => {
    const d = write(MULTI_CLASS, { cropExtras: ALL_ON }, "centered_instance");
    for (const k of Object.keys(confmaps(d, "multi_class_topdown"))) expect(LEGACY_KEYS.has(k)).toBe(true);
  });
});

describe("SimCC decoder", () => {
  it("parses and builds sleap-nn's vit_decoder strings", () => {
    expect(simccVariant("simcc_b:320x192:s2")).toBe("simcc_b");
    expect(simccVariant("unet")).toBeNull();
    expect(simccDecoder("simcc_a", 192)).toBe("simcc_a:192x192");
    expect(simccDecoder("simcc_b", 256, "simcc_a:192x192:s2:k8")).toBe("simcc_b:256x256:s2:k8");
  });

  it("writes the decoder with the config's crop size, and reads it back", () => {
    const vitHp = parse(VIT_TOPDOWN).hyperparams;
    const text = writeText(VIT_TOPDOWN, { cropSize: 224, outputStride: 16, vit: { ...vitHp.vit, decoder: "simcc_a:192x192" } });
    const d = yaml.load(text) as Doc;
    expect(d.model_config.backbone_config.pretrained?.vit_decoder).toBe("simcc_a:224x224");
    expect(parse(text).hyperparams.vit.decoder).toBe("simcc_a:224x224");
  });

  it("checks crop size and stride", () => {
    const x = DEFAULT_CROP_HEAD_EXTRAS;
    expect(cropHeadExtrasProblems(x, { simcc: "simcc_a", cropSize: 192, maxStride: 32, outputStride: 16 })).toEqual([]);
    expect(cropHeadExtrasProblems(x, { simcc: "simcc_a", cropSize: null, maxStride: 32, outputStride: 16 })).toHaveLength(1);
    expect(cropHeadExtrasProblems(x, { simcc: "simcc_a", cropSize: 200, maxStride: 32, outputStride: 16 })).toHaveLength(1);
    expect(cropHeadExtrasProblems(x, { simcc: "simcc_b", cropSize: 192, maxStride: 32, outputStride: 16 })).toHaveLength(1);
  });
});

describe("chirality checks", () => {
  it("needs a body axis of two different skeleton nodes", () => {
    const on = { ...DEFAULT_CROP_HEAD_EXTRAS, chirality: true };
    expect(cropHeadExtrasProblems(on)).toHaveLength(1);
    expect(cropHeadExtrasProblems({ ...on, chiralityAnteriorNode: "a", chiralityPosteriorNode: "a" })).toHaveLength(1);
    expect(cropHeadExtrasProblems({ ...on, chiralityAnteriorNode: "a", chiralityPosteriorNode: "b" }, { skeletonNodes: ["a", "b"] })).toEqual([]);
    expect(cropHeadExtrasProblems({ ...on, chiralityAnteriorNode: "a", chiralityPosteriorNode: "z" }, { skeletonNodes: ["a", "b"] })).toHaveLength(1);
  });

  it("view-factored needs bilateral pairs", () => {
    const on = { ...DEFAULT_CROP_HEAD_EXTRAS, chirality: true, chiralityAnteriorNode: "a", chiralityPosteriorNode: "b", chiralityViewFactored: true };
    expect(cropHeadExtrasProblems(on)).toHaveLength(1);
    expect(cropHeadExtrasProblems({ ...on, chiralityBilateralPairs: [["l", "r"]] })).toEqual([]);
  });
});

describe("version gates", () => {
  const D = DEFAULT_CROP_HEAD_EXTRAS;
  it("names the newest feature in use", () => {
    expect(cropHeadExtrasMinVersion(D)).toBeNull();
    expect(cropHeadExtrasMinVersion({ ...D, cosine: true })?.version).toBe("0.4.0a1");
    expect(cropHeadExtrasMinVersion({ ...D, probpose: true })?.version).toBe("0.4.0a1");
    expect(cropHeadExtrasMinVersion({ ...D, imcorr: true })?.version).toBe("0.4.0a2");
    expect(cropHeadExtrasMinVersion({ ...D, chirality: true })?.version).toBe("0.4.0a2");
    expect(cropHeadExtrasMinVersion({ ...D, chirality: true, chiralityFeatureSource: "encoder" })?.version).toBe("0.4.0a3");
    expect(cropHeadExtrasMinVersion(D, "simcc_a:192x192")?.version).toBe("0.4.0a3");
  });

  it("refuses older sleap-nn, passes newer and unknown", () => {
    expect(cropHeadExtrasVersionProblem({ ...D, imcorr: true }, "unet", "0.4.0a1")).toContain("0.4.0a2");
    expect(cropHeadExtrasVersionProblem({ ...D, imcorr: true }, "unet", "0.4.0a2")).toBeNull();
    expect(cropHeadExtrasVersionProblem({ ...D, probpose: true }, "unet", "0.3.5")).toContain("0.4.0a1");
    expect(cropHeadExtrasVersionProblem({ ...D, probpose: true }, "unet", null)).toBeNull();
  });

  it("gates local and remote training", () => {
    const cf = { hyperparams: { cropExtras: { ...D, chirality: true }, vit: { decoder: "unet" } } };
    expect(trainingFeatureVersionProblem({ modelType: "top_down", configs: [cf], version: "0.4.0a1" })).toContain("0.4.0a2");
    expect(trainingFeatureVersionProblem({ modelType: "top_down", configs: [{ ...cf, reuse: {} }], version: "0.4.0a1" })).toBeNull();
    const old = { sleapNnVersion: "0.4.0a1", features: [] } as unknown as WorkerInfo;
    expect(remoteTrainingVersionProblem({ modelType: "top_down", configs: [cf], workerInfo: old })).toContain("0.4.0a2");
  });
});
