/**
 * The Inference panel on a mice + pellet project (#99): no longer gated — it
 * explains that models are matched to skeletons by node names, and on a
 * worker it refuses the targets sleap-nn can't run on mixed-skeleton frames.
 */

import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, within, waitFor, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { useConnectStore } from "@/stores/connectStore";
import { Labels } from "@talmolab/sleap-io.js";
import { makeMouseSkeleton, makeTwoSkeletonProject } from "./multiSkeletonFixture";
import type { InferenceConfig } from "@/stores/inferenceStore";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
// The worker file browser "picks" the next queued path.
const pickQueue: string[] = [];
vi.mock("@/components/dialogs/RemoteFileBrowser", () => ({
  RemoteFileBrowser: ({ open, onSelect }: { open: boolean; onSelect: (p: string) => void }) =>
    open ? <button data-testid="mock-pick" onClick={() => onSelect(pickQueue.shift()!)}>pick</button> : null,
}));

const { InferencePanel } = await import("@/components/panels/InferencePanel");
const { useInferenceStore, useSkeletonInferenceSettingsStore, SKELETON_INFERENCE_SETTINGS_STORAGE_KEY } = await import(
  "@/stores/inferenceStore"
);

/** A worker's training_config.yaml for a model of `head` trained on `nodes`. */
function trainingConfig(skeleton: string, nodes: string[], head: string): string {
  return [
    "data_config:",
    "  skeletons:",
    `  - name: ${skeleton}`,
    "    nodes:",
    ...nodes.map((n) => `    - name: ${n}`),
    "model_config:",
    "  head_configs:",
    `    ${head}:`,
    "      confmaps: {anchor_part: " + nodes[0] + "}",
  ].join("\n");
}

const WORKER_MODELS: Record<string, string> = {
  "/w/mouse_centroid/training_config.yaml": trainingConfig("mouse", ["head", "body", "tail"], "centroid"),
  "/w/mouse_ci/training_config.yaml": trainingConfig("mouse", ["head", "body", "tail"], "centered_instance"),
  "/w/pellet_centroid/training_config.yaml": trainingConfig("pellet", ["centroid"], "centroid"),
  "/w/mouse_bu/training_config.yaml": trainingConfig("mouse", ["head", "body", "tail"], "bottomup"),
};

/** Connected to a worker whose fs.read serves WORKER_MODELS. */
function connectWorker() {
  useConnectStore.setState({
    connectionStatus: "connected",
    selectedWorkerId: "w1",
    workerMounts: [{ path: "/w" }],
    _client: {
      fsRead: async (path: string) => ({ content: new TextEncoder().encode(WORKER_MODELS[path] ?? ""), eof: true }),
    },
  } as unknown as Parameters<typeof useConnectStore.setState>[0]);
}

/** Add the mouse top-down pair and the pellet centroid model from the worker. */
async function addWorkerModels(paths = ["/w/mouse_centroid", "/w/mouse_ci", "/w/pellet_centroid"]) {
  for (const path of paths) {
    pickQueue.push(path);
    fireEvent.click(screen.getByTestId("model-dropzone"));
    fireEvent.click(screen.getByTestId("mock-pick"));
  }
  await screen.findByTestId("skeleton-tabs");
}

/** In a browser build the panel needs a connected worker to show its body. */
function renderWith(labels: Labels) {
  useAppStore.getState().setLabels(labels, "p.slp");
  useConnectStore.setState({ connectionStatus: "connected" });
  return render(<InferencePanel />);
}

afterEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
  useConnectStore.setState(useConnectStore.getInitialState());
  useInferenceStore.setState(useInferenceStore.getInitialState());
  useSkeletonInferenceSettingsStore.setState({ bySkeleton: {} });
  localStorage.clear();
  pickQueue.length = 0;
});

describe("Inference panel with several skeletons", () => {
  // Inference is no longer refused on mice + pellets: the panel shows instead.
  it("shows the panel with the node-name matching note, not the gate", () => {
    renderWith(makeTwoSkeletonProject().labels);
    expect(screen.queryByTestId("multi-skeleton-gate")).toBeNull();
    expect(screen.getByTestId("multi-skeleton-pipeline-note")).toBeTruthy();
  });

  // Single-skeleton projects keep the pipeline picker (no note).
  it("keeps the pipeline picker on a single-skeleton project", () => {
    renderWith(new Labels({ skeletons: [makeMouseSkeleton()] }));
    expect(screen.queryByTestId("multi-skeleton-pipeline-note")).toBeNull();
  });
});

describe("Models drop box", () => {
  // Why: the add-model button became a drop box; on a worker, a dropped path
  // (as text) goes into the same list the browser fills, once.
  it("adds a worker model path dropped as text, without repeats", async () => {
    connectWorker();
    renderWith(new Labels({ skeletons: [makeMouseSkeleton()] }));
    const box = screen.getByTestId("model-dropzone");
    const drop = () =>
      fireEvent.drop(box, { dataTransfer: { getData: () => "/w/mouse_bu", files: [] } });
    drop();
    drop();
    await waitFor(() => expect(screen.getAllByTitle("/w/mouse_bu")).toHaveLength(1));
  });
});

