/**
 * The Inference tab is laid out like the Training tab: the same section
 * component (PanelSection), Training's section order and names where the
 * meaning matches, and the Run button where Training's Start button is,
 * with Cancel in its place while running and a line under it saying why
 * it can't run.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const realPlatform = await import("@/platform");
vi.mock("@/platform", () => ({ ...realPlatform, isTauri: true }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async () => "cpu",
  Channel: class {},
  convertFileSrc: (p: string) => p,
}));

let InferencePanel: typeof import("@/components/panels/InferencePanel").InferencePanel;
let PanelSection: typeof import("@/components/panels/PanelSection").PanelSection;
let useInferenceStore: typeof import("@/stores/inferenceStore").useInferenceStore;
let useEnvironmentStore: typeof import("@/stores/environmentStore").useEnvironmentStore;
let useAppStore: typeof import("@/stores/appStore").useAppStore;

const cancelInference = vi.fn(async () => {});

beforeAll(async () => {
  ({ InferencePanel } = await import("@/components/panels/InferencePanel"));
  ({ PanelSection } = await import("@/components/panels/PanelSection"));
  ({ useInferenceStore } = await import("@/stores/inferenceStore"));
  ({ useEnvironmentStore } = await import("@/stores/environmentStore"));
  ({ useAppStore } = await import("@/stores/appStore"));
});

beforeEach(() => {
  cancelInference.mockClear();
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  useInferenceStore.setState({ status: "idle", cancelInference } as never);
  useEnvironmentStore.setState({ tools: [{ name: "sleap-nn" }], detectionStatus: "done" } as never);
});

afterEach(() => cleanup());

function sectionTitles(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-testid$='-header']"))
    .filter((el) => el.dataset.testid?.startsWith("inference-section-"))
    .map((el) => el.textContent?.trim() ?? "");
}

describe("PanelSection", () => {
  it("toggles its body and reports it with aria-expanded", () => {
    render(
      <PanelSection title="Data" testId="s">
        <p>body</p>
      </PanelSection>,
    );
    const header = screen.getByTestId("s-header");
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("body")).toBeNull();
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("body")).toBeInTheDocument();
  });

  it("starts open with defaultOpen", () => {
    render(
      <PanelSection title="Data" defaultOpen>
        <p>body</p>
      </PanelSection>,
    );
    expect(screen.getByText("body")).toBeInTheDocument();
  });
});

describe("Inference tab layout", () => {
  it("has Training's section order: model, Data, Run With, settings, Remote", () => {
    render(<InferencePanel />);
    expect(sectionTitles()).toEqual([
      "Model Type & Models",
      "Data",
      "Run With",
      "Inference",
      "Tracking",
      "Post-processing",
      "Remote",
    ]);
  });

  it("puts Track only, Model Type and Models in the first section", () => {
    render(<InferencePanel />);
    const model = screen.getByTestId("inference-section-model");
    expect(model.textContent).toContain("Track only");
    expect(model.textContent).toContain("Model Type");
    expect(model.textContent).toContain("Models");
  });

  it("hides Model Type and Models (not the section) in track-only mode", () => {
    render(<InferencePanel />);
    fireEvent.click(screen.getByLabelText("Track only"));
    const model = screen.getByTestId("inference-section-model");
    const body = (model.textContent ?? "").replace("Model Type & Models", "");
    expect(body).toContain("Track only");
    expect(body).not.toContain("Model Type");
    expect(body).not.toContain("Models");
    expect(sectionTitles()).not.toContain("Inference");
  });

  it("says under Run why it can't run", () => {
    render(<InferencePanel />);
    expect(screen.getByRole("button", { name: /Run Inference/ })).toBeDisabled();
    expect(screen.getByTestId("inference-run-blocker").textContent).toBe("Add a model to run");
    fireEvent.click(screen.getByLabelText("Track only"));
    expect(screen.getByRole("button", { name: /Run Inference/ })).toBeEnabled();
    expect(screen.queryByTestId("inference-run-blocker")).toBeNull();
  });

  it("shows Cancel where Run was while running", () => {
    useInferenceStore.setState({ status: "running" } as never);
    render(<InferencePanel />);
    expect(screen.queryByRole("button", { name: /Run Inference/ })).toBeNull();
    const cancels = screen.getAllByRole("button", { name: /^Cancel$/ });
    expect(cancels).toHaveLength(1);
    fireEvent.click(cancels[0]);
    expect(cancelInference).toHaveBeenCalledTimes(1);
  });
});
