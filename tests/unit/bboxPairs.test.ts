/**
 * Box pipelines, sleap-nn 0.3.5 parity:
 *  - the box detectors' IoU-NMS (`--bbox_nms_iou`) as an inference setting;
 *  - a box pair's crop model trains on crops centered on box centers
 *    (`centroid_method: bbox_center`, no anchor part), so a fixed-crop model
 *    behind a detector matches what inference feeds it;
 *  - the smallest box-crop window (`crop_bbox_min_size`);
 *  - a box detector + multi-class top-down (ID) pipeline;
 *  - a training package's inference script runs box models with `predict`.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import yaml from "js-yaml";
import { Skeleton, Video, Labels, LabeledFrame, Instance, Track } from "@talmolab/sleap-io.js";
import {
  useTrainingStore,
  applyHyperparamsToYaml,
  buildPostTrainingInferenceConfig,
  getConfigSlots,
  getSlotLabel,
  isBboxModelType,
  isBoxPairModelType,
  syncBoxPairCrops,
  type ConfigFile,
  type ModelType,
} from "@/stores/trainingStore";
import { BASELINE_PROFILES, getBaselineProfilesForHead, getRecommendedProfileForHead, slotToHeadType } from "@/lib/trainingProfiles";
import { headTypeMatches, centroidMethodOf } from "@/lib/bboxModels";
import { pickModelsForPipeline, pipelineModelsProblem, type DiscoveredModel } from "@/lib/modelDiscovery";
import { inferModelType } from "@/lib/launcherSpec";
import { buildInferenceArgs, isBoxPipeline } from "@/platform/inferenceArgs";
import { buildRemoteTrackSpecs } from "@/lib/remoteTrackSpec";
import { remoteIgnoredSettings } from "@/lib/remoteInferenceSupport";
import { buildTrainingJobFiles } from "@/lib/trainingJobFiles";
import { INFERENCE_DEFAULTS } from "@/lib/inferenceDefaults";
import { sanitizeSavedInferenceSettings } from "@/lib/inferenceSettings";

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function loadPreset(filename: string, slot: string): ConfigFile {
  const p = BASELINE_PROFILES.find((x) => x.filename === filename);
  if (!p) throw new Error(`no profile ${filename}`);
  const cf = useTrainingStore.getState().parseYamlConfig(p.content, p.filename, slot);
  if (!cf) throw new Error("parse failed");
  return cf;
}

function written(cf: ConfigFile): Doc {
  return yaml.load(applyHyperparamsToYaml(cf.content, cf.hyperparams)) as Doc;
}

function slotConfig(slot: string): ConfigFile {
  return useTrainingStore.getState().config.configs.find((c) => c.slot === slot)!;
}

const args = (over: Record<string, unknown>) =>
  buildInferenceArgs(
    { ...buildPostTrainingInferenceConfig({ modelType: "bbox", modelPaths: ["/d"], inferenceTarget: "video", videoIndex: 0 }), ...over },
    { dataPath: "/p.slp", outputPath: "/o.slp" },
  );

describe("box NMS IoU", () => {
  it("defaults to the model's own value, and is remembered like other settings", () => {
    expect(INFERENCE_DEFAULTS.bboxNmsIou).toBeNull();
    expect(sanitizeSavedInferenceSettings({ bboxNmsIou: 0.6 }).bboxNmsIou).toBe(0.6);
    expect(sanitizeSavedInferenceSettings({ bboxNmsIou: null }).bboxNmsIou).toBeNull();
    expect(sanitizeSavedInferenceSettings({ bboxNmsIou: "x" }).bboxNmsIou).toBeUndefined();
  });

  it("is sent only for box pipelines, and only when set", () => {
    expect(args({})).not.toContain("--bbox_nms_iou");
    for (const pipeline of ["bbox", "top-down-bbox", "top-down-bbox-id"]) {
      const a = args({ pipeline, modelPaths: ["/d", "/c"], bboxNmsIou: 0.7 });
      expect(a[a.indexOf("--bbox_nms_iou") + 1]).toBe("0.7");
    }
    expect(args({ pipeline: "top-down", modelPaths: ["/d", "/c"], bboxNmsIou: 0.7 })).not.toContain("--bbox_nms_iou");
    expect(isBoxPipeline("centroid")).toBe(false);
  });

  it("goes to a Connect worker, which reports it unapplied unless it applies every option", () => {
    const cfg = {
      ...buildPostTrainingInferenceConfig({ modelType: "bbox", modelPaths: ["/d"], inferenceTarget: "video", videoIndex: 0 }),
      bboxNmsIou: 0.5,
    };
    const ctx = { dataPath: "/w.slp", pathMappings: {}, videoFrameCounts: [10], currentFrameIdx: 0, activeVideoFrameCount: 10 };
    expect(buildRemoteTrackSpecs(cfg, ctx)[0].bbox_nms_iou).toBe(0.5);
    expect(buildRemoteTrackSpecs({ ...cfg, bboxNmsIou: null }, ctx)[0].bbox_nms_iou).toBeUndefined();
    expect(remoteIgnoredSettings(cfg)).toContain("Box overlap (NMS IoU)");
    expect(remoteIgnoredSettings(cfg, ["track_options_v2"])).toEqual([]);
  });
});

describe("box pair crop centering", () => {
  beforeEach(() => useTrainingStore.getState().reset());

  it("ships the box-crop presets centered on box centers", () => {
    for (const f of ["baseline_medium_rf.topdown_bbox.yaml", "baseline_large_rf.topdown_bbox.yaml"]) {
      const doc = written(loadPreset(f, "centered_instance"));
      expect(doc.model_config.head_configs.centered_instance.confmaps.centroid_method).toBe("bbox_center");
    }
  });

  it("trains a box pair's fixed-crop model on box centers, with no anchor part", () => {
    const store = useTrainingStore.getState();
    store.setConfig("modelType", "top_down_bbox");
    store.addConfigFile(loadPreset("baseline.bbox_centernet.yaml", "bbox"));
    // A classic centered-instance config with an anchor (e.g. from an earlier top-down run).
    const classic = loadPreset("baseline_medium_rf.topdown.yaml", "centered_instance");
    store.addConfigFile({ ...classic, hyperparams: { ...classic.hyperparams, anchorPart: "a" } });
    useTrainingStore.getState().updateConfigHyperparams("centered_instance", { cropMode: "fixed" });

    const ci = slotConfig("centered_instance");
    expect(ci.hyperparams.centroidMethod).toBe("bbox_center");
    expect(ci.hyperparams.anchorPart).toBeNull();
    const confmaps = written(ci).model_config.head_configs.centered_instance.confmaps;
    expect(confmaps.centroid_method).toBe("bbox_center");
    expect(confmaps.anchor_part).toBeNull();
    // An edit can't undo it.
    useTrainingStore.getState().updateConfigHyperparams("centered_instance", { anchorPart: "b" });
    expect(slotConfig("centered_instance").hyperparams.anchorPart).toBeNull();
  });

  it("leaves classic top-down alone, and applies when switching to a box pair", () => {
    const store = useTrainingStore.getState();
    store.setConfig("modelType", "top_down");
    store.addConfigFile(loadPreset("baseline_medium_rf.centroid.yaml", "centroid"));
    store.addConfigFile(loadPreset("baseline_medium_rf.topdown.yaml", "centered_instance"));
    expect(slotConfig("centered_instance").hyperparams.centroidMethod).toBeNull();
    expect("centroid_method" in written(slotConfig("centered_instance")).model_config.head_configs.centered_instance.confmaps).toBe(false);

    useTrainingStore.getState().setConfig("modelType", "top_down_bbox");
    expect(slotConfig("centered_instance").hyperparams.centroidMethod).toBe("bbox_center");
  });

  it("is a pure no-op outside box pairs or when already in place", () => {
    const ci = loadPreset("baseline_medium_rf.topdown_bbox.yaml", "centered_instance");
    const configs = [ci];
    expect(syncBoxPairCrops("top_down", configs)).toBe(configs);
    expect(syncBoxPairCrops("top_down_bbox", configs)).toBe(configs);
  });

  it("reads the centroid method back from a config", () => {
    expect(loadPreset("baseline_medium_rf.topdown_bbox.yaml", "centered_instance").hyperparams.centroidMethod).toBe("bbox_center");
    expect(centroidMethodOf({ model_config: { head_configs: { multi_class_topdown: { confmaps: { centroid_method: "bbox_center" } } } } })).toBe("bbox_center");
    expect(centroidMethodOf({ model_config: { head_configs: { centered_instance: { confmaps: {} } } } })).toBeNull();
  });

  it("lets a fixed-crop model trained on box centers follow a detector", () => {
    const boxCentered = { headKey: "centered_instance", cropMode: "fixed" as const, centroidMethod: "bbox_center" };
    const anchored = { headKey: "centered_instance", cropMode: "fixed" as const, centroidMethod: null };
    expect(headTypeMatches("centered_instance_bbox", boxCentered)).toBe(true);
    expect(headTypeMatches("centered_instance_bbox", anchored)).toBe(false);
    const det = { headKey: "bbox_centernet", cropMode: "fixed" as const };
    expect(pipelineModelsProblem("top-down-bbox", [det, boxCentered])).toBeNull();
    expect(pipelineModelsProblem("top-down-bbox", [det, anchored])).toMatch(/Missing/);
  });
});

describe("box crop min window", () => {
  it("writes the smallest crop window, or leaves it for training time", () => {
    const ci = loadPreset("baseline_medium_rf.topdown_bbox.yaml", "centered_instance");
    expect(written(ci).data_config.preprocessing.crop_bbox_min_size).toBeNull();
    const doc = written({ ...ci, hyperparams: { ...ci.hyperparams, cropBboxMinSize: 48 } });
    expect(doc.data_config.preprocessing.crop_bbox_min_size).toBe(48);
  });
});

describe("box detector + ID model (top_down_bbox_id)", () => {
  beforeEach(() => useTrainingStore.getState().reset());

  it("is a box pair whose second stage is a multi-class top-down model", () => {
    expect(isBboxModelType("top_down_bbox_id")).toBe(true);
    expect(isBoxPairModelType("top_down_bbox_id")).toBe(true);
    expect(getConfigSlots("top_down_bbox_id")).toEqual(["bbox", "centered_instance"]);
    expect(getSlotLabel("centered_instance", "top_down_bbox_id")).toBe("Multi-Class Top-Down Config");
    expect(slotToHeadType("top_down_bbox_id", "centered_instance")).toBe("multi_class_topdown_bbox");
    expect(getBaselineProfilesForHead("multi_class_topdown_bbox").map((p) => p.filename)).toEqual([
      "baseline.multi_class_topdown_bbox.yaml",
    ]);
    // The plain ID preset stays out of box pipelines, and the reverse.
    expect(getBaselineProfilesForHead("multi_class_topdown").map((p) => p.filename)).toEqual(["baseline.multi_class_topdown.yaml"]);
  });

  it("writes a multi-class top-down config with box crops and the pair's box settings", () => {
    const store = useTrainingStore.getState();
    store.setConfig("modelType", "top_down_bbox_id");
    for (const slot of getConfigSlots("top_down_bbox_id")) {
      const p = getRecommendedProfileForHead(slotToHeadType("top_down_bbox_id", slot), null)!;
      store.addConfigFile(useTrainingStore.getState().parseYamlConfig(p.content, p.filename, slot)!);
    }
    useTrainingStore.getState().updateConfigHyperparams("bbox", { bboxSource: "instances", bboxPadding: 8 });
    const doc = written(slotConfig("centered_instance"));
    expect(doc.model_config.head_configs.multi_class_topdown).toBeTruthy();
    expect(doc.data_config.preprocessing.crop_mode).toBe("bbox");
    expect(doc.data_config.bbox_source).toBe("instances");
    expect(doc.data_config.bbox_padding).toBe(8);
    expect(doc.model_config.head_configs.multi_class_topdown.confmaps.centroid_method).toBe("bbox_center");
  });

  it("finds, validates and names its two models for inference", () => {
    const det: DiscoveredModel = { path: "/det", headKey: "bbox_ssd", cropMode: "fixed", runName: null, mtimeMs: 3, checkpointFile: "best.ckpt" };
    const idBox: DiscoveredModel = { path: "/idb", headKey: "multi_class_topdown", cropMode: "bbox", runName: null, mtimeMs: 2, checkpointFile: "best.ckpt" };
    const idFixed: DiscoveredModel = { path: "/idf", headKey: "multi_class_topdown", cropMode: "fixed", runName: null, mtimeMs: 4, checkpointFile: "best.ckpt" };
    const ci: DiscoveredModel = { path: "/ci", headKey: "centered_instance", cropMode: "bbox", runName: null, mtimeMs: 5, checkpointFile: "best.ckpt" };
    expect(pickModelsForPipeline([idFixed, ci, det, idBox], "top-down-bbox-id")).toEqual(["/det", "/idb"]);
    expect(pipelineModelsProblem("top-down-bbox-id", [det, idBox])).toBeNull();
    expect(pipelineModelsProblem("top-down-bbox-id", [det, ci])).toMatch(/Missing: Multi-Class Top-Down \(box crops\)/);
    // A box-crop ID model doesn't fill the centroid-based Top-Down + ID slot.
    expect(pipelineModelsProblem("top-down-id", [{ headKey: "centroid" }, idBox])).toMatch(/Missing/);
    expect(inferModelType(["bbox_centernet", "multi_class_topdown"])).toBe("top_down_bbox_id");
    expect(
      buildPostTrainingInferenceConfig({ modelType: "top_down_bbox_id", modelPaths: ["/det", "/idb"], inferenceTarget: "video", videoIndex: 0 }).pipeline,
    ).toBe("top-down-bbox-id");
  });

  it("tracks its poses (unlike a detector alone)", () => {
    const a = args({ pipeline: "top-down-bbox-id", modelPaths: ["/d", "/c"], tracking: true });
    expect(a).toContain("--tracking");
  });
});

describe("training package inference script", () => {
  function labels(): Labels {
    const skeleton = new Skeleton({ nodes: ["a", "b"], name: "s" });
    const video = new Video({ filename: "/data/session1.mp4", backendMetadata: { shape: [50, 512, 512, 1] }, openBackend: false });
    const lf = new LabeledFrame({ video, frameIdx: 0 });
    const inst = Instance.empty({ skeleton });
    inst.points[0].xy = [10, 10];
    inst.points[0].visible = true;
    inst.points[1].xy = [60, 40];
    inst.points[1].visible = true;
    inst.track = new Track("m1");
    lf.instances.push(inst);
    return new Labels({ videos: [video], skeletons: [skeleton], labeledFrames: [lf], tracks: [inst.track] });
  }

  function script(modelType: ModelType): string {
    const configs = getConfigSlots(modelType).map((slot) => {
      const p = getRecommendedProfileForHead(slotToHeadType(modelType, slot), null)!;
      return useTrainingStore.getState().parseYamlConfig(p.content, p.filename, slot)!;
    });
    const l = labels();
    const job = buildTrainingJobFiles({
      modelType,
      configs,
      labels: l,
      labelsPath: "/data/proj.slp",
      inference: { target: "video", sampleCount: 5, skipUserLabeled: false, video: l.videos[0] },
      runTimestamp: "261116_120000",
      random: () => 0.5,
    });
    return job.files.find((f) => f.name === "inference-script.sh")?.text ?? "";
  }

  // release/0.2 runs every package script with `predict` (sleap-nn 0.4 parity),
  // so box models — which `track` refuses — get it too.
  it("runs box models with predict (track refuses them), like every other model", () => {
    expect(script("bbox")).toMatch(/sleap-nn predict /);
    expect(script("top_down_bbox_id")).toMatch(/sleap-nn predict /);
    expect(script("top_down")).toMatch(/sleap-nn predict /);
    expect(script("bbox")).not.toMatch(/sleap-nn track /);
  });
});