describe("per-skeleton tabs", () => {
  // Single-skeleton projects look as before: no tabs, the shared Tracking section.
  it("shows no tabs on a single-skeleton project", () => {
    renderWith(new Labels({ skeletons: [makeMouseSkeleton()] }));
    expect(screen.queryByTestId("skeleton-tabs")).toBeNull();
    expect(screen.getByText("Tracking")).toBeTruthy();
    expect(screen.getByText("Peak threshold")).toBeTruthy();
  });

  // Several skeletons: one tab per skeleton with models, each holding that
  // skeleton's models and its own Max instances / peak threshold / tracking.
  it("shows one tab per skeleton with models, with that skeleton's models", async () => {
    useAppStore.getState().setLabels(makeTwoSkeletonProject().labels, "p.slp");
    connectWorker();
    render(<InferencePanel />);
    await addWorkerModels();

    expect(screen.getByTestId("skeleton-tab-mouse")).toBeTruthy();
    expect(screen.getByTestId("skeleton-tab-pellet")).toBeTruthy();
    const mouseTab = screen.getByTestId("skeleton-tab-content-mouse");
    expect(within(mouseTab).getByText("/w/mouse_centroid")).toBeTruthy();
    expect(within(mouseTab).getByText("/w/mouse_ci")).toBeTruthy();
    expect(within(mouseTab).queryByText("/w/pellet_centroid")).toBeNull();
    expect(within(mouseTab).getByText("Peak threshold")).toBeTruthy();
    expect(within(mouseTab).getByText("Enable tracking")).toBeTruthy();
    // Per-run settings live in the tabs, not in shared sections.
    expect(screen.queryByText("Tracking")).toBeNull();
    expect(screen.getAllByText("Peak threshold")).toHaveLength(1);
    expect(screen.queryByTestId("multi-skeleton-per-run-limit")).toBeNull();

    fireEvent.mouseDown(screen.getByTestId("skeleton-tab-pellet"));
    const pelletTab = await screen.findByTestId("skeleton-tab-content-pellet");
    expect(within(pelletTab).getByText("/w/pellet_centroid")).toBeTruthy();
    expect(within(pelletTab).getByText(/Centroid only/)).toBeTruthy();

    // A 1-node skeleton's tracking shows point distance and says why.
    expect(within(mouseTab).queryByTestId("single-point-similarity-note")).toBeNull();
    fireEvent.click(within(pelletTab).getByLabelText("Enable tracking"));
    expect(within(pelletTab).getByTestId("single-point-similarity-note").textContent).toMatch(/OKS and IoU need several points/);
    expect(within(pelletTab).getByTestId("tracking-similarity").textContent).toMatch(/Euclidean dist\./);
  });

  // Run sends each skeleton's own settings, and they're saved by name + node set.
  it("runs each skeleton with its own tab's settings and saves them", async () => {
    useAppStore.getState().setLabels(makeTwoSkeletonProject().labels, "p.slp");
    connectWorker();
    const started: InferenceConfig[] = [];
    useInferenceStore.setState({ startInference: async (config: InferenceConfig) => void started.push(config) });
    render(<InferencePanel />);
    await addWorkerModels();

    // Mice: 2 instances + tracking (typed in the mouse tab).
    const mouseTab = screen.getByTestId("skeleton-tab-content-mouse");
    fireEvent.click(within(mouseTab).getByLabelText("No limit"));
    fireEvent.click(within(mouseTab).getByLabelText("Enable tracking"));
    // Pellets: 10 instances, no tracking.
    fireEvent.mouseDown(screen.getByTestId("skeleton-tab-pellet"));
    await screen.findByTestId("skeleton-tab-content-pellet");
    act(() => {
      useSkeletonInferenceSettingsStore.getState().update("pellet|centroid", { noMaxInstances: false, maxInstances: 10 });
    });

    pickQueue.push("/w/p.slp");
    fireEvent.click(screen.getByPlaceholderText("Select a .slp or video file on the worker").parentElement!.querySelector("button")!);
    fireEvent.click(screen.getByTestId("mock-pick"));
    const run = screen.getByText("Run Remote Inference").closest("button")!;
    await waitFor(() => expect(run.disabled).toBe(false));
    fireEvent.click(run);

    await waitFor(() => expect(started).toHaveLength(1));
    const config = started[0];
    expect(config.skeletonRuns!.map((r) => [r.skeletonName, r.settings?.maxInstances, r.settings?.tracking])).toEqual([
      ["mouse", 2, true],
      ["pellet", 10, false],
    ]);
    const saved = JSON.parse(localStorage.getItem(SKELETON_INFERENCE_SETTINGS_STORAGE_KEY)!);
    expect(saved.state.bySkeleton["mouse|body,head,tail"]).toMatchObject({ maxInstances: 2, noMaxInstances: false, tracking: true });
  });
});

const MOUSE_KEY = "mouse|body,head,tail";
const PELLET_KEY = "pellet|centroid";

