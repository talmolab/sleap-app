/**
 * A re-ID embedding model predicts no poses, so post-training inference is
 * always skipped for it. The Training panel's dropdown was locked, but the
 * Training Configuration dialog's Pipeline tab still offered every target,
 * and picking one there turned inference on for the run.
 */

import { describe, it, expect, beforeAll, afterEach } from "../bun-test";
import { render, cleanup } from "@testing-library/react";
import { defaultHyperparams, getConfigSlots, type ConfigFile, type ModelType } from "@/stores/trainingStore";
import { useAppStore } from "@/stores/appStore";
import { effectivePostTrainingTarget } from "@/lib/postTrainingTarget";

import { vi } from "../bun-test";
vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/components/dialogs/ModelStatsPreview", () => ({ ModelStatsPreview: () => null }));

type DialogModule = typeof import("@/components/dialogs/TrainingConfigDialog");
let mod: DialogModule;
async function load(): Promise<DialogModule> {
  mod ??= await import("@/components/dialogs/TrainingConfigDialog");
  return mod;
}

function makeConfigs(modelType: ModelType, cropSize: number | null): ConfigFile[] {
  return getConfigSlots(modelType).map((slot) => ({
    filename: `${slot}.yaml`,
    content: "",
    modelType: slot,
    slot,
    hyperparams: { ...defaultHyperparams, cropSize },
    originalHyperparams: { ...defaultHyperparams, cropSize },
    hasTrainedModel: false,
    checkpointPath: null,
  }));
}

function noop() {}

function renderDialog(modelType: ModelType) {
  const { TrainingConfigDialog } = mod;
  return render(
    <TrainingConfigDialog
      open
      onClose={noop}
      modelType={modelType}
      configs={makeConfigs(modelType, null)}
      onUpdateSlot={noop}
      inferenceTarget="nothing"
      onInferenceTargetChange={noop}
      remoteEnabled={false}
      onRemoteEnabledChange={noop}
      skeletonNodes={["head", "thorax", "abdomen"]}
      sampleCount={20}
      onSampleCountChange={noop}
      skipUserLabeled={false}
      onSkipUserLabeledChange={noop}
      existingPredictions="clear_all"
      onExistingPredictionsChange={noop}
      autoOpenWandb={false}
      onAutoOpenWandbChange={noop}
      exportFormat="none"
      onExportFormatChange={noop}
      useExportedForInference={false}
      onUseExportedForInferenceChange={noop}
    />
  );
}

beforeAll(async () => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
  const g = globalThis as unknown as { CSS?: { escape?: (s: string) => string } };
  if (typeof g.CSS === "undefined") g.CSS = { escape: (s) => s };
  else if (!g.CSS.escape) g.CSS.escape = (s) => s;
  await load();
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ labels: null });
});

function targetSelect(): HTMLElement {
  const field = document.getElementById("field-inferencetarget")!;
  expect(field).toBeTruthy();
  return field.querySelector("[role='combobox']") as HTMLElement;
}

describe("effectivePostTrainingTarget", () => {
  it("is always Nothing for a re-ID model, whatever was chosen", () => {
    expect(effectivePostTrainingTarget("embedding", "suggestions")).toBe("nothing");
    expect(effectivePostTrainingTarget("embedding", "all_videos")).toBe("nothing");
  });

  it("keeps the chosen target for pose models", () => {
    expect(effectivePostTrainingTarget("top_down", "suggestions")).toBe("suggestions");
    expect(effectivePostTrainingTarget("single_instance", "nothing")).toBe("nothing");
  });
});

describe("TrainingConfigDialog post-training inference target", () => {
  it("is disabled, with a note, for a re-ID model", () => {
    renderDialog("embedding");
    expect(targetSelect().hasAttribute("disabled")).toBe(true);
    expect(document.querySelector("[data-testid='embedding-inference-note']")).toBeTruthy();
  });

  it("stays selectable, without the note, for a pose model", () => {
    renderDialog("top_down");
    expect(targetSelect().hasAttribute("disabled")).toBe(false);
    expect(document.querySelector("[data-testid='embedding-inference-note']")).toBeNull();
  });
});
