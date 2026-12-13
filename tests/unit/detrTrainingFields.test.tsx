/**
 * The DETR box settings (#659): the backbone a preset sets, the input size
 * suggested from the project's animals ("Use" applies it with the box
 * padding), and sleap-nn's checks shown before training.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { Instance, LabeledFrame, Labels, Skeleton, Video } from "@talmolab/sleap-io.js";
import type { ConfigHyperparams } from "@/stores/trainingStore";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));

const { useTrainingStore } = await import("@/stores/trainingStore");
const { useAppStore } = await import("@/stores/appStore");
const { BASELINE_PROFILES } = await import("@/lib/trainingProfiles");
const { DetrTrainingFields } = await import("@/components/panels/DetrTrainingFields");

function detector(filename: string) {
  const p = BASELINE_PROFILES.find((x) => x.filename === filename)!;
  return useTrainingStore.getState().parseYamlConfig(p.content, p.filename, "bbox")!;
}

function project() {
  const skeleton = new Skeleton({ nodes: ["a", "b"], name: "s" });
  const video = new Video({ filename: "/v.mp4", backendMetadata: { shape: [5, 1024, 1280, 1] }, openBackend: false });
  const lf = new LabeledFrame({ video, frameIdx: 0 });
  for (const x of [100, 500]) {
    const inst = Instance.empty({ skeleton });
    inst.points[0].xy = [x, 100];
    inst.points[0].visible = true;
    inst.points[1].xy = [x + 40, 140];
    inst.points[1].visible = true;
    lf.instances.push(inst);
  }
  return new Labels({ videos: [video], skeletons: [skeleton], labeledFrames: [lf] });
}

afterEach(() => {
  cleanup();
  useAppStore.setState({ labels: null });
});

describe("DETR training fields", () => {
  it("names the preset's backbone and suggests an input size and padding from the animals", () => {
    useAppStore.setState({ labels: project() });
    const updates: Partial<ConfigHyperparams>[] = [];
    render(<DetrTrainingFields detector={detector("baseline.bbox_detr_dinov3_s.yaml")} onUpdate={(u) => updates.push(u)} />);
    expect(screen.getByTestId("detr-backbone").textContent).toBe("DINOv3 ViT-S/16");
    // 40 px animals in a 1024 × 1280 frame: full resolution keeps them ~2.5 tokens wide.
    expect(screen.getByTestId("detr-suggestion").textContent).toMatch(/1024 × 1280, box padding 2 px/);
    fireEvent.click(screen.getByRole("button", { name: "Use" }));
    expect(updates).toContainEqual({ maxHeight: 1024, maxWidth: 1280, bboxPadding: 2 });
    expect(screen.queryByTestId("detr-problem")).toBeNull();
  });

  it("shows sleap-nn's checks: an input size off the backbone's stride", () => {
    const cf = detector("baseline.bbox_detr_rfdetr_n.yaml");
    render(<DetrTrainingFields detector={{ ...cf, hyperparams: { ...cf.hyperparams, maxHeight: 400 } }} onUpdate={() => {}} />);
    expect(screen.getByTestId("detr-backbone").textContent).toMatch(/RF-DETR-N/);
    expect(screen.getByTestId("detr-problem").textContent).toMatch(/multiple of 32/);
  });
});
