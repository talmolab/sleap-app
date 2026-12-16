/**
 * Re-ID `embedding` model type (sleap-nn >= 0.3.4): the keys the app writes
 * and reads back. Field lists are copied from sleap-nn `main` (b092d67a; the
 * same from v0.3.4): EmbeddingHeadConfig / ObjectiveConfig and its parts in
 * sleap_nn/config/model_config.py, IdentityConfig in data_config.py.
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
  DEFAULT_EMBEDDING_SETTINGS,
  embeddingNeedsTracks,
  embeddingNotes,
  embeddingProblems,
  embeddingVersionProblem,
  readEmbeddingSettings,
  type EmbeddingSettings,
} from "@/lib/embeddingModel";
import { trainingFeatureSettingsProblem, trainingFeatureVersionProblem } from "@/lib/trainingFeatureGates";
import { remoteTrainingVersionProblem } from "@/lib/remoteVersionGuard";
import { BASELINE_PROFILES, slotToHeadType } from "@/lib/trainingProfiles";
import { inferModelType } from "@/lib/launcherSpec";
import { detectModelHead } from "@/lib/models/detectModel";
import { isCropHead, usesNegativeFrames } from "@/lib/cropWarnings";
import type { WorkerInfo } from "@/lib/protocolV1/client";

const HEAD_KEYS = new Set(
  "embedding_dim num_fc_layers num_fc_units pool normalize output_stride freeze_backbone anchor_part centroid_method centroid_fallback detection_mode objective".split(" "),
);
const OBJECTIVE_KEYS = new Set("positives negatives loss sampler use_projection projection_dim".split(" "));
const POSITIVES_KEYS = new Set("scope aug_views".split(" "));
const NEGATIVES_KEYS = new Set("sources exclude_same_track restrict_same_video".split(" "));
const LOSS_KEYS = new Set("name temperature margin".split(" "));
const SAMPLER_KEYS = new Set("kind groups_per_batch samples_per_group".split(" "));
const IDENTITY_KEYS = new Set("tracks_are_proofread track_names_are_global detections_deduplicated".split(" "));

const profilesDir = join(import.meta.dir, "../../src/assets/training_profiles");
const PRESET = readFileSync(join(profilesDir, "baseline.embedding.yaml"), "utf8");
const POSE = readFileSync(join(profilesDir, "baseline_medium_rf.topdown.yaml"), "utf8");

type Obj = Record<string, unknown>;
type Doc = {
  data_config: Obj & { preprocessing: Obj; identity?: Obj };
  model_config: { backbone_config: Record<string, Obj | null>; head_configs: Record<string, Obj | null> };
  trainer_config: Obj & { eval: Obj };
};

function parse(text: string, slot = "config"): ConfigFile {
  const cf = useTrainingStore.getState().parseYamlConfig(text, `${slot}.yaml`, slot);
  if (!cf) throw new Error("parse failed");
  return cf;
}

function write(text: string, hp: Partial<ConfigHyperparams> = {}): Doc {
  const cf = parse(text);
  return yaml.load(applyHyperparamsToYaml(text, { ...cf.hyperparams, ...hp })) as Doc;
}

const head = (d: Doc) => (d.model_config.head_configs.embedding as Obj).embedding as Obj;
const keysOf = (o: unknown) => Object.keys(o as Obj);

const CUSTOM: EmbeddingSettings = {
  embeddingDim: 64,
  numFcLayers: 2,
  numFcUnits: 512,
  pool: "avg",
  normalize: false,
  freezeBackbone: true,
  anchorPart: "thorax",
  centroidMethod: null,
  centroidFallback: "geometric_median",
  detectionMode: "pose",
  positivesScope: "tracklet",
  negativeSources: ["in_batch"],
  excludeSameTrack: false,
  restrictSameVideo: true,
  loss: "triplet",
  temperature: 0.07,
  margin: 0.3,
  sampler: "within_video",
  groupsPerBatch: 4,
  samplesPerGroup: 8,
  useProjection: false,
  projectionDim: 64,
  tracksAreProofread: true,
  trackNamesAreGlobal: false,
  detectionsDeduplicated: false,
  burnIn: true,
  backgroundFill: "noise",
  cropCentering: "bbox",
  selectMetric: "mAP",
};

describe("embedding preset", () => {
  it("is listed for the embedding pipeline and parses as an embedding model", () => {
    expect(slotToHeadType("embedding", "config")).toBe("embedding");
    const p = BASELINE_PROFILES.find((x) => x.headType === "embedding");
    expect(p?.filename).toBe("baseline.embedding.yaml");
    const cf = parse(PRESET);
    expect(cf.modelType).toBe("embedding");
    expect(detectModelHead(PRESET)).toBe("embedding");
    expect(inferModelType(["embedding"])).toBe("embedding");
  });

  it("reads sleap-nn's sample-config values", () => {
    const hp = parse(PRESET).hyperparams;
    expect(hp.embedding).toEqual({
      ...DEFAULT_EMBEDDING_SETTINGS,
      tracksAreProofread: true,
      trackNamesAreGlobal: true,
      detectionsDeduplicated: true,
    });
    expect(hp.backbone).toBe("convnext");
    expect(hp.colorMode).toBe("grayscale");
    expect(hp.evalEnabled).toBe(true);
    expect(hp.visualizePredictions).toBe(true);
    expect(hp.rotationPreset).toBe("custom");
    expect(hp.rotationCustomAngle).toBe(10);
  });

  it("writes only keys sleap-nn's embedding schema has", () => {
    const d = write(PRESET);
    const wrapper = d.model_config.head_configs.embedding as Obj;
    expect(keysOf(wrapper)).toEqual(["embedding"]);
    const h = head(d);
    for (const k of keysOf(h)) expect(HEAD_KEYS.has(k)).toBe(true);
    const o = h.objective as Obj;
    for (const k of keysOf(o)) expect(OBJECTIVE_KEYS.has(k)).toBe(true);
    for (const k of keysOf(o.positives)) expect(POSITIVES_KEYS.has(k)).toBe(true);
    for (const k of keysOf(o.negatives)) expect(NEGATIVES_KEYS.has(k)).toBe(true);
    for (const k of keysOf(o.loss)) expect(LOSS_KEYS.has(k)).toBe(true);
    for (const k of keysOf(o.sampler)) expect(SAMPLER_KEYS.has(k)).toBe(true);
    for (const k of keysOf(d.data_config.identity)) expect(IDENTITY_KEYS.has(k)).toBe(true);
    // The pooled head taps the bottleneck: its stride follows the ConvNeXt max stride.
    expect(h.output_stride).toBe(32);
    expect(d.trainer_config.eval.select_metric).toBe("rank1");
  });

  it("follows a UNet's max stride so sleap-nn doesn't raise it to 32", () => {
    const d = write(PRESET, { backbone: "unet", maxStride: 16 });
    expect(d.model_config.backbone_config.unet?.max_stride).toBe(16);
    expect(head(d).output_stride).toBe(16);
  });
});

describe("embedding YAML round trip", () => {
  it("every field survives write → read", () => {
    const text = applyHyperparamsToYaml(PRESET, { ...parse(PRESET).hyperparams, embedding: CUSTOM });
    expect(parse(text).hyperparams.embedding).toEqual(CUSTOM);
  });

  it("writes each field to its sleap-nn key", () => {
    const d = write(PRESET, { embedding: CUSTOM });
    const h = head(d);
    expect(h).toMatchObject({
      embedding_dim: 64,
      num_fc_layers: 2,
      num_fc_units: 512,
      pool: "avg",
      normalize: false,
      freeze_backbone: true,
      anchor_part: "thorax",
      centroid_method: null,
      centroid_fallback: "geometric_median",
      detection_mode: "pose",
    });
    expect(h.objective).toEqual({
      positives: { scope: "tracklet", aug_views: 2 },
      negatives: { sources: ["in_batch"], exclude_same_track: false, restrict_same_video: true },
      loss: { name: "triplet", temperature: 0.07, margin: 0.3 },
      sampler: { kind: "within_video", groups_per_batch: 4, samples_per_group: 8 },
      use_projection: false,
      projection_dim: 64,
    });
    expect(d.data_config.identity).toEqual({
      tracks_are_proofread: true,
      track_names_are_global: false,
      detections_deduplicated: false,
    });
    expect(d.data_config.preprocessing).toMatchObject({ burn_in: true, background_fill: "noise", crop_centering: "bbox" });
    expect(d.trainer_config.eval.select_metric).toBe("mAP");
  });

  it("absent keys read as sleap-nn's defaults", () => {
    const minimal = yaml.dump({
      data_config: {},
      model_config: { backbone_config: { unet: { max_stride: 32 } }, head_configs: { embedding: { embedding: {} } } },
      trainer_config: {},
    });
    expect(parse(minimal).hyperparams.embedding).toEqual(DEFAULT_EMBEDDING_SETTINGS);
  });

  it("keeps keys the app doesn't edit", () => {
    const withExtra = PRESET.replace("        objective:\n", "        future_key: 7\n        objective:\n");
    expect(head(write(withExtra)).future_key).toBe(7);
  });

  it("never adds embedding keys to a pose config", () => {
    const d = write(POSE, { embedding: CUSTOM });
    expect(d.model_config.head_configs.embedding ?? null).toBeNull();
    expect("identity" in d.data_config).toBe(false);
    for (const k of ["burn_in", "background_fill", "crop_centering"]) expect(k in d.data_config.preprocessing).toBe(false);
    expect("select_metric" in d.trainer_config.eval).toBe(false);
  });

  it("drops a centering method that contradicts the anchor part", () => {
    const d = write(PRESET, { embedding: { ...CUSTOM, anchorPart: "head", centroidMethod: "bbox_center" } });
    expect(head(d).centroid_method).toBeNull();
    const noAnchor = write(PRESET, { embedding: { ...CUSTOM, anchorPart: null, centroidMethod: "anchor" } });
    expect(head(noAnchor).centroid_method).toBeNull();
  });

  it("reads a config with no embedding head as the defaults", () => {
    expect(readEmbeddingSettings({ model: { head_configs: { centroid: {} } } })).toBe(DEFAULT_EMBEDDING_SETTINGS);
  });
});

describe("embedding checks", () => {
  it("only self-supervised training goes without tracks", () => {
    expect(embeddingNeedsTracks(DEFAULT_EMBEDDING_SETTINGS)).toBe(true);
    expect(embeddingNeedsTracks({ ...DEFAULT_EMBEDDING_SETTINGS, positivesScope: "aug_view" })).toBe(false);
  });

  it("refuses what sleap-nn refuses", () => {
    expect(embeddingProblems(DEFAULT_EMBEDDING_SETTINGS)).toEqual([]);
    expect(embeddingProblems(DEFAULT_EMBEDDING_SETTINGS, { dataPipeline: "disk" })).toHaveLength(1);
    expect(embeddingProblems({ ...DEFAULT_EMBEDDING_SETTINGS, negativeSources: [] })).toHaveLength(1);
    expect(embeddingProblems({ ...DEFAULT_EMBEDDING_SETTINGS, positivesScope: "tracklet" })).toHaveLength(1);
    expect(embeddingProblems({ ...DEFAULT_EMBEDDING_SETTINGS, anchorPart: "a", centroidMethod: "bbox_center" })).toHaveLength(1);
  });

  it("notes global identities and recommended samplers", () => {
    expect(embeddingNotes(DEFAULT_EMBEDDING_SETTINGS)).toHaveLength(1);
    expect(embeddingNotes({ ...DEFAULT_EMBEDDING_SETTINGS, trackNamesAreGlobal: true })).toEqual([]);
  });

  it("is a crop head that ignores negative frames", () => {
    expect(isCropHead("embedding")).toBe(true);
    expect(usesNegativeFrames("embedding")).toBe(false);
  });
});

describe("embedding version gate (sleap-nn >= 0.3.4)", () => {
  const cf = { hyperparams: { embedding: DEFAULT_EMBEDDING_SETTINGS } };

  it("passes 0.3.4 and newer, and an unknown version", () => {
    for (const v of ["0.3.4", "0.3.5", "0.4.0a0", "0.4.0a5", null, "unknown"]) {
      expect(embeddingVersionProblem(v)).toBeNull();
    }
  });

  it("refuses older sleap-nn", () => {
    expect(embeddingVersionProblem("0.3.3")).toContain("0.3.4");
    expect(trainingFeatureVersionProblem({ modelType: "embedding", configs: [cf], version: "0.3.3" })).toContain("0.3.4");
  });

  it("ignores other pipelines and reused models", () => {
    expect(trainingFeatureVersionProblem({ modelType: "top_down", configs: [cf], version: "0.3.0" })).toBeNull();
    expect(trainingFeatureVersionProblem({ modelType: "embedding", configs: [{ ...cf, reuse: {} }], version: "0.3.0" })).toBeNull();
  });

  it("refuses an old worker in the remote guard", () => {
    const info = { sleapNnVersion: "0.3.3", features: [] } as unknown as WorkerInfo;
    expect(remoteTrainingVersionProblem({ modelType: "embedding", configs: [cf], workerInfo: info })).toContain("0.3.4");
    const ok = { sleapNnVersion: "0.3.5", features: [] } as unknown as WorkerInfo;
    expect(remoteTrainingVersionProblem({ modelType: "embedding", configs: [cf], workerInfo: ok })).toBeNull();
  });

  it("settings problems block regardless of version", () => {
    const disk = { hyperparams: { embedding: DEFAULT_EMBEDDING_SETTINGS, dataPipeline: "disk" } };
    expect(trainingFeatureSettingsProblem({ modelType: "embedding", configs: [disk] })).toContain("disk cache");
    expect(trainingFeatureSettingsProblem({ modelType: "top_down", configs: [disk] })).toBeNull();
  });
});
