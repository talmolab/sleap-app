/**
 * DETR box detector training (#659): sleap-nn's ConfigGenerator.detr presets,
 * the DETR settings the app writes (input size, resize, queries, decoder
 * layers, starting model), sleap-nn's input-size rule and its checks.
 */
import { describe, it, expect } from "../bun-test";
import yaml from "js-yaml";
import { Instance, LabeledFrame, Labels, Skeleton, UserBoundingBox, Video } from "@talmolab/sleap-io.js";
import { useTrainingStore, applyHyperparamsToYaml, type ConfigFile } from "@/stores/trainingStore";
import { BASELINE_PROFILES, getBaselineProfilesForHead } from "@/lib/trainingProfiles";
import {
  buildImportRfdetrArgs,
  detrBboxPadding,
  detrConfigProblem,
  detrCropAugmentation,
  detrInputMultiple,
  detrProblem,
  detrSizeStats,
  formatClassMapping,
  parseClassMapping,
  recommendDetrResolution,
} from "@/lib/detr";

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const DETR_PRESETS = [
  ["baseline.bbox_detr_dinov3_s.yaml", "pretrained", 640, 3],
  ["baseline.bbox_detr_dinov3_b.yaml", "pretrained", 704, 4],
  ["baseline.bbox_detr_rfdetr_n.yaml", "dinov2_windowed", 384, 2],
  ["baseline.bbox_detr_rfdetr_s.yaml", "dinov2_windowed", 512, 3],
  ["baseline.bbox_detr.yaml", "dinov2_windowed", 576, 4],
  ["baseline.bbox_detr_rfdetr_l.yaml", "dinov2_windowed", 704, 4],
] as const;

function load(filename: string): ConfigFile {
  const p = BASELINE_PROFILES.find((x) => x.filename === filename)!;
  return useTrainingStore.getState().parseYamlConfig(p.content, p.filename, "bbox")!;
}
const written = (cf: ConfigFile, hp: Partial<ConfigFile["hyperparams"]> = {}): Doc =>
  yaml.load(applyHyperparamsToYaml(cf.content, { ...cf.hyperparams, ...hp })) as Doc;

describe("DETR presets", () => {
  it("offers sleap-nn's six DETR presets, each needing the backbones extra", () => {
    const detr = getBaselineProfilesForHead("bbox").filter((p) => p.filename.includes("detr"));
    expect(detr.map((p) => p.filename)).toEqual(DETR_PRESETS.map((p) => p[0]));
    expect(detr.every((p) => p.requiresBackbones)).toBe(true);
    // CenterNet stays the default box detector (no extra needed).
    expect(getBaselineProfilesForHead("bbox")[0].filename).toBe("baseline.bbox_centernet.yaml");
  });

  for (const [filename, backbone, side, decLayers] of DETR_PRESETS) {
    it(`loads ${filename} as sleap-nn wrote it`, () => {
      const cf = load(filename);
      expect(cf.modelType).toBe("bbox_detr");
      const hp = cf.hyperparams;
      expect([hp.maxHeight, hp.maxWidth, hp.resizeMode, hp.detrNumQueries, hp.detrDecLayers, hp.backbone]).toEqual([side, side, "letterbox", 100, decLayers, backbone]);
      // Detectors train without rotation (it inflates boxes): `geometric: null` is off.
      expect(hp.rotationPreset).toBe("off");
      expect(detrConfigProblem(cf)).toBeNull();
      const doc = written(cf);
      expect(doc.data_config.augmentation_config.detr.shortest_sides).toEqual([side]);
      expect(doc.data_config.augmentation_config.geometric.rotation_max).toBe(0);
      expect(doc.data_config.preprocessing.scale).toBe(1);
    });
  }
});

describe("DETR settings the app writes", () => {
  it("writes input size, resize, queries and decoder layers; the crop augmentation follows the size", () => {
    const doc = written(load("baseline.bbox_detr_dinov3_s.yaml"), { maxHeight: 480, maxWidth: 800, resizeMode: "squash", detrNumQueries: 50, detrDecLayers: 4 });
    const pre = doc.data_config.preprocessing;
    expect([pre.max_height, pre.max_width, pre.resize_mode]).toEqual([480, 800, "squash"]);
    const detr = doc.model_config.head_configs.bbox_detr.detr;
    expect([detr.num_queries, detr.num_select, detr.dec_layers]).toEqual([50, 50, 4]);
    expect(doc.data_config.augmentation_config.detr.shortest_sides).toEqual([480]);
    expect(doc.data_config.augmentation_config.detr.crop_range).toEqual([320, 480]);
  });

  it("writes the starting model and class mapping, and clears them", () => {
    const cf = load("baseline.bbox_detr.yaml");
    const doc = written(cf, { initFromPath: "/proj/models/rfdetr-medium", initFromNodeMap: { mouse: "cat" } });
    expect(doc.model_config.init_from).toEqual({ path: "/proj/models/rfdetr-medium", node_map: { mouse: "cat" } });
    // Read back from a saved config, then cleared.
    const reloaded = useTrainingStore.getState().parseYamlConfig(yaml.dump(doc), "x.yaml", "bbox")!;
    expect(reloaded.hyperparams.initFromPath).toBe("/proj/models/rfdetr-medium");
    expect(reloaded.hyperparams.initFromNodeMap).toEqual({ mouse: "cat" });
    expect(written(reloaded, { initFromPath: null }).model_config.init_from).toBeNull();
  });

  it("never writes DETR keys into other configs", () => {
    const p = BASELINE_PROFILES.find((x) => x.filename === "baseline.bbox_centernet.yaml")!;
    const cn = useTrainingStore.getState().parseYamlConfig(p.content, p.filename, "bbox")!;
    expect(cn.hyperparams.maxHeight).toBeNull();
    const doc = yaml.load(applyHyperparamsToYaml(cn.content, { ...cn.hyperparams, maxHeight: 640, resizeMode: "squash" })) as Doc;
    expect("resize_mode" in doc.data_config.preprocessing).toBe(false);
    expect(doc.data_config.preprocessing.max_height ?? null).toBeNull();
  });
});

