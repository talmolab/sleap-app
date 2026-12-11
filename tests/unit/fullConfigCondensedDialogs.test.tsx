/**
 * The Full / Condensed switch in the Full Configuration windows (Training,
 * Inference, and Preferences' inference defaults editor): Condensed shows
 * every field the Full view shows, in PyQt's boxes, edits the same values,
 * switching never changes a value, and the choice is remembered.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { defaultHyperparams, getConfigSlots, type ConfigFile, type ModelType } from "@/stores/trainingStore";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));
vi.mock("@/components/dialogs/ModelStatsPreview", () => ({ ModelStatsPreview: () => <div>preview</div> }));

let TrainingConfigDialog: typeof import("@/components/dialogs/TrainingConfigDialog").TrainingConfigDialog;
let InferenceConfigDialog: typeof import("@/components/dialogs/InferenceConfigDialog").InferenceConfigDialog;
let DefaultsEditors: typeof import("@/components/preferences/DefaultsEditors").DefaultsEditors;
let fullConfigurationValues: typeof import("@/components/preferences/DefaultsEditors").fullConfigurationValues;
let SAVED_INFERENCE_DEFAULTS: typeof import("@/lib/inferenceSettings").SAVED_INFERENCE_DEFAULTS;
let useAppStore: typeof import("@/stores/appStore").useAppStore;
let PERSISTED_KEYS: typeof import("@/stores/appStore").PERSISTED_KEYS;
let useDefaultsEditorStore: typeof import("@/stores/defaultsEditorStore").useDefaultsEditorStore;

beforeAll(async () => {
  ({ TrainingConfigDialog } = await import("@/components/dialogs/TrainingConfigDialog"));
  ({ InferenceConfigDialog } = await import("@/components/dialogs/InferenceConfigDialog"));
  ({ DefaultsEditors, fullConfigurationValues } = await import("@/components/preferences/DefaultsEditors"));
  ({ SAVED_INFERENCE_DEFAULTS } = await import("@/lib/inferenceSettings"));
  ({ useAppStore, PERSISTED_KEYS } = await import("@/stores/appStore"));
  ({ useDefaultsEditorStore } = await import("@/stores/defaultsEditorStore"));
});

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
});

afterEach(() => cleanup());

function noop() {}

function makeConfigs(modelType: ModelType): ConfigFile[] {
  return getConfigSlots(modelType).map((slot) => ({
    filename: `${slot}.yaml`,
    content: "",
    modelType: slot,
    slot,
    hyperparams: { ...defaultHyperparams },
    originalHyperparams: { ...defaultHyperparams },
    hasTrainedModel: false,
    checkpointPath: null,
  }));
}

function renderTraining(modelType: ModelType, onUpdateSlot: (slot: string, u: object) => void = noop) {
  return render(
    <TrainingConfigDialog
      open
      onClose={noop}
      modelType={modelType}
      configs={makeConfigs(modelType)}
      onUpdateSlot={onUpdateSlot}
      inferenceTarget="suggestions"
      onInferenceTargetChange={noop}
      remoteEnabled={false}
      onRemoteEnabledChange={noop}
      skeletonNodes={["head", "thorax", "abdomen"]}
      sampleCount={20}
      onSampleCountChange={noop}
      skipUserLabeled={false}
      onSkipUserLabeledChange={noop}
      existingPredictions="replace"
      onExistingPredictionsChange={noop}
      autoOpenWandb={false}
      onAutoOpenWandbChange={noop}
      exportFormat="none"
      onExportFormatChange={noop}
      useExportedForInference={false}
      onUseExportedForInferenceChange={noop}
    />,
  );
}

/** Radix Tabs switch on pointer/mouse down, not click, in happy-dom. */
function switchToTab(index: number) {
  const tab = screen.getAllByRole("tab")[index];
  fireEvent.pointerDown(tab, { button: 0 });
  fireEvent.mouseDown(tab, { button: 0 });
}

