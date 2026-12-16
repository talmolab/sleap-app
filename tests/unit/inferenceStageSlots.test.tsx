/**
 * Inference ▸ Model, on this computer with one skeleton: Task → Approach
 * (+ Identity) name the pipeline, and each of its stages is a slot holding
 * one model. Dropped or browsed folders set the pipeline they make up.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";

const realPlatform = await import("@/platform");
vi.mock("@/platform", () => ({ ...realPlatform, isTauri: true }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async () => "cpu",
  Channel: class {},
  convertFileSrc: (p: string) => p,
}));
let picked: string[] | null = null;
vi.mock("@/lib/nativeDialog", () => ({ open: async () => picked }));

/** Two model folders on a fake disk: a DETR detector and a box-crop centered-instance model. */
const cfg = (head: string, extra = "") =>
  `model_config:\n  head_configs:\n    ${head}:\n      confmaps: {}\n${extra}trainer_config:\n  run_name: "${head}_run"\n`;
const FILES: Record<string, string> = {
  "/m/det/training_config.yaml": cfg("bbox_detr"),
  "/m/pose/training_config.yaml": cfg("centered_instance", "data_config:\n  preprocessing:\n    crop_mode: bbox\n"),
};
const DIRS: Record<string, string[]> = {
  "/m/det": ["training_config.yaml", "best.ckpt"],
  "/m/pose": ["training_config.yaml", "best.ckpt"],
};
vi.mock("@tauri-apps/plugin-fs", () => ({
  readDir: async (p: string) => {
    if (!DIRS[p]) throw new Error(`ENOENT ${p}`);
    return DIRS[p].map((name) => ({ name, isDirectory: false }));
  },
  readTextFile: async (p: string) => {
    if (FILES[p] === undefined) throw new Error(`ENOENT ${p}`);
    return FILES[p];
  },
  exists: async (p: string) => p in FILES || p in DIRS || Object.entries(DIRS).some(([d, names]) => names.some((n) => `${d}/${n}` === p)),
  stat: async () => ({ mtime: new Date(0) }),
}));

let InferencePanel: typeof import("@/components/panels/InferencePanel").InferencePanel;
let useInferenceStore: typeof import("@/stores/inferenceStore").useInferenceStore;
let useEnvironmentStore: typeof import("@/stores/environmentStore").useEnvironmentStore;
let useAppStore: typeof import("@/stores/appStore").useAppStore;

beforeAll(async () => {
  ({ InferencePanel } = await import("@/components/panels/InferencePanel"));
  ({ useInferenceStore } = await import("@/stores/inferenceStore"));
  ({ useEnvironmentStore } = await import("@/stores/environmentStore"));
  ({ useAppStore } = await import("@/stores/appStore"));
});

beforeEach(() => {
  localStorage.clear();
  picked = null;
  useAppStore.setState(useAppStore.getInitialState());
  useInferenceStore.setState({ status: "idle" } as never);
  useEnvironmentStore.setState({ tools: [{ name: "sleap-nn" }], detectionStatus: "done" } as never);
});
afterEach(() => cleanup());

const stageLabels = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-testid^='inference-stage-']"))
    .filter((el) => /^inference-stage-\d+$/.test(el.dataset.testid ?? ""))
    .map((el) => el.querySelector("span")?.textContent?.trim());

describe("Inference stage slots", () => {
  it("starts as Poses · Top-Down with a centroid and a centered-instance slot", () => {
    render(<InferencePanel />);
    expect(screen.getByRole("radio", { name: "Poses" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByLabelText("Approach").textContent).toContain("Top-Down");
    expect(stageLabels()).toEqual(["Stage 1 · Centroid", "Stage 2 · Centered Instance"]);
  });

  it("Boxes has one approach and one detector slot", () => {
    render(<InferencePanel />);
    fireEvent.click(screen.getByRole("radio", { name: "Boxes" }));
    expect(screen.queryByLabelText("Approach")).toBeNull();
    expect(stageLabels()).toEqual(["Stage 1 · Box Detector"]);
  });

  it("Identity switches Top-Down to its multi-class crop stage", () => {
    render(<InferencePanel />);
    fireEvent.click(screen.getByLabelText("Identity"));
    expect(stageLabels()).toEqual(["Stage 1 · Centroid", "Stage 2 · Multi-Class Top-Down"]);
  });

  it("Masks can't be picked yet", () => {
    render(<InferencePanel />);
    expect(screen.getByRole("radio", { name: "Masks" })).toBeDisabled();
  });

  it("browsed folders set the pipeline they make up and fill its slots", async () => {
    picked = ["/m/pose", "/m/det"];
    render(<InferencePanel />);
    fireEvent.click(screen.getByRole("button", { name: /Drag model folders here, or click to browse/ }));
    await waitFor(() => expect(screen.getByLabelText("Approach").textContent).toContain("Top-Down (Box Crops)"));
    expect(stageLabels()).toEqual(["Stage 1 · Box Detector", "Stage 2 · Centered Instance (Box Crops)"]);
    // The detector fills stage 1 though it was picked second.
    expect(screen.getByLabelText("Stage 1 model").textContent).toContain("det");
    expect(screen.getByLabelText("Stage 2 model").textContent).toContain("pose");
    expect(screen.queryByTestId("inference-unplaced-models")).toBeNull();
  });
});
