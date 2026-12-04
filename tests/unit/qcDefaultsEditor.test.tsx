/**
 * Label QC Detector Settings and the defaults for new projects: "Save as
 * default for new projects" copies the open project's settings, and the
 * defaults editor (Preferences ▸ Labeling ▸ Label QC) changes the defaults,
 * not the project.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const { QcDetectorSettings } = await import("@/components/qc/QcDetectorSettings");
const { useQcStore } = await import("@/stores/qcStore");
const { useAppStore } = await import("@/stores/appStore");
const { DEFAULT_QC_SETTINGS } = await import("@/lib/analyze/qc/settings");

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  // No project open (so qcStore's project-change listener stays put).
  useQcStore.setState({ settings: DEFAULT_QC_SETTINGS, dismissedProject: null });
});
afterEach(() => cleanup());

describe("Label QC defaults for new projects", () => {
  it("saves the open project's settings as the defaults", () => {
    useQcStore.getState().setSettings({ enabled: { gmm: false }, duplicateIou: 0.7 });
    render(<QcDetectorSettings defaultOpen />);
    const save = screen.getByRole("button", { name: "Save as default for new projects" });
    fireEvent.click(save);
    expect(useAppStore.getState().qcDefaultSettings).toMatchObject({ duplicateIou: 0.7, enabled: { gmm: false } });
    // Already the defaults now: nothing left to save.
    expect((save as HTMLButtonElement).disabled).toBe(true);
  });

  it("edits the defaults, not the open project, in the defaults editor", () => {
    render(<QcDetectorSettings mode="defaults" defaultOpen />);
    fireEvent.click(screen.getByLabelText("Improbable pose (GMM)"));
    expect(useAppStore.getState().qcDefaultSettings?.enabled.gmm).toBe(false);
    expect(useQcStore.getState().settings.enabled.gmm).toBe(true);
    // The drawn-box checks are offered too: a new project may have boxes.
    expect(screen.getByText("Duplicate box")).toBeTruthy();
    // Back to SLEAP's built-in settings.
    fireEvent.click(screen.getByRole("button", { name: "Restore defaults" }));
    expect(useAppStore.getState().qcDefaultSettings).toBeNull();
  });
});
