/**
 * Thin integration: the real Label QC panel on a mouse + pellet project is no
 * longer gated, runs, and says the 1-node pellet skeleton's poses aren't scored.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { makeTwoSkeletonProject } from "./multiSkeletonFixture";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));

const { useAppStore } = await import("@/stores/appStore");
const { useQcStore } = await import("@/stores/qcStore");
const { LabelQcPanel } = await import("@/components/panels/LabelQcPanel");

afterEach(() => {
  cleanup();
  useQcStore.getState().reset();
  useAppStore.setState(useAppStore.getInitialState());
});

describe("Label QC panel on a multi-skeleton project", () => {
  it("shows the panel (no gate), runs, and notes the skipped 1-node skeleton", async () => {
    const { labels } = makeTwoSkeletonProject();
    useAppStore.getState().setLabels(labels, "arena.slp");
    render(<LabelQcPanel />);
    expect(screen.queryByTestId("multi-skeleton-gate")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Run QC/ }));
    await waitFor(() => expect(useQcStore.getState().state).toBe("done"));
    expect((await screen.findByTestId("qc-skipped-skeletons")).textContent).toContain("pellet");
  });
});
