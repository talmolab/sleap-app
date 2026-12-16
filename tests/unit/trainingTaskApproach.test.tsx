/**
 * Training ▸ Model Type & Configs: Task → Approach (+ Identity) pick the model
 * type, and each config slot is named as a stage of it.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, act, fireEvent } from "@testing-library/react";
import { Labels, LabeledFrame, Instance, Skeleton, Track, Video } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useConnectStore } from "@/stores/connectStore";
import { useTrainingStore, type ModelType } from "@/stores/trainingStore";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const { TrainingPanel } = await import("@/components/panels/TrainingPanel");

const skeleton = new Skeleton({ nodes: ["a", "b", "c"], edges: [["a", "b"], ["b", "c"]] });

function project(): Labels {
  const video = new Video({ filename: "clip.mp4", openBackend: false, backendMetadata: { shape: [100, 480, 640, 1] } });
  const track = new Track("mouse");
  return new Labels({
    videos: [video],
    skeletons: [skeleton],
    tracks: [track],
    labeledFrames: Array.from({ length: 4 }, (_, i) =>
      new LabeledFrame({
        video,
        frameIdx: i,
        instances: [Instance.fromNumpy({ pointsData: [[10, 10], [40, 40], [70, 70]], skeleton, track })],
      }),
    ),
  });
}

/** In a browser build the panel needs a connected worker. */
function renderWith(modelType: ModelType) {
  const labels = project();
  useAppStore.setState({ labels, skeleton: labels.skeletons[0] });
  useConnectStore.setState({ connectionStatus: "connected" });
  render(<TrainingPanel />);
  // After mount, so the panel's auto-pick of a recommended model type can't override it.
  act(() => useTrainingStore.getState().setConfig("modelType", modelType));
}

const modelType = () => useTrainingStore.getState().config.modelType;

afterEach(() => {
  cleanup();
  useAppStore.setState({ labels: null, skeleton: null });
  useConnectStore.setState({ connectionStatus: "disconnected" });
  useTrainingStore.setState(useTrainingStore.getInitialState());
});

describe("Training Task / Approach / Identity", () => {
  it("shows Top-Down as Poses · Top-Down with a centroid and a centered-instance stage", () => {
    renderWith("top_down");
    expect(screen.getByRole("radio", { name: "Poses" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByLabelText("Approach").textContent).toContain("Top-Down");
    expect(screen.getByText("Stage 1 · Centroid")).toBeInTheDocument();
    expect(screen.getByText("Stage 2 · Centered Instance")).toBeInTheDocument();
    expect((screen.getByLabelText("Identity") as HTMLInputElement).checked).toBe(false);
  });

  it("Identity switches to the multi-class model type and stage", () => {
    renderWith("top_down");
    fireEvent.click(screen.getByLabelText("Identity"));
    expect(modelType()).toBe("top_down_id");
    expect(screen.getByText("Stage 2 · Multi-Class Top-Down")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Identity"));
    expect(modelType()).toBe("top_down");
  });

  it("Boxes trains a box detector, with no Approach or Identity", () => {
    renderWith("top_down");
    fireEvent.click(screen.getByRole("radio", { name: "Boxes" }));
    expect(modelType()).toBe("bbox");
    expect(screen.queryByLabelText("Approach")).toBeNull();
    expect(screen.queryByLabelText("Identity")).toBeNull();
    expect(screen.getByText("Stage 1 · Box Detector")).toBeInTheDocument();
  });

  it("Re-ID trains an embedding model", () => {
    renderWith("top_down");
    fireEvent.click(screen.getByRole("radio", { name: "Re-ID" }));
    expect(modelType()).toBe("embedding");
    expect(screen.getByText("Stage 1 · Re-ID Embedding")).toBeInTheDocument();
  });

  it("names box-crop stages, and keeps Masks off", () => {
    renderWith("top_down_bbox");
    expect(screen.getByLabelText("Approach").textContent).toContain("Top-Down (Box Crops)");
    expect(screen.getByText("Stage 1 · Box Detector")).toBeInTheDocument();
    expect(screen.getByText("Stage 2 · Centered Instance (Box Crops)")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Masks" })).toBeDisabled();
  });
});
