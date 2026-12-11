/**
 * Box Categories dialog and the category notes in a detector's training
 * settings (#659).
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup } from "@testing-library/react";
import { Category, Instance, LabeledFrame, Labels, Skeleton, UserBoundingBox, Video } from "@talmolab/sleap-io.js";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const { useAppStore } = await import("@/stores/appStore");
const { useTrainingStore } = await import("@/stores/trainingStore");
const { BASELINE_PROFILES } = await import("@/lib/trainingProfiles");
const { BoxCategoriesDialog } = await import("@/components/dialogs/BoxCategoriesDialog");
const { BoxCategoryTrainingNotes } = await import("@/components/panels/BoxCategoryTrainingNotes");

function labelsWithCategories(ignore = true) {
  const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
  const video = new Video({ filename: "/v.mp4", backendMetadata: { shape: [5, 100, 100, 1] }, openBackend: false });
  const lf = new LabeledFrame({ video, frameIdx: 0, instances: [Instance.fromArray([[10, 10], [20, 20]], sk)] });
  lf.bboxes.push(new UserBoundingBox({ x1: 5, y1: 5, x2: 25, y2: 25, category: "mouse" }));
  lf.bboxes.push(new UserBoundingBox({ x1: 50, y1: 50, x2: 90, y2: 90, category: "cage" }));
  lf.bboxes.push(new UserBoundingBox({ x1: 30, y1: 30, x2: 45, y2: 45, category: "pup" }));
  const labels = new Labels({ labeledFrames: [lf], skeletons: [sk], videos: [video] });
  if (ignore) labels.categories = [new Category({ name: "cage", metadata: { ignore: "true" } })];
  return labels;
}

function detector(filename: string, categories?: string[]) {
  const p = BASELINE_PROFILES.find((x) => x.filename === filename)!;
  let content = p.content;
  if (categories) content = content.replace(/categories: null/, `categories: [${categories.join(", ")}]`);
  return useTrainingStore.getState().parseYamlConfig(content, p.filename, "bbox")!;
}

afterEach(() => {
  cleanup();
  useAppStore.setState({ labels: null, boxCategoriesOpen: false });
});

describe("Box Categories dialog", () => {
  it("lists categories with counts and the detector's classes", () => {
    useAppStore.setState({ labels: labelsWithCategories(), boxCategoriesOpen: true });
    render(<BoxCategoriesDialog />);
    expect(screen.getByLabelText("Rename cage")).toBeTruthy();
    expect((screen.getByLabelText("cage marks ignore regions") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId("detector-classes").textContent).toMatch(/2 classes: mouse, pup.*"cage" are ignore regions/);
  });
});

describe("category notes in a detector's settings", () => {
  it("warns that CenterNet trains ignore boxes as a class", () => {
    useAppStore.setState({ labels: labelsWithCategories() });
    render(<BoxCategoryTrainingNotes detector={detector("baseline.bbox_centernet.yaml")} onUpdate={() => {}} />);
    expect(screen.getByTestId("ignore-not-supported").textContent).toMatch(/1 "cage" box would train as a class/);
    expect(screen.getByTestId("detector-classes-note").textContent).toMatch(/mouse, pup/);
  });

  it("offers the project's ignore category for DETR, and names skipped categories for fixed classes", () => {
    useAppStore.setState({ labels: labelsWithCategories() });
    render(<BoxCategoryTrainingNotes detector={detector("baseline.bbox_detr.yaml", ["mouse"])} onUpdate={() => {}} />);
    expect(screen.getByTestId("ignore-box-category")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use it" })).toBeTruthy();
    expect(screen.getByTestId("skipped-categories").textContent).toMatch(/fixed to mouse: boxes of pup are left out/);
  });
});