describe("sleap-nn's DETR input-size rule", () => {
  const stats = (frameHeight: number, frameWidth: number, small: number, median: number) => ({ frameHeight, frameWidth, small, median, count: 10 });

  it("matches recommend_detr_resolution (sleap-nn 0.4)", () => {
    // Expected values from sleap_nn.config_generator.architecture_estimates.recommend_detr_resolution.
    const cases: [ReturnType<typeof stats>, number, number, number, number, boolean][] = [
      [stats(1024, 1280, 40, 60), 1024, 1280, 2.5, 3.75, false],
      [stats(384, 384, 80, 100), 384, 384, 5.0, 6.25, false],
      [stats(2048, 4096, 20, 30), 640, 1280, 0.391, 0.586, true],
      [stats(480, 640, 150, 200), 288, 384, 5.625, 7.5, false],
    ];
    for (const [s, h, w, smallT, medT, tiling] of cases) {
      const r = recommendDetrResolution(s);
      expect([r.maxHeight, r.maxWidth, r.needsTiling]).toEqual([h, w, tiling]);
      expect(r.smallTokens).toBeCloseTo(smallT, 2);
      expect(r.medianTokens).toBeCloseTo(medT, 2);
    }
  });

  it("pads boxes by 5% of the median animal, and sizes the crop augmentation", () => {
    expect(detrBboxPadding(stats(100, 100, 30, 41))).toBe(2);
    expect(detrCropAugmentation(576, 1024)).toEqual({ shortest_sides: [576], crop_range: [384, 576] });
  });

  it("measures drawn boxes when there are any, else the labeled poses", () => {
    const skeleton = new Skeleton({ nodes: ["a", "b"], name: "s" });
    const video = new Video({ filename: "/v.mp4", backendMetadata: { shape: [5, 480, 640, 1] }, openBackend: false });
    const lf = new LabeledFrame({ video, frameIdx: 0 });
    const inst = Instance.empty({ skeleton });
    inst.points[0].xy = [0, 0];
    inst.points[0].visible = true;
    inst.points[1].xy = [40, 10];
    inst.points[1].visible = true;
    lf.instances.push(inst);
    const labels = new Labels({ videos: [video], skeletons: [skeleton], labeledFrames: [lf] });
    expect(detrSizeStats(labels)).toEqual({ small: 20, median: 20, frameHeight: 480, frameWidth: 640, count: 1 });
    lf.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 90, y2: 40 }));
    expect(detrSizeStats(labels)?.median).toBe(60);
  });
});

describe("DETR checks", () => {
  it("refuses what sleap-nn refuses", () => {
    const ok = { maxHeight: 640, maxWidth: 640, scale: 1, numQueries: 100, inputMultiple: 16 };
    expect(detrProblem(ok)).toBeNull();
    expect(detrProblem({ ...ok, scale: 0.5 })).toMatch(/Input scale to 1/);
    expect(detrProblem({ ...ok, maxWidth: null })).toMatch(/needs an input size/);
    expect(detrProblem({ ...ok, maxHeight: 600, inputMultiple: 32 })).toMatch(/multiple of 32/);
    expect(detrProblem({ ...ok, maxHeight: 64, maxWidth: 64, numQueries: 100 })).toMatch(/more than the 16 tokens/);
  });

  it("knows each backbone's input multiple", () => {
    expect(detrInputMultiple({ dinov2_windowed: { patch_size: 16, num_windows: 2 } })).toBe(32);
    expect(detrInputMultiple({ pretrained: { model_name: "timm/vit_small_patch16_dinov3.lvd1689m" } })).toBe(16);
  });

  it("parses a class mapping, never mapping __extra__", () => {
    expect(parseClassMapping("mouse: cat, pup:dog\n__extra__: person")).toEqual({ mouse: "cat", pup: "dog" });
    expect(parseClassMapping(" ")).toBeNull();
    expect(formatClassMapping({ mouse: "cat" })).toBe("mouse: cat");
    expect(buildImportRfdetrArgs("medium", "/p/models/rfdetr-medium")).toEqual(["import-rfdetr", "medium", "--output", "/p/models/rfdetr-medium"]);
  });
});