/** Ids of the visible search-indexed fields (not section headings), outside the hidden Full layout. */
function visibleFieldIds(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[id^='field-']"))
    .filter((el) => !el.closest("[data-condensed-source]"))
    .map((el) => el.id)
    .sort();
}

/** Controls left in the hidden Full layout: there should be none. */
function controlsLeftBehind(): Element[] {
  return Array.from(
    document.querySelectorAll(
      "[data-condensed-source] input, [data-condensed-source] button, [data-condensed-source] select, [data-condensed-source] [role=combobox]",
    ),
  );
}

const groups = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-condensed-group]")).map((g) => g.dataset.condensedGroup);

const setView = (v: "full" | "condensed") => act(() => useAppStore.getState().set("fullConfigView", v));

describe("Training Full Configuration, Condensed", () => {
  const types: ModelType[] = ["single_animal", "top_down", "bottom_up", "top_down_id", "bottom_up_id", "bbox", "top_down_bbox"];

  for (const modelType of types) {
    it(`${modelType}: every field of every tab shows, none left behind`, () => {
      const tabs = getConfigSlots(modelType).length + 1;
      for (let t = 0; t < tabs; t++) {
        setView("full");
        renderTraining(modelType);
        switchToTab(t);
        const full = visibleFieldIds();
        cleanup();
        setView("condensed");
        renderTraining(modelType);
        switchToTab(t);
        expect(visibleFieldIds()).toEqual(full);
        expect(controlsLeftBehind()).toEqual([]);
        cleanup();
      }
    });
  }

  it("shows PyQt's boxes, then Other", () => {
    setView("condensed");
    renderTraining("top_down");
    expect(groups()).toEqual([
      "Pipeline Type",
      "Inference Target",
      "Preprocessing / Postprocessing",
      "Performance",
      "WandB",
      "Evaluation",
      "Output",
      "Remote Training",
      "Other",
    ]);
    // Remote Training's box carries its one title (no repeated heading inside).
    const remote = document.querySelector('[data-condensed-group="Remote Training"]')!;
    expect(remote.querySelectorAll("h3")).toHaveLength(0);
    switchToTab(1);
    expect(groups()).toEqual(["Receptive Field", "Data", "Augmentation", "Optimization", "Model", "Heads", "Other"]);
    // App-only settings land in Other.
    const other = document.querySelector('[data-condensed-group="Other"]')!;
    expect(other.querySelector("#field-optimizer")).not.toBeNull();
    expect(other.querySelector("#field-flip")).not.toBeNull();
    // ...under the Model column, not in a row below all the columns.
    expect(other.closest("[data-condensed-column]")?.querySelector('[data-condensed-group="Model"]')).not.toBeNull();
  });

  it("edits the same values in Condensed", () => {
    const onUpdateSlot = vi.fn((_slot: string, _u: object) => {});
    setView("condensed");
    renderTraining("single_animal", (slot, u) => onUpdateSlot(slot as never, u as never));
    switchToTab(1);
    const input = document.querySelector<HTMLInputElement>("#field-maxepochs input")!;
    expect(input.value).toBe(String(defaultHyperparams.maxEpochs));
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.blur(input);
    expect(onUpdateSlot).toHaveBeenCalledWith("config", { maxEpochs: 7 });
  });

  it("hides the Full view's jump list in Condensed", () => {
    renderTraining("bottom_up");
    expect(screen.getByRole("button", { name: "Performance" })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("config-view-condensed"));
    expect(screen.queryByRole("button", { name: "Performance" })).toBeNull();
  });
});

