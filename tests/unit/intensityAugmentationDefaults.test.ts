/**
 * Intensity augmentation ranges must be on sleap-nn's scale (IntensityConfig):
 * noise is a fraction of full brightness (0–1, multiplied by 255), contrast
 * and brightness are factors around 1. The profiles had Gaussian noise mean
 * 5.0 / std 1.0 (every pixel pushed to white once it was ticked), uniform
 * noise up to 1.0, and brightness 0–2.
 */

import { describe, it, expect, beforeEach } from "../bun-test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { INTENSITY_DEFAULTS, defaultHyperparams, useTrainingStore } from "@/stores/trainingStore";

const PROFILE_DIR = join(import.meta.dir, "../../src/assets/training_profiles");
const profiles = readdirSync(PROFILE_DIR).filter((f) => f.endsWith(".yaml"));

/** sleap-nn's IntensityConfig defaults (sleap_nn/config/data_config.py). */
const SLEAP_NN_INTENSITY = {
  uniform_noise_min: 0.0,
  uniform_noise_max: 0.04,
  gaussian_noise_mean: 0.0,
  gaussian_noise_std: 0.02,
  contrast_min: 0.9,
  contrast_max: 1.1,
  brightness_min: 0.9,
  brightness_max: 1.1,
};

const intensityOf = (text: string) =>
  ((yaml.load(text) as { data_config: { augmentation_config: { intensity: Record<string, number> } } })
    .data_config.augmentation_config.intensity);

beforeEach(() => useTrainingStore.getState().reset());

describe("bundled training profiles", () => {
  it("are all checked", () => {
    expect(profiles.length).toBeGreaterThanOrEqual(15);
  });

  for (const name of profiles) {
    it(`${name} uses sleap-nn's intensity ranges`, () => {
      const text = readFileSync(join(PROFILE_DIR, name), "utf8");
      const int = intensityOf(text);
      if (int === null) {
        // sleap-nn's generated configs (the DETR presets) leave intensity unset:
        // the app then fills in INTENSITY_DEFAULTS, which must be sleap-nn's.
        const cf = useTrainingStore.getState().parseYamlConfig(text, name, "bbox")!;
        expect(cf.hyperparams).toMatchObject(INTENSITY_DEFAULTS);
        return;
      }
      for (const [key, value] of Object.entries(SLEAP_NN_INTENSITY)) {
        expect([key, int[key]]).toEqual([key, value]);
      }
    });
  }
});

describe("INTENSITY_DEFAULTS", () => {
  it("match sleap-nn's", () => {
    expect(INTENSITY_DEFAULTS).toEqual({
      uniformNoiseMin: SLEAP_NN_INTENSITY.uniform_noise_min,
      uniformNoiseMax: SLEAP_NN_INTENSITY.uniform_noise_max,
      gaussianNoiseMean: SLEAP_NN_INTENSITY.gaussian_noise_mean,
      gaussianNoiseStd: SLEAP_NN_INTENSITY.gaussian_noise_std,
      contrastMin: SLEAP_NN_INTENSITY.contrast_min,
      contrastMax: SLEAP_NN_INTENSITY.contrast_max,
      brightnessMin: SLEAP_NN_INTENSITY.brightness_min,
      brightnessMax: SLEAP_NN_INTENSITY.brightness_max,
    });
  });

  it("are what a new config starts with", () => {
    expect(defaultHyperparams).toMatchObject(INTENSITY_DEFAULTS);
  });

  // A config file missing the ranges (e.g. hand-written) falls back to them.
  it("fill in a loaded config that leaves the ranges out", () => {
    const text = readFileSync(join(PROFILE_DIR, "baseline_medium_rf.centroid.yaml"), "utf8");
    const doc = yaml.load(text) as { data_config: { augmentation_config: { intensity: Record<string, number> } } };
    doc.data_config.augmentation_config.intensity = {};
    const parsed = useTrainingStore.getState().parseYamlConfig(yaml.dump(doc), "c.yaml", "centroid");
    expect(parsed?.hyperparams).toMatchObject(INTENSITY_DEFAULTS);
  });
});
