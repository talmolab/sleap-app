/**
 * The detector training options UI and the live box charts (#659).
 */
import { describe, it, expect, afterEach } from "../bun-test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { useTrainingStore, emptyModelProgress, type ConfigHyperparams } from "@/stores/trainingStore";
import { BASELINE_PROFILES } from "@/lib/trainingProfiles";
import { DetectorTrainingOptions } from "@/components/panels/DetectorTrainingOptions";
import { BoxTrainingCharts } from "@/components/monitors/BoxTrainingCharts";

function detector(filename: string, hp: Partial<ConfigHyperparams> = {}) {
  const p = BASELINE_PROFILES.find((x) => x.filename === filename)!;
  const cf = useTrainingStore.getState().parseYamlConfig(p.content, p.filename, "bbox")!;
  return { ...cf, hyperparams: { ...cf.hyperparams, ...hp } };
}

afterEach(cleanup);

describe("detector training options", () => {
  it("warns about rotation and turns it off", () => {
    const updates: Partial<ConfigHyperparams>[] = [];
    render(<DetectorTrainingOptions detector={detector("baseline.bbox_centernet.yaml", { rotationPreset: "180" })} onUpdate={(u) => updates.push(u)} />);
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(updates).toContainEqual({ rotationPreset: "off" });
  });

  it("shows zoom-out settings when on, and DETR's augmentation only for DETR", () => {
    const { rerender } = render(<DetectorTrainingOptions detector={detector("baseline.bbox_ssd.yaml", { zoomOutEnabled: true })} onUpdate={() => {}} />);
    expect(screen.getByLabelText("Zoom-out chance")).toBeTruthy();
    expect(screen.queryByLabelText("DETR random crop chance")).toBeNull();
    expect(screen.queryByTestId("detector-rotation-warning")).toBeNull();
    rerender(<DetectorTrainingOptions detector={detector("baseline.bbox_detr.yaml")} onUpdate={() => {}} />);
    expect(screen.getByLabelText("DETR random crop chance")).toBeTruthy();
    expect(screen.queryByLabelText("Zoom-out chance")).toBeNull();
  });

  it("explains a box best-model metric needs evaluation", () => {
    render(<DetectorTrainingOptions detector={detector("baseline.bbox_ssd.yaml", { bboxSelectMetric: "bbox_mAP", evalEnabled: false })} onUpdate={() => {}} />);
    expect(screen.getByTestId("best-model-problem").textContent).toMatch(/needs epoch-end evaluation/);
  });
});

describe("live box charts", () => {
  it("render for a detector's epochs, and not for a pose model's", () => {
    const det = emptyModelProgress("det");
    det.epochSamples = [
      { epoch: 0, trainLoss: 1, valLoss: 1, box: { "val/cls_loss": 2, "eval/val/bbox_mAP": 0.2 } },
      { epoch: 1, trainLoss: 0.8, valLoss: 0.9, box: { "val/cls_loss": 1.5, "eval/val/bbox_mAP": 0.4 } },
    ];
    const { rerender } = render(<BoxTrainingCharts model={det} />);
    expect(screen.getByText("Validation box metrics")).toBeTruthy();
    expect(screen.getByText("Box loss terms")).toBeTruthy();
    const pose = emptyModelProgress("pose");
    pose.epochSamples = [{ epoch: 0, trainLoss: 1, valLoss: 1 }];
    rerender(<BoxTrainingCharts model={pose} />);
    expect(screen.queryByTestId("box-training-charts")).toBeNull();
  });
});
