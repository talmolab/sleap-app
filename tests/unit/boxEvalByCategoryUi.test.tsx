/**
 * The metrics window's box breakdown by category: a table of each category
 * plus "All" (sleap-nn's overall numbers), and picking a category filters the
 * scalar list. A box evaluation without categories looks as it always did.
 */
import { describe, it, expect, afterEach } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { DetailedModelMetricsDialog } from "@/components/dialogs/DetailedModelMetricsDialog";
import { boxEvalRow } from "@/lib/boxTools";
import { computeBoxMetricsByCategory, type BoxEvalFrame } from "@/lib/boxEvalByCategory";

afterEach(() => cleanup());

const box = (xyxy: [number, number, number, number], category: string) => ({ xyxy, category });
const FRAMES: BoxEvalFrame[] = [
  {
    gt: [box([0, 0, 10, 10], "mouse"), box([20, 20, 40, 40], "pellet")],
    pred: [
      { ...box([0, 0, 10, 10], "pellet"), score: 0.9 },
      { ...box([21, 20, 40, 41], "pellet"), score: 0.8 },
      { ...box([60, 60, 70, 70], "mouse"), score: 0.5 },
    ],
  },
  {
    gt: [box([0, 0, 20, 20], "mouse"), box([50, 50, 58, 58], "pellet")],
    pred: [
      { ...box([1, 1, 20, 21], "mouse"), score: 0.85 },
      { ...box([50, 51, 58, 58], "pellet"), score: 0.6 },
    ],
  },
];

/** A box evaluation row as sleap-nn + the app would produce it for FRAMES. */
function evalRow() {
  const { categories, overall } = computeBoxMetricsByCategory(FRAMES);
  const raw = {
    bbox_mAP: overall.mAP, bbox_AP50: overall.AP50, bbox_AP75: overall.AP75, bbox_AR: overall.AR,
    bbox_precision: overall.precision, bbox_recall: overall.recall, bbox_f1: overall.f1,
    bbox_f1_threshold: overall.f1Threshold, bbox_mean_iou: overall.meanIoU,
    bbox_n_tp: overall.tp, bbox_n_fp: overall.fp, bbox_n_fn: overall.fn,
    n_frames: overall.nFrames, n_gt: overall.nGt, n_pred: overall.nPred,
    iou_thresholds: [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95],
    categories: categories.map((c) => c.name),
    ap_per_class: categories.map((c) => c.ap),
    ar_per_class: categories.map((c) => c.ar),
  };
  const row = boxEvalRow("/p/predictions/a.predictions.slp", raw);
  row.boxCategories = {
    rows: categories.map((c) => ({ ...c, color: c.name === "mouse" ? "#f97316" : "#a855f7" })),
    ignoredCategory: null,
    overall,
  };
  return row;
}

const scalar = (label: string) => screen.getByText(label).nextSibling?.textContent;

describe("box evaluation by category", () => {
  it("shows a row per category plus All, with sleap-nn's overall in All", () => {
    render(<DetailedModelMetricsDialog open onOpenChange={() => {}} row={evalRow()} />);
    const table = screen.getByTestId("box-category-table");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => r.querySelector("td")?.textContent)).toEqual(["mouse", "pellet", "All"]);
    // mouse: 2 GT, 2 predicted, 1 found, 1 missed (predicted as a pellet).
    expect([...rows[0].querySelectorAll("td")].slice(1, 6).map((td) => td.textContent)).toEqual(["2", "2", "1", "0", "1"]);
    expect([...rows[2].querySelectorAll("td")].slice(1, 6).map((td) => td.textContent)).toEqual(["4", "5", "3", "1", "1"]);
    expect(screen.getByTestId("box-category-select")).toBeInTheDocument();
    expect(scalar("True positives")).toBe("3");
  });

  it("picking a category filters the scalar list and charts; All brings the overall back", () => {
    render(<DetailedModelMetricsDialog open onOpenChange={() => {}} row={evalRow()} />);
    const table = screen.getByTestId("box-category-table");
    fireEvent.click(within(table).getByText("pellet"));
    expect(scalar("True positives")).toBe("2");
    expect(scalar("False positives")).toBe("1");
    expect(scalar("Ground-truth boxes")).toBe("2");
    expect(screen.getByRole("img", { name: "Box AP by IoU threshold" })).toBeInTheDocument();
    fireEvent.click(within(table).getByText("All"));
    expect(scalar("True positives")).toBe("3");
  });

  it("a box evaluation without categories shows no breakdown", () => {
    const row = evalRow();
    delete row.boxCategories;
    render(<DetailedModelMetricsDialog open onOpenChange={() => {}} row={row} />);
    expect(screen.queryByTestId("box-category-breakdown")).toBeNull();
    expect(scalar("True positives")).toBe("3");
  });

  it("a trained detector's metrics (no breakdown) are unchanged", () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/metrics/bbox_centernet/metrics.val.0.json"), "utf-8"));
    render(<DetailedModelMetricsDialog open onOpenChange={() => {}} row={boxEvalRow("/x.slp", raw)} />);
    expect(screen.queryByTestId("box-category-breakdown")).toBeNull();
    expect(scalar("True positives")).toBe("42");
  });
});
