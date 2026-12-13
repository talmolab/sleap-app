/**
 * Box detector training options and monitoring (#659): zoom-out, DETR
 * augmentation, empty validation frames, "Best model by", live box metrics
 * from sleap-nn's epoch_end messages, the training preview and what a trained
 * box model's config says sleap-nn resolved.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import yaml from "js-yaml";
import { useTrainingStore, applyHyperparamsToYaml, bboxSelectMetricProblem, emptyModelProgress, type ConfigFile } from "@/stores/trainingStore";
import { BASELINE_PROFILES } from "@/lib/trainingProfiles";
import { boxEvalSeries, boxLossSeries, pickBoxEpochLogs } from "@/lib/boxMonitor";
import { parsePreviewDocument } from "@/lib/trainingPreview";
import { describeBoxTraining } from "@/lib/bboxModels";

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function preset(filename: string, slot = "bbox"): ConfigFile {
  const p = BASELINE_PROFILES.find((x) => x.filename === filename)!;
  return useTrainingStore.getState().parseYamlConfig(p.content, p.filename, slot)!;
}
const written = (cf: ConfigFile, hp: Partial<ConfigFile["hyperparams"]> = {}): Doc =>
  yaml.load(applyHyperparamsToYaml(cf.content, { ...cf.hyperparams, ...hp })) as Doc;

describe("detector training options", () => {
  it("writes zoom-out for CenterNet as a detr section holding only the zoom keys", () => {
    const cn = preset("baseline.bbox_centernet.yaml");
    expect(cn.hyperparams.zoomOutEnabled).toBe(false);
    expect(written(cn).data_config.augmentation_config.detr).toBeUndefined();
    const doc = written(cn, { zoomOutEnabled: true, zoomOutP: 0.3, zoomOutMin: 0.5, zoomOutCanvas: "frame" });
    expect(doc.data_config.augmentation_config.detr).toEqual({ zoom_out_p: 0.3, zoom_out_min: 0.5, zoom_out_max: 1, zoom_out_canvas: "frame" });
    // Read back, then turned off: the section stays, with zoom-out at 0.
    const back = useTrainingStore.getState().parseYamlConfig(yaml.dump(doc), "x.yaml", "bbox")!;
    expect([back.hyperparams.zoomOutEnabled, back.hyperparams.zoomOutP, back.hyperparams.zoomOutCanvas]).toEqual([true, 0.3, "frame"]);
    expect(written(back, { zoomOutEnabled: false }).data_config.augmentation_config.detr.zoom_out_p).toBe(0);
  });

  it("writes DETR's crop / flip / multi-scale only for DETR", () => {
    const detr = written(preset("baseline.bbox_detr.yaml"), { detrCropP: 0.2, detrFlipP: 0, detrMultiScale: false });
    expect(detr.data_config.augmentation_config.detr).toMatchObject({ crop_p: 0.2, flip_p: 0, multi_scale: false, zoom_out_p: 0 });
    const ssd = written(preset("baseline.bbox_ssd.yaml"), { zoomOutEnabled: true, detrCropP: 0.2 });
    expect("crop_p" in ssd.data_config.augmentation_config.detr).toBe(false);
  });

  it("writes empty validation frames and the best-model metric only for detectors", () => {
    const doc = written(preset("baseline.bbox_ssd.yaml"), { valNegativeFrames: true, bboxSelectMetric: "bbox_AP50", evalEnabled: true });
    expect(doc.data_config.val_negative_frames).toBe(true);
    expect(doc.trainer_config.eval.select_metric).toBe("bbox_AP50");
    const back = useTrainingStore.getState().parseYamlConfig(yaml.dump(doc), "x.yaml", "bbox")!;
    expect([back.hyperparams.valNegativeFrames, back.hyperparams.bboxSelectMetric]).toEqual([true, "bbox_AP50"]);
    expect("select_metric" in written(back, { bboxSelectMetric: null }).trainer_config.eval).toBe(false);
    // sleap-nn's "rank1" default (saved in every run's config) reads as Auto.
    const rank1 = { ...doc, trainer_config: { ...doc.trainer_config, eval: { ...doc.trainer_config.eval, select_metric: "rank1" } } };
    expect(useTrainingStore.getState().parseYamlConfig(yaml.dump(rank1), "x.yaml", "bbox")!.hyperparams.bboxSelectMetric).toBeNull();
    const pose = written(preset("baseline_medium_rf.topdown.yaml", "centered_instance"), { valNegativeFrames: true, bboxSelectMetric: "bbox_mAP" });
    expect("val_negative_frames" in pose.data_config).toBe(false);
    expect(pose.trainer_config.eval.select_metric).toBeUndefined();
  });

  it("refuses a box best-model metric with evaluation off, as sleap-nn does", () => {
    expect(bboxSelectMetricProblem({ bboxSelectMetric: "bbox_mAP", evalEnabled: false })).toMatch(/needs epoch-end evaluation/);
    expect(bboxSelectMetricProblem({ bboxSelectMetric: "val_loss", evalEnabled: false })).toBeNull();
    expect(bboxSelectMetricProblem({ bboxSelectMetric: null, evalEnabled: false })).toBeNull();
  });

  it("reads an explicit `geometric: null` as no rotation", () => {
    const p = BASELINE_PROFILES.find((x) => x.filename === "baseline.bbox_centernet.yaml")!;
    const doc = yaml.load(p.content) as Doc;
    doc.data_config.augmentation_config.geometric = null;
    expect(useTrainingStore.getState().parseYamlConfig(yaml.dump(doc), "x.yaml", "bbox")!.hyperparams.rotationPreset).toBe("off");
  });
});

describe("live box metrics", () => {
  beforeEach(() => useTrainingStore.getState().reset());

  it("keeps a detector's loss terms and box eval metrics from epoch_end logs", () => {
    expect(pickBoxEpochLogs({ "val/loss": 1, "train/center_loss": 0.4, "eval/val/bbox_mAP": 0.5, "eval/val/bbox_AP50": Number.NaN, "eval/val/rank1": 0.9 }))
      .toEqual({ "train/center_loss": 0.4, "eval/val/bbox_mAP": 0.5 });
    expect(pickBoxEpochLogs({ "val/loss": 1 })).toBeUndefined();
  });

  it("builds per-epoch series, skipping epochs without the metric", () => {
    const samples: { epoch: number; box?: Record<string, number> }[] = [
      { epoch: 0, box: { "val/cls_loss": 2, "val/box_loss": 1 } },
      { epoch: 1, box: { "val/cls_loss": 1.5, "val/box_loss": 0.8, "eval/val/bbox_mAP": 0.3 } },
      { epoch: 2 },
    ];
    expect(boxEvalSeries(samples)).toEqual([{ key: "eval/val/bbox_mAP", label: "mAP", x: [1], y: [0.3] }]);
    expect(boxLossSeries(samples).map((s) => [s.label, s.y])).toEqual([["val cls", [2, 1.5]], ["val box", [1, 0.8]]]);
  });

  it("records the box metrics with the epoch", () => {
    useTrainingStore.setState({ models: [emptyModelProgress("det")] });
    useTrainingStore.getState().recordEpoch(0, { epoch: 0, trainLoss: 1, valLoss: 2, box: { "eval/val/bbox_mAP": 0.4 } });
    expect(useTrainingStore.getState().models[0].epochSamples[0].box).toEqual({ "eval/val/bbox_mAP": 0.4 });
  });
});

describe("training preview and trained box configs", () => {
  it("parses sleap-nn's preview documents, tolerating missing fields", () => {
    const doc = parsePreviewDocument({
      version: 1,
      image: { width: 384, height: 384 },
      skeleton: { nodes: ["a", "b"], edges: [[0, 1]] },
      instances: [
        { bbox: [1, 2, 30, 40], score: 0.9, label: "object" },
        { points: [[5, 6], null], point_scores: [1, 0] },
      ],
    });
    expect([doc.width, doc.edges, doc.instances[0].bbox, doc.instances[0].score, doc.instances[1].points]).toEqual([384, [[0, 1]], [1, 2, 30, 40], 0.9, [[5, 6], null]]);
    expect(parsePreviewDocument(null)).toEqual({ width: null, height: null, edges: [], instances: [] });
  });

  it("describes what sleap-nn resolved for a trained box model", () => {
    const rows = describeBoxTraining({
      data_config: { bbox_source: "instances", bbox_padding: 10, preprocessing: { crop_mode: "fixed" } },
      model_config: { head_configs: { bbox_ssd: { ssd: { categories: ["object"], anchor_sizes: [12.4, 30.2, 61] } } } },
    });
    expect(rows).toEqual([
      { label: "Training boxes", value: "boxes around poses" },
      { label: "Box padding (px)", value: "10" },
      { label: "SSD anchor sizes (px)", value: "12, 30, 61" },
      { label: "Classes", value: "object" },
    ]);
    const crop = describeBoxTraining({ data_config: { bbox_source: "bboxes", preprocessing: { crop_mode: "bbox", crop_size: 160, crop_bbox_min_size: 37.6 } }, model_config: { head_configs: { centered_instance: {} } } });
    expect(crop).toContainEqual({ label: "Min crop window (px)", value: "38" });
    expect(describeBoxTraining({ data_config: {}, model_config: { head_configs: { centroid: {} } } })).toEqual([]);
  });
});
