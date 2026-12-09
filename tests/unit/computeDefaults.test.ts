/**
 * Preferences ▸ Compute (lib/computeDefaults.ts, lib/settings/pages/compute.ts):
 * the defaults new runs start from, their sanitizing, the rows that edit
 * them, new training configs starting from them, and the Label QC defaults
 * used by projects with no Detector Settings of their own.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import {
  DEFAULT_TRAINING_DEFAULTS,
  initialRemoteEnabled,
  sanitizeModelExportDefaults,
  sanitizeRunJobsOn,
  sanitizeTrainingDefaults,
  startingExportFormat,
  startingPostTrainingExport,
  withTrainingDefaults,
} from "@/lib/computeDefaults";
import { defaultHyperparams, useTrainingStore } from "@/stores/trainingStore";
import { useAppStore, PREFERENCES_STORAGE_KEY } from "@/stores/appStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { getSetting, isModified, settingsForPage } from "@/lib/settings/registry";
import { resetInferenceDefaults } from "@/lib/settings/pages/compute";
import { resolveSavedInferenceSettings } from "@/lib/inferenceSettings";
import { useSkeletonInferenceSettingsStore } from "@/stores/inferenceStore";
import { qcDefaultSettings, useQcStore } from "@/stores/qcStore";
import {
  DEFAULT_QC_SETTINGS,
  hasQcSettings,
  loadQcSettings,
  MAX_QC_SETTINGS_PROJECTS,
  saveQcSettings,
  type QcSettings,
} from "@/lib/analyze/qc/settings";

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ history: [], toast: null, flash: null, saveError: null, pendingRestart: [] });
  useSkeletonInferenceSettingsStore.setState({ bySkeleton: {} });
});

describe("defaults", () => {
  it("match the training store's own defaults", () => {
    for (const [k, v] of Object.entries(DEFAULT_TRAINING_DEFAULTS)) {
      expect({ k, v } as { k: string; v: unknown }).toEqual({ k, v: defaultHyperparams[k as keyof typeof defaultHyperparams] });
    }
  });

  it("fall back to their defaults when stored values are malformed", () => {
    expect(sanitizeRunJobsOn("worker")).toBe("worker");
    expect(sanitizeRunJobsOn("cloud")).toBe("local");
    expect(
      sanitizeTrainingDefaults({
        accelerator: "tpu",
        numDevices: 0,
        deviceIndices: [1, 1, "x"],
        dataloaderWorkers: 3,
        dataPipeline: "disk",
        wandbEntity: "  lab ",
      }),
    ).toEqual({ ...DEFAULT_TRAINING_DEFAULTS, dataloaderWorkers: 3, dataPipeline: "disk", wandbEntity: "lab" });
    expect(sanitizeTrainingDefaults({ numDevices: 2, deviceIndices: [2, 0, 2] })).toMatchObject({
      numDevices: 2,
      deviceIndices: [2, 0],
    });
    expect(sanitizeModelExportDefaults({ format: "both", precision: "int8", afterTraining: "onnx" })).toEqual({
      format: "both",
      precision: "fp16",
      afterTraining: "onnx",
    });
  });

  it("start the panels on this computer unless a worker was used and is preferred", () => {
    expect(initialRemoteEnabled(false, "local", null)).toBe(true); // the web app only runs on workers
    expect(initialRemoteEnabled(true, "local", "w1")).toBe(false);
    expect(initialRemoteEnabled(true, "worker", "w1")).toBe(true);
    expect(initialRemoteEnabled(true, "worker", null)).toBe(false);
  });

  it("start Export Model on ONNX without an NVIDIA GPU", () => {
    const d = { format: "tensorrt", precision: "fp32", afterTraining: "none" } as const;
    expect(startingExportFormat(d, "cuda")).toBe("tensorrt");
    expect(startingExportFormat(d, "mps")).toBe("onnx");
  });
});

describe("new training configs", () => {
  const yamlText = (wandb: string) => `
model_config:
  head_configs:
    centroid:
      sigma: 1.5
trainer_config:
  trainer_accelerator: mps
  trainer_devices: 4
  use_wandb: true
${wandb}`;

  it("take this computer's machine settings, never the file's", () => {
    useAppStore.getState().set("trainingDefaults", {
      ...DEFAULT_TRAINING_DEFAULTS,
      accelerator: "cuda",
      numDevices: 2,
      deviceIndices: [1, 3],
      trainerStrategy: "ddp",
      dataloaderWorkers: 8,
      dataPipeline: "disk",
    });
    const hp = useTrainingStore.getState().parseYamlConfig(yamlText(""), "c.yaml", "centroid")!.hyperparams;
    expect(hp).toMatchObject({
      accelerator: "cuda",
      numDevices: 2,
      deviceIndices: [1, 3],
      trainerStrategy: "ddp",
      dataloaderWorkers: 8,
      dataPipeline: "disk",
    });
  });

  it("fill in the W&B entity and project only where the config names none", () => {
    useAppStore.getState().set("trainingDefaults", { ...DEFAULT_TRAINING_DEFAULTS, wandbEntity: "lab", wandbProject: "poses" });
    const parse = (w: string) => useTrainingStore.getState().parseYamlConfig(yamlText(w), "c.yaml", "centroid")!.hyperparams;
    expect(parse("")).toMatchObject({ wandbEntity: "lab", wandbProject: "poses" });
    expect(parse("  wandb:\n    entity: theirs\n")).toMatchObject({ wandbEntity: "theirs", wandbProject: "poses" });
  });

  it("never carry an API key over from the defaults", () => {
    const hp = withTrainingDefaults({ ...defaultHyperparams }, { ...DEFAULT_TRAINING_DEFAULTS, wandbEntity: "lab" });
    expect(hp.wandbApiKey).toBe("");
  });
});

describe("Compute rows", () => {
  it("are on the Compute page and start at their defaults", () => {
    const rows = settingsForPage("compute");
    expect(rows.map((r) => r.id)).toContain("compute.runJobsOn");
    for (const r of rows) expect({ id: r.id, modified: isModified(r) }).toEqual({ id: r.id, modified: false });
  });

  it("write the run, training and export defaults, and save them", async () => {
    const st = usePreferencesStore.getState();
    expect(await st.applySetting("compute.runJobsOn", "worker")).toBeNull();
    expect(await st.applySetting("compute.trainNumDevices", "2")).toBeNull();
    expect(await st.applySetting("compute.trainGpuIndices", "0, 2")).toBeNull();
    expect(await st.applySetting("compute.wandbEntity", "lab")).toBeNull();
    expect(await st.applySetting("compute.exportPrecision", "fp32")).toBeNull();
    const s = useAppStore.getState();
    expect(s.runJobsOn).toBe("worker");
    expect(s.trainingDefaults).toMatchObject({ numDevices: 2, deviceIndices: [0, 2], wandbEntity: "lab" });
    expect(s.modelExportDefaults.precision).toBe("fp32");
    const saved = JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY) as string).state;
    expect(saved.trainingDefaults.deviceIndices).toEqual([0, 2]);
    expect(usePreferencesStore.getState().saveError).toBeNull();
  });

  it("refuse malformed GPU indices", async () => {
    const err = await usePreferencesStore.getState().applySetting("compute.trainGpuIndices", "gpu1");
    expect(err).toMatch(/commas/);
    expect(useAppStore.getState().trainingDefaults.deviceIndices).toBeNull();
  });

  it("edit the saved Inference panel settings, keeping the rest", async () => {
    useAppStore.getState().set("inferenceSettings", { peakThreshold: 0.4, device: "cpu" });
    await usePreferencesStore.getState().applySetting("compute.inferenceDevice", "mps");
    await usePreferencesStore.getState().applySetting("compute.inferenceBatchSize", 16);
    expect(useAppStore.getState().inferenceSettings).toMatchObject({ peakThreshold: 0.4, device: "mps", batchSize: 16 });
    expect(getSetting("compute.inferenceDevice")!.get!()).toBe("mps");
  });

  it("open the inference and Label QC defaults editors", async () => {
    const { useDefaultsEditorStore } = await import("@/stores/defaultsEditorStore");
    const action = (id: string) => getSetting(id)!.control as { kind: "action"; run: () => void };
    action("compute.inferenceDefaults").run();
    expect(useDefaultsEditorStore.getState().open).toBe("inference");
    action("labeling.qcDefaults").run();
    expect(useDefaultsEditorStore.getState().open).toBe("qc");
    useDefaultsEditorStore.getState().close();
  });

  it("give the inference defaults editor only Full Configuration's settings", async () => {
    const { fullConfigurationValues } = await import("@/components/preferences/DefaultsEditors");
    const values = fullConfigurationValues(resolveSavedInferenceSettings({ peakThreshold: 0.3, device: "cpu" }));
    expect(values.peakThreshold).toBe(0.3);
    expect("device" in values).toBe(false);
    expect("target" in values).toBe(false);
  });

  it("reset every inference setting, the per-skeleton ones too", () => {
    useAppStore.getState().set("inferenceSettings", { peakThreshold: 0.4 });
    useSkeletonInferenceSettingsStore.getState().update("animal|a,b", { peakThreshold: 0.6 });
    resetInferenceDefaults();
    expect(resolveSavedInferenceSettings(useAppStore.getState().inferenceSettings).peakThreshold).toBe(0.2);
    expect(useSkeletonInferenceSettingsStore.getState().bySkeleton).toEqual({});
  });
});

describe("Export after training", () => {
  it("starts on TensorRT only with an NVIDIA GPU", () => {
    const trt = { format: "onnx", precision: "fp16", afterTraining: "tensorrt" } as const;
    expect(startingPostTrainingExport(trt, "cuda")).toBe("tensorrt");
    // Apple silicon, no GPU, or not checked yet.
    for (const gpu of ["mps", "cpu", null]) expect(startingPostTrainingExport(trt, gpu)).toBe("onnx");
    expect(startingPostTrainingExport({ ...trt, afterTraining: "none" }, "cpu")).toBe("none");
  });
});

describe("Label QC defaults for new projects", () => {
  const mine: QcSettings = {
    ...DEFAULT_QC_SETTINGS,
    enabled: { ...DEFAULT_QC_SETTINGS.enabled, gmm: false },
    duplicateIou: 0.7,
  };

  it("are used by a project with no settings of its own", () => {
    expect(loadQcSettings("p1", mine)).toEqual(mine);
    saveQcSettings("p2", { ...mine, duplicateIou: 0.3 });
    expect(loadQcSettings("p2", mine).duplicateIou).toBe(0.3);
  });

  it("keep a project's own choice even when it matches the defaults", () => {
    // gmm back on in this project = the built-in settings, but not the user's defaults.
    saveQcSettings("p3", DEFAULT_QC_SETTINGS);
    expect(loadQcSettings("p3", mine).enabled.gmm).toBe(true);
    // Equal to the user's defaults at the time: they may change, the project doesn't.
    saveQcSettings("p4", mine);
    expect(loadQcSettings("p4", DEFAULT_QC_SETTINGS)).toEqual(mine);
  });

  it("leave existing projects as they were when changed", async () => {
    const qc = useQcStore.getState();
    const setDefaults = (v: QcSettings | null) => useAppStore.getState().set("qcDefaultSettings", v);
    const reopened = async (path: string) => {
      await qc.loadDismissed(path);
      return useQcStore.getState().settings;
    };
    // Settings changed and put back to the defaults, or restored to them.
    await qc.loadDismissed("/projects/changed.slp");
    qc.setSettings({ duplicateIou: 0.3 });
    qc.setSettings({ duplicateIou: DEFAULT_QC_SETTINGS.duplicateIou });
    await qc.loadDismissed("/projects/restored.slp");
    qc.setSettings({ duplicateIou: 0.3 });
    qc.resetSettings();
    // Label QC only run, with the defaults.
    await qc.loadDismissed("/projects/run.slp");
    await qc.run({ labeledFrames: [], videos: [], skeletons: [], tracks: [] } as never);
    // Open, untouched, when the defaults change.
    const labels = { labeledFrames: [], videos: [], skeletons: [], tracks: [] } as never;
    useAppStore.setState({ labels, projectPath: "/projects/open.slp" });
    expect(useQcStore.getState().dismissedProject).toBe("/projects/open.slp");
    setDefaults(mine);

    for (const name of ["changed", "restored", "run", "open"]) {
      expect(await reopened(`/projects/${name}.slp`)).toEqual(DEFAULT_QC_SETTINGS);
    }
    // One that never had any gets the new ones.
    expect(await reopened("/projects/new.slp")).toEqual(mine);
  });

  it("stay with the projects used last, not only those changed last", async () => {
    const qc = useQcStore.getState();
    // The oldest entry, then as many others as fit.
    saveQcSettings("/projects/used.slp", { ...DEFAULT_QC_SETTINGS, duplicateIou: 0.3 });
    for (let i = 1; i < MAX_QC_SETTINGS_PROJECTS; i++) saveQcSettings(`/projects/${i}.slp`, DEFAULT_QC_SETTINGS);
    await qc.loadDismissed("/projects/used.slp");
    await qc.run({ labeledFrames: [], videos: [], skeletons: [], tracks: [] } as never);
    saveQcSettings("/projects/one-more.slp", DEFAULT_QC_SETTINGS);
    expect(loadQcSettings("/projects/used.slp").duplicateIou).toBe(0.3);
    expect(hasQcSettings("/projects/1.slp")).toBe(false);
  });

  it("are what every never-saved project starts from", async () => {
    const qc = useQcStore.getState();
    await qc.loadDismissed("__unsaved__");
    qc.setSettings({ duplicateIou: 0.2 });
    await qc.loadDismissed("/projects/other.slp");
    await qc.loadDismissed("__unsaved__");
    expect(useQcStore.getState().settings).toEqual(DEFAULT_QC_SETTINGS);
  });

  it("apply when a project without settings opens, and to Restore defaults", async () => {
    useAppStore.getState().set("qcDefaultSettings", mine);
    expect(qcDefaultSettings()).toEqual(mine);
    await useQcStore.getState().loadDismissed("/projects/new.slp");
    expect(useQcStore.getState().settings).toEqual(mine);
    useQcStore.getState().setSettings({ duplicateIou: 0.2 });
    useQcStore.getState().resetSettings();
    expect(useQcStore.getState().settings).toEqual(mine);
  });

  it("are the built-in settings until set", () => {
    expect(qcDefaultSettings()).toEqual(DEFAULT_QC_SETTINGS);
  });

  it("have a row on the Labeling page", () => {
    expect(getSetting("labeling.qcDefaults")?.control.kind).toBe("action");
  });
});
