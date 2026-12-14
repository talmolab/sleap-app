import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import {
  comparePep440Versions,
  isSleapNnBelowPredictOptionsV3,
  MIN_SLEAP_NN_PREDICT_OPTIONS_V3_VERSION,
} from "@/lib/sleapNnVersion";
import {
  localPredictOptionsV3Problem,
  remoteInferenceVersionWarning,
  remotePredictOptionsV3Problem,
} from "@/lib/remoteVersionGuard";
import { WORKER_PREDICT_OPTIONS_V3_FEATURE } from "@/lib/remoteInferenceSupport";
import { INFERENCE_DEFAULTS } from "@/lib/inferenceDefaults";
import { TRACKER_OPTION_DEFAULTS } from "@/lib/trackerOptions";
import { DEFAULT_POSE_NMS_BOX_IOU } from "@/platform/inferenceArgs";
import type { WorkerInfo } from "@/lib/protocolV1/client";
import type { InferenceConfig } from "@/stores/inferenceStore";
import type { InferenceConfigValues } from "@/components/dialogs/InferenceConfigDialog";

const realPlatform = await import("@/platform");
vi.mock("@/platform", () => ({ ...realPlatform, isTauri: true }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async () => "cpu",
  Channel: class {},
  convertFileSrc: (p: string) => p,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
const pickQueue: string[] = [];
vi.mock("@/components/dialogs/RemoteFileBrowser", () => ({
  RemoteFileBrowser: ({ open, onSelect }: { open: boolean; onSelect: (p: string) => void }) =>
    open ? (
      <button data-testid="mock-remote-pick" onClick={() => onSelect(pickQueue.shift()!)}>
        pick
      </button>
    ) : null,
}));
vi.mock("@/components/common/BackendPicker", () => ({
  BackendPicker: ({
    remoteEnabled,
    onRemoteEnabledChange,
  }: {
    remoteEnabled: boolean;
    onRemoteEnabledChange: (enabled: boolean) => void;
  }) => (
    <button
      data-testid="mock-toggle-remote"
      onClick={() => onRemoteEnabledChange(!remoteEnabled)}
    >
      {remoteEnabled ? "Switch to Local" : "Switch to Remote"}
    </button>
  ),
}));

let InferencePanel: typeof import("@/components/panels/InferencePanel").InferencePanel;
let InferenceConfigDialog: typeof import("@/components/dialogs/InferenceConfigDialog").InferenceConfigDialog;
let useInferenceStore: typeof import("@/stores/inferenceStore").useInferenceStore;
let useEnvironmentStore: typeof import("@/stores/environmentStore").useEnvironmentStore;
let useConnectStore: typeof import("@/stores/connectStore").useConnectStore;
let useAppStore: typeof import("@/stores/appStore").useAppStore;
let useConfirmStore: typeof import("@/stores/confirmStore").useConfirmStore;

const startInferenceMock = vi.fn(async (_config: InferenceConfig) => {});

const BASE_WORKER: WorkerInfo = {
  gpuModel: "RTX 4090",
  gpuMemoryMb: 24576,
  gpuCount: 1,
  cudaVersion: "12.4",
  sleapNnVersion: "0.4.0a1",
  sleapIoVersion: "0.10.0a1",
  sleapNnExtras: { backbones: true, export: true, tensorrt: false },
  features: ["shared_folders", "track_options_v2"],
  busy: false,
};

function makeConfig(over: Partial<InferenceConfig> = {}): InferenceConfig {
  return {
    ...INFERENCE_DEFAULTS,
    modelPaths: ["/m/a"],
    videoIndex: 0,
    frameRange: "video",
    ...over,
  };
}

function expectPinnedConnectSpec(msg: string | null) {
  expect(msg).not.toBeNull();
  expect(msg).toContain("sleap-connect[nn]>=0.1.0a0");
  expect(msg).toContain("sleap-nn >= 0.4.0a2");
  // Never bare "sleap-connect[nn]" without the >=0.1.0a0 pin
  expect(msg!.replaceAll("sleap-connect[nn]>=0.1.0a0", "")).not.toContain("sleap-connect[nn]");
}

beforeAll(async () => {
  ({ InferencePanel } = await import("@/components/panels/InferencePanel"));
  ({ InferenceConfigDialog } = await import("@/components/dialogs/InferenceConfigDialog"));
  ({ useInferenceStore } = await import("@/stores/inferenceStore"));
  ({ useEnvironmentStore } = await import("@/stores/environmentStore"));
  ({ useConnectStore } = await import("@/stores/connectStore"));
  ({ useAppStore } = await import("@/stores/appStore"));
  ({ useConfirmStore } = await import("@/stores/confirmStore"));
});

beforeEach(() => {
  startInferenceMock.mockClear();
  pickQueue.length = 0;
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  useConnectStore.setState(useConnectStore.getInitialState());
  useInferenceStore.setState({
    ...useInferenceStore.getInitialState(),
    startInference: startInferenceMock,
  } as never);
  useEnvironmentStore.setState({
    ...useEnvironmentStore.getInitialState(),
    tools: [{ name: "sleap-nn", version: "0.4.0a2" }],
    detectionStatus: "done",
  } as never);
});

afterEach(() => {
  cleanup();
});

describe("PEP 440 ordering for predict_options_v3 floor (0.4.0a2)", () => {
  it("orders 0.4.0a1 < 0.4.0a2 <= 0.4.0a2 < 0.4.0", () => {
    expect(MIN_SLEAP_NN_PREDICT_OPTIONS_V3_VERSION).toBe("0.4.0a2");
    expect(comparePep440Versions("0.3.5", "0.4.0a2")).toBe(-1);
    expect(comparePep440Versions("0.4.0a0", "0.4.0a2")).toBe(-1);
    expect(comparePep440Versions("0.4.0a1", "0.4.0a2")).toBe(-1);
    expect(comparePep440Versions("0.4.0a2", "0.4.0a2")).toBe(0);
    expect(comparePep440Versions("0.4.0a3", "0.4.0a2")).toBe(1);
    expect(comparePep440Versions("0.4.0b0", "0.4.0a2")).toBe(1);
    expect(comparePep440Versions("0.4.0rc1", "0.4.0a2")).toBe(1);
    expect(comparePep440Versions("0.4.0", "0.4.0a2")).toBe(1);

    expect(isSleapNnBelowPredictOptionsV3("0.4.0a1")).toBe(true);
    expect(isSleapNnBelowPredictOptionsV3("0.4.0a2")).toBe(false);
    expect(isSleapNnBelowPredictOptionsV3("0.4.0")).toBe(false);
    expect(isSleapNnBelowPredictOptionsV3(null)).toBe(false);
    expect(isSleapNnBelowPredictOptionsV3("unknown")).toBe(false);
  });
});

describe("localPredictOptionsV3Problem", () => {
  it("allows sleap-nn 0.4.0a1 when all 5 options are unset or at defaults", () => {
    expect(localPredictOptionsV3Problem(makeConfig(), "0.4.0a1")).toBeNull();
    expect(
      localPredictOptionsV3Problem(
        makeConfig({
          bboxVisBeta: 0,
          probposeThreshold: 0,
          chiralityView: "auto",
          poseNmsOksThreshold: null,
          poseNmsBoxIou: DEFAULT_POSE_NMS_BOX_IOU,
        }),
        "0.4.0a1",
      ),
    ).toBeNull();
  });

  it("warns/gates on local sleap-nn 0.4.0a1 when any of the 5 options is non-default", () => {
    const cases: Partial<InferenceConfig>[] = [
      { bboxVisBeta: 0.5 },
      { probposeThreshold: 0.25 },
      { chiralityView: "positive" },
      { chiralityView: "negative" },
      { poseNmsOksThreshold: 0 },
      { poseNmsOksThreshold: 0.7 },
      { poseNmsBoxIou: 0.5 },
    ];
    for (const patch of cases) {
      const problem = localPredictOptionsV3Problem(makeConfig(patch), "0.4.0a1");
      expect(problem).not.toBeNull();
      expect(problem).toContain("sleap-nn >= 0.4.0a2");
      expect(problem).toContain("0.4.0a1");
    }
  });

  it("allows all 5 non-default options on local sleap-nn 0.4.0a2 and 0.4.0", () => {
    const nonDefault = makeConfig({
      bboxVisBeta: 0.5,
      probposeThreshold: 0.25,
      chiralityView: "positive",
      poseNmsOksThreshold: 0.7,
      poseNmsBoxIou: 0.5,
    });
    expect(localPredictOptionsV3Problem(nonDefault, "0.4.0a2")).toBeNull();
    expect(localPredictOptionsV3Problem(nonDefault, "0.4.0")).toBeNull();
    expect(localPredictOptionsV3Problem(nonDefault, null)).toBeNull();
  });
});

describe("remotePredictOptionsV3Problem and remoteInferenceVersionWarning", () => {
  const WORKER_A1_NO_V3: WorkerInfo = {
    ...BASE_WORKER,
    sleapNnVersion: "0.4.0a1",
    features: ["shared_folders", "track_options_v2"],
  };
  const WORKER_A1_WITH_V3: WorkerInfo = {
    ...BASE_WORKER,
    sleapNnVersion: "0.4.0a1",
    features: ["shared_folders", "track_options_v2", WORKER_PREDICT_OPTIONS_V3_FEATURE],
  };
  const WORKER_A2_NO_V3: WorkerInfo = {
    ...BASE_WORKER,
    sleapNnVersion: "0.4.0a2",
    features: ["shared_folders", "track_options_v2"],
  };
  const WORKER_A2_WITH_V3: WorkerInfo = {
    ...BASE_WORKER,
    sleapNnVersion: "0.4.0a2",
    features: ["shared_folders", "track_options_v2", WORKER_PREDICT_OPTIONS_V3_FEATURE],
  };

  it("allows remote 0.4.0a1 without predict_options_v3 when all 5 options are at defaults", () => {
    const defaults = makeConfig();
    expect(remotePredictOptionsV3Problem(defaults, WORKER_A1_NO_V3)).toBeNull();
    expect(remoteInferenceVersionWarning(defaults, WORKER_A1_NO_V3)).toBeNull();
  });

  it("gates/warns remote 0.4.0a1 WITH predict_options_v3 when any non-default option is set", () => {
    const cfg = makeConfig({ bboxVisBeta: 0.5 });
    const problem = remotePredictOptionsV3Problem(cfg, WORKER_A1_WITH_V3);
    expectPinnedConnectSpec(problem);
    expect(problem).toContain("0.4.0a1");
    expect(remoteInferenceVersionWarning(cfg, WORKER_A1_WITH_V3)).toBe(problem);
  });

  it("gates/warns remote 0.4.0a2 WITHOUT predict_options_v3 when any non-default option is set", () => {
    const cfg = makeConfig({ chiralityView: "negative" });
    const problem = remotePredictOptionsV3Problem(cfg, WORKER_A2_NO_V3);
    expectPinnedConnectSpec(problem);
    expect(problem).toContain(WORKER_PREDICT_OPTIONS_V3_FEATURE);
    expect(remoteInferenceVersionWarning(cfg, WORKER_A2_NO_V3)).toBe(problem);
  });

  it("gates/warns remote 0.4.0a1 WITHOUT predict_options_v3 when any non-default option is set", () => {
    const cfg = makeConfig({ poseNmsOksThreshold: 0.7, poseNmsBoxIou: 0.5 });
    const problem = remotePredictOptionsV3Problem(cfg, WORKER_A1_NO_V3);
    expectPinnedConnectSpec(problem);
    expect(problem).toContain("0.4.0a1");
    expect(problem).toContain(WORKER_PREDICT_OPTIONS_V3_FEATURE);
    expect(remoteInferenceVersionWarning(cfg, WORKER_A1_NO_V3)).toBe(problem);
  });

  it("allows remote 0.4.0a2 WITH predict_options_v3 when all 5 non-default options are set", () => {
    const cfg = makeConfig({
      bboxVisBeta: 0.5,
      probposeThreshold: 0.25,
      chiralityView: "positive",
      poseNmsOksThreshold: 0.7,
      poseNmsBoxIou: 0.5,
    });
    expect(remotePredictOptionsV3Problem(cfg, WORKER_A2_WITH_V3)).toBeNull();
    expect(remoteInferenceVersionWarning(cfg, WORKER_A2_WITH_V3)).toBeNull();
  });
});

describe("InferenceConfigDialog — predict_options_v3 controls", () => {
  const defaultValues = {
    peakThreshold: INFERENCE_DEFAULTS.peakThreshold,
    maxInstances: INFERENCE_DEFAULTS.maxInstances,
    integralRefinement: "auto" as const,
    integralPatchSize: INFERENCE_DEFAULTS.integralPatchSize,
    precision: "32" as const,
    uploadBatches: false,
    flipTest: false,
    rescore: false,
    bboxNmsIou: null,
    rescoreThreshold: null,
    inferMaxHeight: null,
    inferMaxWidth: null,
    trimInstances: true,
    bboxVisBeta: 0,
    probposeThreshold: 0,
    chiralityView: "auto" as const,
    poseNmsOksThreshold: null,
    poseNmsBoxIou: DEFAULT_POSE_NMS_BOX_IOU,
    slpVersion: "auto" as const,
    nPoints: INFERENCE_DEFAULTS.nPoints,
    maxEdgeLengthRatio: INFERENCE_DEFAULTS.maxEdgeLengthRatio,
    distPenaltyWeight: INFERENCE_DEFAULTS.distPenaltyWeight,
    minLineScores: INFERENCE_DEFAULTS.minLineScores,
    trackerMethod: INFERENCE_DEFAULTS.trackerMethod,
    similarityMethod: INFERENCE_DEFAULTS.similarityMethod,
    matchingMethod: INFERENCE_DEFAULTS.matchingMethod,
    trackingWindowSize: INFERENCE_DEFAULTS.trackingWindowSize,
    maxTracks: INFERENCE_DEFAULTS.maxTracks,
    connectSingleBreaks: INFERENCE_DEFAULTS.connectSingleBreaks,
    robust: INFERENCE_DEFAULTS.robust,
    minMatchPoints: INFERENCE_DEFAULTS.minMatchPoints,
    minNewTrackPoints: INFERENCE_DEFAULTS.minNewTrackPoints,
    scoringReduction: INFERENCE_DEFAULTS.scoringReduction,
    trackingTargetInstanceCount: INFERENCE_DEFAULTS.trackingTargetInstanceCount,
    trackingPreCullToTarget: INFERENCE_DEFAULTS.trackingPreCullToTarget,
    trackingPreCullIouThreshold: INFERENCE_DEFAULTS.trackingPreCullIouThreshold,
    trackingCleanInstanceCount: INFERENCE_DEFAULTS.trackingCleanInstanceCount,
    trackingCleanIouThreshold: INFERENCE_DEFAULTS.trackingCleanIouThreshold,
    flowImgScale: INFERENCE_DEFAULTS.flowImgScale,
    flowWindowSize: INFERENCE_DEFAULTS.flowWindowSize,
    flowMaxLevels: INFERENCE_DEFAULTS.flowMaxLevels,
    kfTrackFeatures: INFERENCE_DEFAULTS.kfTrackFeatures,
    kfInitFrameCount: INFERENCE_DEFAULTS.kfInitFrameCount,
    kfNodeIndices: INFERENCE_DEFAULTS.kfNodeIndices,
    kfResetGapSize: INFERENCE_DEFAULTS.kfResetGapSize,
    ensureChannels: INFERENCE_DEFAULTS.ensureChannels,
    filterOverlapping: INFERENCE_DEFAULTS.filterOverlapping,
    filterMethod: INFERENCE_DEFAULTS.filterMethod,
    filterThreshold: INFERENCE_DEFAULTS.filterThreshold,
    filterMinVisibleNodes: INFERENCE_DEFAULTS.filterMinVisibleNodes,
    filterMinVisibleNodeFraction: INFERENCE_DEFAULTS.filterMinVisibleNodeFraction,
    filterMinMeanNodeScore: INFERENCE_DEFAULTS.filterMinMeanNodeScore,
    filterMinInstanceScore: INFERENCE_DEFAULTS.filterMinInstanceScore,
    filterMinCentroidDistance: INFERENCE_DEFAULTS.filterMinCentroidDistance,
    ...TRACKER_OPTION_DEFAULTS,
  };

  it("renders all 5 controls, commits edits via onUpdate, and supports search", async () => {
    const updates: Partial<InferenceConfigValues>[] = [];
    render(
      <InferenceConfigDialog
        open={true}
        onClose={() => {}}
        values={defaultValues}
        onUpdate={(u) => updates.push(u)}
        pipeline="top-down-bbox"
        tracking={false}
        onTrackingChange={() => {}}
        skeletonNodes={["head", "tail"]}
      />,
    );

    const betaInput = await waitFor(() => {
      const el = document.querySelector<HTMLInputElement>("#field-bboxvisbeta input");
      if (!el) throw new Error("bboxVisBeta input not found");
      return el;
    });
    const probposeInput = document.querySelector<HTMLInputElement>("#field-probposethreshold input")!;
    const oksInput = document.querySelector<HTMLInputElement>("#field-posenmsoksthreshold input")!;
    const boxIouInput = document.querySelector<HTMLInputElement>("#field-posenmsboxiou input")!;
    const chiralityField = document.querySelector("#field-chiralityview");

    expect(betaInput.value).toBe("0");
    expect(probposeInput.value).toBe("0");
    expect(oksInput.value).toBe("");
    expect(boxIouInput.value).toBe("0.6");
    expect(chiralityField).not.toBeNull();

    fireEvent.change(betaInput, { target: { value: "0.5" } });
    fireEvent.blur(betaInput);
    expect(updates).toContainEqual({ bboxVisBeta: 0.5 });

    fireEvent.change(probposeInput, { target: { value: "0.25" } });
    fireEvent.blur(probposeInput);
    expect(updates).toContainEqual({ probposeThreshold: 0.25 });

    fireEvent.change(oksInput, { target: { value: "0.7" } });
    fireEvent.blur(oksInput);
    expect(updates).toContainEqual({ poseNmsOksThreshold: 0.7 });

    fireEvent.change(boxIouInput, { target: { value: "0.45" } });
    fireEvent.blur(boxIouInput);
    expect(updates).toContainEqual({ poseNmsBoxIou: 0.45 });

    // Searchable fields include the new options
    const searchInput = screen.getByPlaceholderText("Search parameters...");
    fireEvent.change(searchInput, { target: { value: "Chirality" } });
    expect(screen.getByRole("button", { name: /Chirality View/ })).toBeTruthy();
  });

  // --bbox_nms_iou is sent for box pipelines only (see bboxPairs.test.ts), so
  // the field is offered only there.
  it("offers BBox NMS IoU for box pipelines only", () => {
    const fieldFor = (pipeline: string) => {
      const { unmount } = render(
        <InferenceConfigDialog
          open={true}
          onClose={() => {}}
          values={defaultValues}
          onUpdate={() => {}}
          pipeline={pipeline}
          tracking={false}
          onTrackingChange={() => {}}
          skeletonNodes={["head", "tail"]}
        />,
      );
      const found = document.querySelector("#field-bboxnmsi") !== null;
      unmount();
      return found;
    };
    expect(fieldFor("top-down-bbox")).toBe(true);
    expect(fieldFor("top-down-bbox-id")).toBe(true);
    expect(fieldFor("bbox")).toBe(true);
    expect(fieldFor("top-down")).toBe(false);
    expect(fieldFor("bottom-up")).toBe(false);
  });
});

describe("InferencePanel — predict_options_v3 UI, reset, and version/capability guards", () => {
  async function editDialogInput(fieldId: string, value: string) {
    fireEvent.click(screen.getByRole("button", { name: /Full Configuration/ }));
    const input = await waitFor(() => {
      const el = document.querySelector<HTMLInputElement>(`#${fieldId} input`);
      if (!el) throw new Error(`${fieldId} input not found`);
      return el;
    });
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }

  it("local 0.4.0a1: zero warning at defaults, warns/gates when non-default set, clears on reset", async () => {
    useEnvironmentStore.setState({
      tools: [{ name: "sleap-nn", version: "0.4.0a1" }],
      detectionStatus: "done",
    } as never);

    render(<InferencePanel />);
    fireEvent.click(screen.getByLabelText("Track only"));

    const runBtn = () => screen.getByRole("button", { name: /Run Inference/ }) as HTMLButtonElement;
    expect(screen.queryByTestId("local-version-warning")).toBeNull();
    expect(runBtn().disabled).toBe(false);

    // Setting a non-default v3 option shows warning and disables Run
    // BBox visibility beta is shown for box pipelines only (#659): use ProbPose here.
    await editDialogInput("field-probposethreshold", "0.5");
    const warn = await screen.findByTestId("local-version-warning");
    expect(warn.textContent).toContain("ProbPose threshold (0.5)");
    expect(warn.textContent).toContain("sleap-nn >= 0.4.0a2");
    expect(warn.textContent).toContain("0.4.0a1");
    expect(runBtn().disabled).toBe(true);

    // Resetting back to default (via Reset to defaults…) clears warning and re-enables Run
    fireEvent.click(screen.getByRole("button", { name: /Full Configuration/ }));
    const resetBtn = await screen.findByRole("button", { name: /Reset to defaults/ });
    fireEvent.click(resetBtn);
    await waitFor(() => expect(useConfirmStore.getState().request).not.toBeNull());
    await act(async () => {
      useConfirmStore.getState().respond(true);
    });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await waitFor(() => expect(screen.queryByTestId("local-version-warning")).toBeNull());
    expect(runBtn().disabled).toBe(false);

    // Also verify the Post-processing section Pose-NMS OKS threshold triggers & clears the local guard
    fireEvent.click(screen.getByText("Post-processing"));
    const panelOksInput = screen.getByPlaceholderText("Off") as HTMLInputElement;
    fireEvent.change(panelOksInput, { target: { value: "0.7" } });
    fireEvent.blur(panelOksInput);
    const oksWarn = await screen.findByTestId("local-version-warning");
    expect(oksWarn.textContent).toContain("Pose-NMS OKS threshold (0.7)");
    expect(runBtn().disabled).toBe(true);

    fireEvent.change(panelOksInput, { target: { value: "" } });
    fireEvent.blur(panelOksInput);
    await waitFor(() => expect(screen.queryByTestId("local-version-warning")).toBeNull());
    expect(runBtn().disabled).toBe(false);
  });

  it("local 0.4.0a2: forwards non-default controls from Full Configuration and Post-processing section without warning", async () => {
    useEnvironmentStore.setState({
      tools: [{ name: "sleap-nn", version: "0.4.0a2" }],
      detectionStatus: "done",
    } as never);

    render(<InferencePanel />);
    fireEvent.click(screen.getByLabelText("Track only"));

    await editDialogInput("field-probposethreshold", "0.25");
    await editDialogInput("field-posenmsoksthreshold", "0.7");
    await editDialogInput("field-posenmsboxiou", "0.5");

    expect(screen.queryByTestId("local-version-warning")).toBeNull();
    const runBtn = screen.getByRole("button", { name: /Run Inference/ }) as HTMLButtonElement;
    expect(runBtn.disabled).toBe(false);

    fireEvent.click(runBtn);
    await waitFor(() => expect(startInferenceMock).toHaveBeenCalledTimes(1));
    const submitted = startInferenceMock.mock.calls[0][0] as InferenceConfig;
    expect(submitted.probposeThreshold).toBe(0.25);
    expect(submitted.chiralityView).toBe("auto");
    expect(submitted.poseNmsOksThreshold).toBe(0.7);
    expect(submitted.poseNmsBoxIou).toBe(0.5);
  });

  it("remote worker: enforces sleap-nn >= 0.4.0a2 AND predict_options_v3 feature only when non-default", async () => {
    const setupRemote = async (info: WorkerInfo) => {
      cleanup();
      useConnectStore.setState({
        ...useConnectStore.getInitialState(),
        connectionStatus: "connected",
        selectedWorkerId: "w1",
        workerMounts: [{ path: "/w" }],
        workerInfo: { w1: info },
        clientFor: async () => ({ workerInfo: async () => info }),
      } as never);

      render(<InferencePanel />);
      // Enable Remote in the Remote section
      fireEvent.click(screen.getByText("Remote"));
      fireEvent.click(screen.getByTestId("mock-toggle-remote"));
      // Track-only needs no model; pick a remote data path
      fireEvent.click(screen.getByLabelText("Track only"));
      pickQueue.push("/w/labels.slp");
      const dataInput = screen.getByPlaceholderText("Select a .slp or video file on the worker");
      const browseBtn = dataInput.parentElement!.querySelector("button")!;
      fireEvent.click(browseBtn);
      fireEvent.click(screen.getByTestId("mock-remote-pick"));
      await waitFor(() => expect((dataInput as HTMLInputElement).value).toBe("/w/labels.slp"));
    };

    const runBtn = () =>
      screen.getByRole("button", { name: /Run Remote Inference/ }) as HTMLButtonElement;

    // 1. 0.4.0a1 without predict_options_v3 + defaults -> allowed, zero warnings
    await setupRemote({
      ...BASE_WORKER,
      sleapNnVersion: "0.4.0a1",
      features: ["shared_folders", "track_options_v2"],
    });
    expect(screen.queryByTestId("remote-version-warning")).toBeNull();
    expect(runBtn().disabled).toBe(false);

    // 2. 0.4.0a2 WITHOUT predict_options_v3 + non-default option -> gated + warned
    await setupRemote({
      ...BASE_WORKER,
      sleapNnVersion: "0.4.0a2",
      features: ["shared_folders", "track_options_v2"],
    });
    await editDialogInput("field-posenmsoksthreshold", "0.7");
    const warnNoFeature = await screen.findByTestId("remote-version-warning");
    expectPinnedConnectSpec(warnNoFeature.textContent);
    expect(warnNoFeature.textContent).toContain(WORKER_PREDICT_OPTIONS_V3_FEATURE);
    expect(runBtn().disabled).toBe(true);

    // 3. 0.4.0a1 WITH predict_options_v3 + non-default option -> gated + warned
    await setupRemote({
      ...BASE_WORKER,
      sleapNnVersion: "0.4.0a1",
      features: ["shared_folders", "track_options_v2", WORKER_PREDICT_OPTIONS_V3_FEATURE],
    });
    // persisted setting from step 2 still has poseNmsOksThreshold = 0.7
    const warnOldNn = await screen.findByTestId("remote-version-warning");
    expectPinnedConnectSpec(warnOldNn.textContent);
    expect(warnOldNn.textContent).toContain("0.4.0a1");
    expect(runBtn().disabled).toBe(true);

    // 4. 0.4.0a2 WITH predict_options_v3 + non-default option -> allowed!
    await setupRemote({
      ...BASE_WORKER,
      sleapNnVersion: "0.4.0a2",
      features: ["shared_folders", "track_options_v2", WORKER_PREDICT_OPTIONS_V3_FEATURE],
    });
    await waitFor(() => expect(screen.queryByTestId("remote-version-warning")).toBeNull());
    expect(runBtn().disabled).toBe(false);
  });
});

describe("useInferenceStore.startInference — defense-in-depth predict_options_v3 guard", () => {
  it("refuses local run on sleap-nn 0.4.0a1 when any predict_options_v3 option is non-default", async () => {
    const realStart = useInferenceStore.getInitialState().startInference;
    useInferenceStore.setState({
      ...useInferenceStore.getInitialState(),
      startInference: realStart,
    });
    useEnvironmentStore.setState({
      ...useEnvironmentStore.getInitialState(),
      tools: [{ name: "sleap-nn", version: "0.4.0a1" }],
      detectionStatus: "done",
    } as never);

    await useInferenceStore.getState().startInference(makeConfig({ bboxVisBeta: 0.5 }));
    expect(useInferenceStore.getState().status).toBe("error");
    expect(useInferenceStore.getState().error).toContain("sleap-nn >= 0.4.0a2");
  });

  it("refuses remote run when worker lacks predict_options_v3 or has sleap-nn < 0.4.0a2", async () => {
    const realStart = useInferenceStore.getInitialState().startInference;
    useInferenceStore.setState({
      ...useInferenceStore.getInitialState(),
      startInference: realStart,
    });
    useConnectStore.setState({
      ...useConnectStore.getInitialState(),
      connectionStatus: "connected",
      workerInfo: {
        w1: {
          ...BASE_WORKER,
          sleapNnVersion: "0.4.0a2",
          features: ["shared_folders", "track_options_v2"],
        },
      },
    } as never);

    await useInferenceStore
      .getState()
      .startInference(makeConfig({ chiralityView: "positive" }), {
        remote: true,
        dataPath: "/w/labels.slp",
        workerId: "w1",
      });
    expect(useInferenceStore.getState().status).toBe("error");
    expectPinnedConnectSpec(useInferenceStore.getState().error);
  });
});