describe("Inference Full Configuration, Condensed", () => {
  const values = () => ({ ...fullConfigurationValues(SAVED_INFERENCE_DEFAULTS), trackerMethod: "kalman" as const });

  function renderInference(
    onUpdate = vi.fn((_u: object) => {}),
    tracking = true,
    extra: { remoteEnabled?: boolean; onRemoteEnabledChange?: (v: boolean) => void } = {},
  ) {
    render(
      <InferenceConfigDialog
        open
        onClose={noop}
        values={values()}
        onUpdate={(u) => onUpdate(u as never)}
        pipeline="bottom-up"
        tracking={tracking}
        onTrackingChange={noop}
        skeletonNodes={["head", "tail"]}
        onResetDefaults={noop}
        {...extra}
      />,
    );
    return onUpdate;
  }

  /** Visible elements whose own text is exactly `text`. */
  const exactly = (text: string) =>
    Array.from(document.querySelectorAll<HTMLElement>("h3, legend")).filter(
      (el) => el.textContent?.trim() === text && !el.closest("[hidden]"),
    );

  it("has a Remote Inference section on desktop, as Training has Remote Training", () => {
    setView("full");
    renderInference(vi.fn((_u: object) => {}), true, { remoteEnabled: false, onRemoteEnabledChange: noop });
    expect(exactly("Remote Inference")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Remote Inference" })).toBeTruthy(); // jump list
    cleanup();
    setView("condensed");
    renderInference(vi.fn((_u: object) => {}), true, { remoteEnabled: false, onRemoteEnabledChange: noop });
    expect(groups()).toEqual(["Preprocessing / Postprocessing", "Tracker", "Performance", "Remote Inference", "Other"]);
    // One title: the box's, not the Full view's heading again inside it.
    expect(exactly("Remote Inference")).toHaveLength(1);
    expect(document.querySelector('[data-condensed-group="Remote Inference"]')!.textContent).toContain("Backend");
  });

  it("has no Remote Inference section without a backend to pick (Preferences, web)", () => {
    setView("full");
    renderInference();
    expect(exactly("Remote Inference")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Remote Inference" })).toBeNull();
  });

  it("switching views changes no value, and is remembered", () => {
    const onUpdate = renderInference();
    const full = visibleFieldIds();
    const peak = () => document.querySelector<HTMLInputElement>("#field-peakthreshold input")!.value;
    const before = peak();
    fireEvent.click(screen.getByTestId("config-view-condensed"));
    expect(useAppStore.getState().fullConfigView).toBe("condensed");
    expect(PERSISTED_KEYS).toContain("fullConfigView");
    expect(peak()).toBe(before);
    // Condensed shows every field, the tracking "Advanced" fold included.
    expect(visibleFieldIds()).toEqual(expect.arrayContaining(full));
    expect(document.querySelector("#field-robust")).not.toBeNull();
    expect(controlsLeftBehind()).toEqual([]);
    fireEvent.click(screen.getByTestId("config-view-full"));
    expect(peak()).toBe(before);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("groups as PyQt does, and edits the same values", () => {
    setView("condensed");
    const onUpdate = renderInference();
    expect(groups()).toEqual(["Preprocessing / Postprocessing", "Tracker", "Performance", "Other"]);
    const tracker = document.querySelector('[data-condensed-group="Tracker"]')!;
    expect(tracker.querySelector("#field-maxtracks")).not.toBeNull();
    const other = document.querySelector('[data-condensed-group="Other"]')!;
    expect(other.querySelector("#field-kftrackfeatures")).not.toBeNull();
    const input = document.querySelector<HTMLInputElement>("#field-peakthreshold input")!;
    fireEvent.change(input, { target: { value: "0.4" } });
    fireEvent.blur(input);
    expect(onUpdate).toHaveBeenCalledWith({ peakThreshold: 0.4 });
  });

  it("shows the tracking-off note in the Tracker box", () => {
    setView("condensed");
    renderInference(vi.fn((_u: object) => {}), false);
    const tracker = document.querySelector('[data-condensed-group="Tracker"]')!;
    expect(tracker.textContent).toContain("Tracking is disabled");
  });
});

describe("Preferences inference defaults editor", () => {
  it("has the Full / Condensed switch", () => {
    act(() => useDefaultsEditorStore.getState().openEditor("inference"));
    render(<DefaultsEditors />);
    fireEvent.click(screen.getByTestId("config-view-condensed"));
    expect(groups()).toContain("Tracker");
    act(() => useDefaultsEditorStore.getState().close());
  });
});
