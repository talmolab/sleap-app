/**
 * The Condensed layouts follow PyQt SLEAP's dialog, and every setting of the
 * Full Configuration windows is accounted for: placed in a PyQt box, or
 * listed as app-only (it then shows in "Other"). A new field must be put
 * in one of the two on purpose.
 */

import { describe, it, expect, vi } from "../bun-test";
import { placedIds, type CondensedLayout } from "@/components/dialogs/condensed/CondensedConfig";
import {
  APP_ONLY_HEAD,
  APP_ONLY_INFERENCE,
  APP_ONLY_PIPELINE,
  INFERENCE_LAYOUT,
  TRAINING_HEAD_LAYOUT,
  TRAINING_PIPELINE_LAYOUT,
} from "@/components/dialogs/condensed/layouts";

vi.mock("@/components/dialogs/ModelStatsPreview", () => ({ ModelStatsPreview: () => null }));
const training = await import("@/components/dialogs/TrainingConfigDialog");
const inference = await import("@/components/dialogs/InferenceConfigDialog");

const titles = (l: CondensedLayout) => l.columns.flat().map((g) => g.title);

describe("Condensed layouts follow PyQt", () => {
  it("Training Pipeline tab: PyQt main_tab.py's boxes, in order", () => {
    expect(titles(TRAINING_PIPELINE_LAYOUT)).toEqual([
      "Pipeline Type",
      "Inference Target",
      "Preprocessing / Postprocessing",
      "Performance",
      "WandB",
      "Evaluation",
      "Output",
      "Remote Training",
    ]);
  });

  it("model tabs: receptive field | Data, Augmentation, Optimization | Model", () => {
    expect(TRAINING_HEAD_LAYOUT.columns.map((c) => c.map((g) => g.title))).toEqual([
      ["Receptive Field"],
      ["Data", "Augmentation", "Optimization"],
      ["Model", "Heads"],
    ]);
  });

  it("Inference: Preprocessing / Postprocessing, Tracker, Performance, then Remote Inference", () => {
    expect(titles(INFERENCE_LAYOUT)).toEqual(["Preprocessing / Postprocessing", "Tracker", "Performance", "Remote Inference"]);
  });

  it("orders fields as PyQt does", () => {
    const data = TRAINING_HEAD_LAYOUT.columns[1][0].items;
    expect(data.map((i) => (typeof i === "string" ? i : i.id))).toEqual([
      "field-validationfraction",
      "field-overfitmode",
      "field-randomseed",
      "field-inputscaling",
      "field-cropsize",
      "field-usenegativeframes",
      "field-negativelossweight",
      // App-only, after PyQt's fields: a box detector's data settings.
      "head-detector-data",
    ]);
    const optimization = TRAINING_HEAD_LAYOUT.columns[1][2].items;
    expect(optimization.slice(0, 3)).toEqual(["field-batchsize", "field-maxepochs", "field-learningrate"]);
  });
});

describe("boxes asked for in the hand test", () => {
  it("Remote Training is a box of its own, not part of Other", () => {
    const remote = TRAINING_PIPELINE_LAYOUT.columns.flat().find((g) => g.title === "Remote Training");
    expect(remote?.items).toEqual([{ id: "pipeline-remote", wide: true }]);
    expect(APP_ONLY_PIPELINE as readonly string[]).not.toContain("pipeline-remote");
  });

  it("a model tab's Other sits under the Model column", () => {
    const col = TRAINING_HEAD_LAYOUT.otherColumn!;
    expect(TRAINING_HEAD_LAYOUT.columns[col]!.map((g) => g.title)).toEqual(["Model", "Heads"]);
  });
});

describe("every setting is accounted for", () => {
  const sections = new Set(["pipeline-type", "pipeline-inference", "pipeline-preprocessing", "pipeline-performance",
    "pipeline-wandb", "pipeline-evaluation", "pipeline-output", "pipeline-remote",
    "head-data", "head-augmentation", "head-optimization", "head-model"]);

  it("Training Pipeline tab", () => {
    const placed = new Set(placedIds(TRAINING_PIPELINE_LAYOUT));
    const appOnly = new Set<string>(APP_ONLY_PIPELINE);
    for (const f of training.SEARCHABLE_FIELDS.filter((x) => x.tab === "pipeline" && !sections.has(x.id))) {
      expect([f.id, placed.has(f.id) || appOnly.has(f.id)]).toEqual([f.id, true]);
    }
    for (const id of appOnly) expect(placed.has(id)).toBe(false);
  });

  it("model tabs", () => {
    const placed = new Set(placedIds(TRAINING_HEAD_LAYOUT));
    const appOnly = new Set<string>(APP_ONLY_HEAD);
    for (const f of training.SEARCHABLE_FIELDS.filter((x) => x.tab === "head" && !sections.has(x.id))) {
      expect([f.id, placed.has(f.id) || appOnly.has(f.id)]).toEqual([f.id, true]);
    }
    for (const id of appOnly) expect(placed.has(id)).toBe(false);
  });

  it("Inference", () => {
    const placed = new Set(placedIds(INFERENCE_LAYOUT));
    const appOnly = new Set<string>(APP_ONLY_INFERENCE);
    for (const f of inference.SEARCHABLE_FIELDS) {
      expect([f.fieldId, placed.has(f.fieldId) || appOnly.has(f.fieldId)]).toEqual([f.fieldId, true]);
    }
    for (const id of appOnly) expect(placed.has(id)).toBe(false);
  });
});
