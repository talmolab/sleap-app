import { describe, it, expect } from "../bun-test";
import yaml from "js-yaml";
import {
  BASELINE_PROFILES,
  getBaselineProfilesForHead,
  getDefaultProfileForHead,
  getRecommendedProfileForHead,
  slotToHeadType,
} from "@/lib/trainingProfiles";
import { getConfigSlots } from "@/stores/trainingStore";

describe("trainingProfiles", () => {
  it("every bundled preset saves sample predictions for the Training Monitor", () => {
    // The monitor's sample-prediction viewer reads <run>/viz/*.png, which
    // sleap-nn writes only with visualize_preds_during_training on (its DETR
    // recipe turns it off; the app's presets keep it on for every model).
    for (const p of BASELINE_PROFILES) {
      const doc = yaml.load(p.content) as { trainer_config: { visualize_preds_during_training?: boolean } };
      expect([p.filename, doc.trainer_config.visualize_preds_during_training]).toEqual([p.filename, true]);
    }
  });

  it("has 25 baseline profiles", () => {
    // 10 pose presets + 8 box detectors (CenterNet, SSD, 6 DETR) + 2 box-crop centered
    // instance + 1 box-crop multi-class top-down + 3 ViT (pretrained DINOv3) pose presets
    // + 1 re-ID embedding.
    expect(BASELINE_PROFILES).toHaveLength(25);
  });

  it("returns correct profiles for centroid", () => {
    const profiles = getBaselineProfilesForHead("centroid");
    expect(profiles).toHaveLength(2);
    expect(profiles[0].filename).toContain("medium_rf");
    expect(profiles[1].filename).toContain("large_rf");
  });

  it("centroid's large-RF profile doubles max_stride, drops filters_rate, and standardizes filters to 32, matching every other head's medium→large delta", () => {
    interface UnetDoc {
      model_config: { backbone_config: { unet: { max_stride: number; filters_rate: number; filters: number } } };
    }
    const [medium, large] = getBaselineProfilesForHead("centroid");
    const mediumDoc = yaml.load(medium.content) as UnetDoc;
    const largeDoc = yaml.load(large.content) as UnetDoc;
    const mediumUnet = mediumDoc.model_config.backbone_config.unet;
    const largeUnet = largeDoc.model_config.backbone_config.unet;
    expect(mediumUnet.max_stride).toBe(16);
    expect(largeUnet.max_stride).toBe(32);
    expect(mediumUnet.filters_rate).toBe(2.0);
    expect(largeUnet.filters_rate).toBe(1.5);
    // Large RF always standardizes to 32 filters, regardless of what the
    // matching Medium RF profile uses (16 for centroid/single, 24 for
    // topdown) — every baseline_large_rf.*.yaml agrees on this.
    expect(largeUnet.filters).toBe(32);
  });

  it("returns correct profiles for centered_instance", () => {
    const profiles = getBaselineProfilesForHead("centered_instance");
    expect(profiles).toHaveLength(3);
    expect(profiles[0].filename).toContain("medium_rf");
    expect(profiles[1].filename).toContain("large_rf");
    expect(profiles[2].filename).toBe("baseline_vit.topdown.yaml");
  });

  it("returns correct profiles for bottomup", () => {
    expect(getBaselineProfilesForHead("bottomup")).toHaveLength(3);
  });

  it("returns correct profiles for single_instance", () => {
    expect(getBaselineProfilesForHead("single_instance")).toHaveLength(3);
  });

  it("returns correct profiles for multi_class_bottomup", () => {
    const profiles = getBaselineProfilesForHead("multi_class_bottomup");
    expect(profiles).toHaveLength(1);
    expect(profiles[0].filename).toBe("baseline.multi_class_bottomup.yaml");
  });

  it("returns correct profiles for multi_class_topdown", () => {
    const profiles = getBaselineProfilesForHead("multi_class_topdown");
    expect(profiles).toHaveLength(1);
    expect(profiles[0].filename).toBe("baseline.multi_class_topdown.yaml");
  });

  it("returns the medium-RF profile as centroid's default", () => {
    const p = getDefaultProfileForHead("centroid");
    expect(p).toBeDefined();
    expect(p!.filename).toBe("baseline_medium_rf.centroid.yaml");
  });

  it("returns undefined for unknown head type", () => {
    expect(getDefaultProfileForHead("nonexistent")).toBeUndefined();
  });

  describe("getRecommendedProfileForHead", () => {
    it("picks the medium-RF profile when the recommendation says medium", () => {
      const p = getRecommendedProfileForHead("centroid", { tier: "medium", maxStride: 16, filtersRate: 2.0, reason: "" });
      expect(p!.filename).toBe("baseline_medium_rf.centroid.yaml");
    });

    it("picks the large-RF profile when the recommendation says large", () => {
      const p = getRecommendedProfileForHead("centroid", { tier: "large", maxStride: 32, filtersRate: 1.5, reason: "" });
      expect(p!.filename).toBe("baseline_large_rf.centroid.yaml");
    });

    it("falls back to the medium-RF profile when there's no recommendation (e.g. no project loaded)", () => {
      const p = getRecommendedProfileForHead("centered_instance", null);
      expect(p!.filename).toBe("baseline_medium_rf.topdown.yaml");
    });

    it("ignores the recommendation for single-profile head types (no RF tiers to choose between)", () => {
      const p = getRecommendedProfileForHead("multi_class_bottomup", { tier: "large", maxStride: 32, filtersRate: 1.5, reason: "" });
      expect(p!.filename).toBe("baseline.multi_class_bottomup.yaml");
    });

    it("returns undefined for an unknown head type", () => {
      expect(getRecommendedProfileForHead("nonexistent", null)).toBeUndefined();
    });
  });

  it("every profile has a unique, non-empty display label", () => {
    const labels = BASELINE_PROFILES.map((p) => p.label);
    expect(labels.every((l) => l.length > 0)).toBe(true);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("RF-tiered profiles' labels say which tier they are; single-profile heads' don't", () => {
    for (const p of BASELINE_PROFILES) {
      // The box detector's presets are styles (CenterNet / SSD / DETR), and the
      // ViT presets a backbone, not RF tiers.
      const isVit = p.filename.startsWith("baseline_vit.");
      const isTiered =
        p.headType !== "bbox" && !isVit && getBaselineProfilesForHead(p.headType).filter((q) => !q.filename.startsWith("baseline_vit.")).length > 1;
      expect(p.label.includes("RF)"), p.filename).toBe(isTiered);
    }
  });

  it("all profiles have non-empty content", () => {
    for (const p of BASELINE_PROFILES) {
      expect(p.content.length).toBeGreaterThan(100);
    }
  });

  it("every profile defaults to the Cache in Memory pipeline with 2 dataloader workers", () => {
    // Matches legacy SLEAP's own default (talmolab/sleap commit a03bacc53,
    // "Change default data pipeline to 'Cache in Memory' for better
    // performance") — `data_pipeline_fw: torch_dataset` ("Stream", no
    // caching) silently overrode the app-level `defaultHyperparams.dataPipeline
    // = "memory"` for every freshly-loaded pipeline, since baseline profiles
    // are what actually get parsed. num_workers only helps with a caching
    // pipeline (sleap-nn: "0 means loaded in main process"), so it's bumped
    // from 0 to 2 alongside it.
    for (const p of BASELINE_PROFILES) {
      const doc = yaml.load(p.content) as {
        data_config: { data_pipeline_fw: string };
        trainer_config: {
          train_data_loader: { num_workers: number };
          val_data_loader: { num_workers: number };
        };
      };
      expect(doc.data_config.data_pipeline_fw, p.filename).toBe("torch_dataset_cache_img_memory");
      expect(doc.trainer_config.train_data_loader.num_workers, p.filename).toBe(2);
      expect(doc.trainer_config.val_data_loader.num_workers, p.filename).toBe(2);
    }
  });

  describe("slotToHeadType", () => {
    it("maps centroid slot directly", () => {
      expect(slotToHeadType("top_down", "centroid")).toBe("centroid");
    });

    it("maps centered_instance slot directly", () => {
      expect(slotToHeadType("top_down", "centered_instance")).toBe("centered_instance");
    });

    it("maps config slot for single_animal to single_instance", () => {
      expect(slotToHeadType("single_animal", "config")).toBe("single_instance");
    });

    it("maps config slot for bottom_up to bottomup", () => {
      expect(slotToHeadType("bottom_up", "config")).toBe("bottomup");
    });

    it("maps config slot for bottom_up_id to multi_class_bottomup", () => {
      expect(slotToHeadType("bottom_up_id", "config")).toBe("multi_class_bottomup");
    });

    it("maps top_down_id's crop-stage slot to multi_class_topdown, not centered_instance", () => {
      expect(slotToHeadType("top_down_id", "centroid")).toBe("centroid");
      expect(slotToHeadType("top_down_id", "centered_instance")).toBe("multi_class_topdown");
    });
  });

  // Top-Down + ID used to resolve its second stage to the plain centered-instance
  // preset, training a pose model with no identity head.
  it("every top_down_id slot resolves to its own head's preset", () => {
    const files = getConfigSlots("top_down_id").map(
      (slot) => getRecommendedProfileForHead(slotToHeadType("top_down_id", slot), null)?.filename,
    );
    expect(files).toEqual(["baseline_medium_rf.centroid.yaml", "baseline.multi_class_topdown.yaml"]);
  });
});
