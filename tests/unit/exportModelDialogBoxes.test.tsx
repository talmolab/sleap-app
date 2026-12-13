/**
 * Export Model dialog with box detectors (#659): a detector + centered-instance
 * pair says it's exported as two models, a pair sleap-nn can't export is
 * refused with the reason (Export disabled), and detectors get their options.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup } from "@testing-library/react";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));

const { ExportModelDialog } = await import("@/components/dialogs/ExportModelDialog");
const { useExportStore } = await import("@/stores/exportStore");

afterEach(() => {
  cleanup();
  useExportStore.setState({ open: false, modelPaths: [], heads: {} });
});

function openWith(heads: Record<string, string | null>) {
  useExportStore.setState({ open: true, modelPaths: Object.keys(heads), heads, status: "idle", log: [], outputDirOverride: "/o" });
  render(<ExportModelDialog />);
}

describe("Export Model dialog: box detectors", () => {
  it("explains a detector + pose pair is exported as two models", () => {
    openWith({ "/m/det": "bbox_centernet", "/m/ci": "centered_instance" });
    expect(screen.getByTestId("export-plan-note").textContent).toMatch(/two models/);
    expect(screen.queryByTestId("export-plan-problem")).toBeNull();
    expect(screen.getByTestId("export-detector-options")).toBeTruthy();
    expect(screen.queryByLabelText("Input height")).toBeNull();
    expect((screen.getByRole("button", { name: "Export" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("refuses a detector + multi-class top-down pair", () => {
    openWith({ "/m/det": "bbox_ssd", "/m/id": "multi_class_topdown" });
    expect(screen.getByTestId("export-plan-problem").textContent).toMatch(/only a centered-instance model/);
    expect((screen.getByRole("button", { name: "Export" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows DETR's input size and query features for a lone DETR", () => {
    openWith({ "/m/detr": "bbox_detr" });
    expect(screen.getByLabelText("Input height")).toBeTruthy();
    expect(screen.getByText(/query features/)).toBeTruthy();
  });
});