/** Predict ▸ Inference…: opens the Full Configuration window. */
async function openFullConfig() {
  act(() => useAppStore.getState().set("configDialogRequest", "inference"));
  return screen.findByRole("dialog");
}

describe("Full Configuration window with several skeletons", () => {
  // A switcher in the window picks whose per-skeleton settings are shown and
  // edited, and it is the panel's tab: switching either one switches both.
  it("switches skeletons in the window, in sync with the panel's tabs", async () => {
    useAppStore.getState().setLabels(makeTwoSkeletonProject().labels, "p.slp");
    connectWorker();
    render(<InferencePanel />);
    await addWorkerModels();
    // Both skeletons track with Kalman, so the Tracked Nodes picker shows.
    act(() => {
      useSkeletonInferenceSettingsStore.getState().update(MOUSE_KEY, { tracking: true, trackerMethod: "kalman" });
      useSkeletonInferenceSettingsStore.getState().update(PELLET_KEY, { tracking: true, trackerMethod: "kalman" });
    });
    const dialog = await openFullConfig();

    const mouseTab = within(dialog).getByTestId("inference-config-skeleton-tab-mouse");
    const pelletTab = within(dialog).getByTestId("inference-config-skeleton-tab-pellet");
    expect(mouseTab.getAttribute("data-state")).toBe("active");
    // Shared settings stay marked as shared.
    expect(within(dialog).getByTestId("inference-config-subtitle").textContent).toMatch(/Other settings apply to every skeleton/);

    // Kalman Tracked Nodes lists the open skeleton's nodes (it was empty).
    fireEvent.click(within(dialog).getByLabelText("body"));
    expect(useSkeletonInferenceSettingsStore.getState().bySkeleton[MOUSE_KEY].kfNodeIndices).toEqual([1]);

    // Window → panel.
    fireEvent.mouseDown(pelletTab);
    await waitFor(() => expect(pelletTab.getAttribute("data-state")).toBe("active"));
    expect(screen.getByTestId("skeleton-tab-pellet").getAttribute("data-state")).toBe("active");
    expect(within(dialog).queryByLabelText("body")).toBeNull();
    fireEvent.click(within(dialog).getByLabelText("centroid"));
    const saved = useSkeletonInferenceSettingsStore.getState().bySkeleton;
    expect(saved[PELLET_KEY].kfNodeIndices).toEqual([0]);
    expect(saved[MOUSE_KEY].kfNodeIndices).toEqual([1]);
    expect(within(dialog).getByTestId("inference-config-subtitle").textContent).toMatch(/apply to pellet only/);

    // Panel → window.
    fireEvent.mouseDown(screen.getByTestId("skeleton-tab-mouse"));
    await waitFor(() => expect(mouseTab.getAttribute("data-state")).toBe("active"));
    expect((within(dialog).getByLabelText("body") as HTMLInputElement).checked).toBe(true);
  });

  // The panel's tab lists the skeleton's nodes for Kalman too (it said "all nodes").
  it("lists each skeleton's nodes in its tab's Kalman picker", async () => {
    useAppStore.getState().setLabels(makeTwoSkeletonProject().labels, "p.slp");
    connectWorker();
    render(<InferencePanel />);
    await addWorkerModels();
    act(() => {
      useSkeletonInferenceSettingsStore.getState().update(MOUSE_KEY, { tracking: true, trackerMethod: "kalman" });
    });
    const mouseTab = screen.getByTestId("skeleton-tab-content-mouse");
    fireEvent.click(within(mouseTab).getByLabelText("tail"));
    expect(useSkeletonInferenceSettingsStore.getState().bySkeleton[MOUSE_KEY].kfNodeIndices).toEqual([2]);
  });

  // Bug: the PAF options followed whichever skeleton ran bottom-up, not the
  // open one.
  it("shows bottom-up options only for a bottom-up skeleton", async () => {
    useAppStore.getState().setLabels(makeTwoSkeletonProject().labels, "p.slp");
    connectWorker();
    render(<InferencePanel />);
    await addWorkerModels(["/w/mouse_bu", "/w/pellet_centroid"]);
    // Open on the pellet (centroid only) first.
    fireEvent.mouseDown(screen.getByTestId("skeleton-tab-pellet"));
    await screen.findByTestId("skeleton-tab-content-pellet");
    const dialog = await openFullConfig();
    expect(within(dialog).queryByText("PAF Matching")).toBeNull();

    fireEvent.mouseDown(within(dialog).getByTestId("inference-config-skeleton-tab-mouse"));
    await waitFor(() => expect(within(dialog).getByText("PAF Matching")).toBeTruthy());
  });

  // One skeleton: the window looks as before (no switcher, no skeleton name).
  it("shows no switcher on a single-skeleton project", async () => {
    renderWith(new Labels({ skeletons: [makeMouseSkeleton()] }));
    const dialog = await openFullConfig();
    expect(within(dialog).queryByTestId("inference-config-skeleton-switcher")).toBeNull();
    expect(within(dialog).queryByTestId("inference-config-skeleton")).toBeNull();
    expect(within(dialog).queryByTestId("inference-config-subtitle")).toBeNull();
  });
});
