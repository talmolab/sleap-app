/**
 * The Training panel shows a box detector's few main settings; the rest are in
 * Full Configuration (the same component at size "md"). For DETR: the input
 * size (with its suggestion) and the starting weights in the panel; backbone,
 * resize, queries, decoder layers, augmentation, Best model by and the
 * ignore-region settings in Full Configuration.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup } from "@testing-library/react";
import { Instance, LabeledFrame, Labels, Skeleton, Video } from "@talmolab/sleap-io.js";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));

const { useTrainingStore } = await import("@/stores/trainingStore");
const { useAppStore } = await import("@/stores/appStore");
const { BASELINE_PROFILES } = await import("@/lib/trainingProfiles");
const { BboxTrainingFields } = await import("@/components/panels/BboxTrainingFields");

function detector(filename: string, over: Record<string, unknown> = {}) {
  const p = BASELINE_PROFILES.find((x) => x.filename === filename)!;
  const cf = useTrainingStore.getState().parseYamlConfig(p.content, p.filename, "bbox")!;
  return { ...cf, hyperparams: { ...cf.hyperparams, ...over } };
}

function project() {
  const skeleton = new Skeleton({ nodes: ["a", "b"], name: "s" });
  const video = new Video({ filename: "/v.mp4", backendMetadata: { shape: [5, 1024, 1280, 1] }, openBackend: false });
  const lf = new LabeledFrame({ video, frameIdx: 0 });
  const inst = Instance.empty({ skeleton });
  inst.points[0].xy = [100, 100];
  inst.points[0].visible = true;
  inst.points[1].xy = [140, 140];
  inst.points[1].visible = true;
  lf.instances.push(inst);
  return new Labels({ videos: [video], skeletons: [skeleton], labeledFrames: [lf] });
}

afterEach(() => {
  cleanup();
  useAppStore.setState({ labels: null });
});

const show = (cf: ReturnType<typeof detector>, size: "sm" | "md") =>
  render(<BboxTrainingFields modelType="bbox" configs={[cf]} onUpdateSlot={() => {}} size={size} />);

describe("box detector settings: Training panel vs Full Configuration", () => {
  it("DETR in the Training panel: input size, its suggestion and the starting weights only", () => {
    useAppStore.setState({ labels: project() });
    show(detector("baseline.bbox_detr_rfdetr_n.yaml", { ignoreBoxCategory: "cage" }), "sm");
    expect(screen.getByLabelText("DETR input height")).toBeTruthy();
    expect(screen.getByTestId("detr-suggestion")).toBeTruthy();
    expect(screen.getByTestId("detr-start-from").textContent).toBe("Preset weights");
    expect(screen.getByTestId("ignore-summary").textContent).toMatch(/cage/);
    expect(screen.getByTestId("detector-more-options")).toBeTruthy();
    for (const gone of ["DETR queries", "DETR decoder layers", "DETR random crop chance", "DETR flip chance"]) {
      expect(screen.queryByLabelText(gone)).toBeNull();
    }
    expect(screen.queryByTestId("detr-backbone")).toBeNull();
    expect(screen.queryByTestId("ignore-box-category")).toBeNull();
  });

  it("DETR in Full Configuration: every setting", () => {
    show(detector("baseline.bbox_detr_rfdetr_n.yaml"), "md");
    for (const there of ["DETR input height", "DETR queries", "DETR decoder layers", "DETR random crop chance", "DETR flip chance"]) {
      expect(screen.getByLabelText(there)).toBeTruthy();
    }
    expect(screen.getByTestId("detr-backbone")).toBeTruthy();
    expect(screen.getByTestId("ignore-box-category")).toBeTruthy();
    expect(screen.queryByTestId("detector-more-options")).toBeNull();
  });

  it("Full Configuration's Pipeline Type keeps only the box settings when the sections show the rest", () => {
    render(<BboxTrainingFields modelType="bbox" configs={[detector("baseline.bbox_detr_rfdetr_n.yaml")]} onUpdateSlot={() => {}} size="md" detectorSettings="sections" />);
    expect(screen.queryByLabelText("DETR queries")).toBeNull();
    expect(screen.queryByTestId("best-model-by")).toBeNull();
    expect(screen.queryByTestId("ignore-box-category")).toBeNull();
    expect(screen.queryByTestId("detector-more-options")).toBeNull();
  });

  it("a problem with a Full Configuration setting still shows in the Training panel", () => {
    show(detector("baseline.bbox_centernet.yaml", { bboxSelectMetric: "bbox_AP50", evalEnabled: false }), "sm");
    expect(screen.getByTestId("best-model-problem")).toBeTruthy();
  });
});
