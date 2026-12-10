/**
 * The evaluation window opened from the Metrics table: tick models, choose
 * Evaluate / Compare, and see the scoreboard, per-video table and worst
 * instances. Rows come from the real loader against fixture run dirs holding
 * real sleap-nn metrics.
 */
import { describe, it, expect, beforeAll, afterEach } from "../bun-test";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ModelMetricsDialog } from "@/components/dialogs/ModelMetricsDialog";
import { buildModelMetricsRow, type MetricsFsAccess } from "@/lib/metrics/loadModelMetrics";
import { evalModelsFrom, instanceScores, rankWorst } from "@/lib/metrics/evaluation";
import { DEFAULT_INSTANCES_VIEW, EvalInstances } from "@/components/dialogs/evaluation/EvalInstances";
import type { ModelMetricsRow } from "@/lib/metrics/types";

const FIXTURES = join(import.meta.dir, "../fixtures/metrics");
const diskFs: MetricsFsAccess = {
  readTextFile: async (path) => readFileSync(path, "utf-8"),
  exists: async (path) => existsSync(path),
};

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture ??= () => false;
  proto.scrollIntoView ??= () => {};
});
afterEach(() => cleanup());

const row = (dir: string, split = "train") => buildModelMetricsRow(join(FIXTURES, dir), { fs: diskFs, split });

async function renderTable(rows: ModelMetricsRow[]) {
  const byPath = new Map(rows.map((r) => [r.path, r]));
  render(
    <ModelMetricsDialog
      open
      onOpenChange={() => {}}
      runDirs={rows.map((r) => r.path)}
      buildRow={async (p) => byPath.get(p)!}
    />,
  );
  await screen.findByText("Metrics for Trained Models");
}

/** Radix tabs switch on pointer/mouse down; a plain click is a no-op in happy-dom. */
function openTab(name: string) {
  const tab = screen.getByRole("tab", { name });
  fireEvent.pointerDown(tab, { button: 0 });
  fireEvent.mouseDown(tab, { button: 0 });
}

describe("Evaluate from the Metrics table", () => {
  it("only models with per-instance keypoint metrics can be ticked", async () => {
    const a = await row("eval_model_a");
    const box = await row("bbox_centernet", "val");
    await renderTable([a, box]);
    expect(await screen.findByLabelText("Evaluate eval_model_a")).toBeInTheDocument();
    expect(screen.queryByLabelText("Evaluate bbox_centernet")).toBeNull();
    expect(screen.getByRole("button", { name: /Evaluate…/ })).toBeDisabled();
  });

  it("compares two models side by side and highlights the better value", async () => {
    const a = await row("eval_model_a");
    const b = await row("eval_model_b");
    await renderTable([a, b]);
    fireEvent.click(await screen.findByLabelText("Evaluate eval_model_a"));
    fireEvent.click(screen.getByLabelText("Evaluate eval_model_b"));
    fireEvent.click(screen.getByRole("button", { name: "Compare 2 Models…" }));

    const dialog = await screen.findByRole("dialog", { name: "Compare 2 Models" });
    const mOksRow = within(dialog).getByText("mOKS").closest("tr")!;
    const cells = within(mOksRow).getAllByRole("cell").slice(1);
    const [va, vb] = [a.metrics!.mOKS!, b.metrics!.mOKS!];
    expect(cells.map((c) => c.textContent)).toEqual([va.toFixed(3), vb.toFixed(3)]);
    const better = va >= vb ? 0 : 1;
    expect(cells[better].className).toContain("font-semibold");
    expect(cells[1 - better].className).not.toContain("font-semibold");

    // Lower is better for error.
    const errRow = within(dialog).getByText("Mean error (px)").closest("tr")!;
    const errCells = within(errRow).getAllByRole("cell").slice(1);
    const lower = a.metrics!.distance!.avg! <= b.metrics!.distance!.avg! ? 0 : 1;
    expect(errCells[lower].className).toContain("font-semibold");

    // Charts render for both models.
    expect(within(dialog).getByRole("img", { name: "PCK vs threshold" })).toBeInTheDocument();
    expect(within(dialog).getByRole("img", { name: "PCK at 5 px by node" })).toBeInTheDocument();
    expect(within(dialog).getAllByText("tail base").length).toBeGreaterThan(0);
  });

  it("shows each video's numbers and the worst instances", async () => {
    const a = await row("eval_model_a");
    await renderTable([a]);
    fireEvent.click(await screen.findByLabelText("Evaluate eval_model_a"));
    fireEvent.click(screen.getByRole("button", { name: "Evaluate…" }));
    const dialog = await screen.findByRole("dialog", { name: "Evaluate Model" });

    openTab("Per video");
    const videoCell = await within(dialog).findByText("20260226_04.MP4");
    const cells = within(videoCell.closest("tr")!).getAllByRole("cell");
    expect(cells[1].textContent).toBe("73");

    openTab("Instances");
    const list = await within(dialog).findByRole("list", { name: "Worst instances" });
    const worst = rankWorst(instanceScores(a.metrics, "distance"), "distance");
    const first = within(list).getAllByRole("listitem")[0];
    expect(first.textContent).toContain(`frame ${worst[0].frameIdx}`);
    expect(first.textContent).toContain(`${worst[0].value!.toFixed(1)} px`);
    // 73 instances, 50 per page.
    expect(within(list).getByRole("button", { name: "Show 23 more" })).toBeInTheDocument();
    expect(within(dialog).getByRole("img", { name: "Node error over time" })).toBeInTheDocument();
  });
});

describe("Centroid models in the Metrics table and evaluation window", () => {
  it("shows detection precision/recall in the table, only when a model reports them", async () => {
    const a = await row("eval_model_a");
    await renderTable([a]);
    await screen.findByLabelText("Evaluate eval_model_a");
    expect(screen.queryByRole("columnheader", { name: "Det Precision" })).toBeNull();
    cleanup();

    const c = await row("eval_centroid", "val");
    await renderTable([a, c]);
    const cell = (await screen.findByText("eval_centroid")).closest("tr")!;
    const headers = screen.getAllByRole("columnheader").map((h) => h.textContent);
    const values = within(cell).getAllByRole("cell").map((td) => td.textContent);
    const at = (name: string) => values[headers.indexOf(name)];
    expect(at("Det Precision")).toBe("1.0000");
    expect(at("Det Recall")).toBe("1.0000");
    expect(at("OKS mAP")).toBe("—");
    expect(at("Dist Avg")).toBe("3.2999");
    // The keypoint model has no detection numbers.
    const kp = within(screen.getByText("eval_model_a").closest("tr")!).getAllByRole("cell").map((td) => td.textContent);
    expect(kp[headers.indexOf("Det Precision")]).toBe("—");
  });

  it("a centroid run can be ticked and evaluated: its one node is the centroid", async () => {
    const c = await row("eval_centroid", "val");
    await renderTable([c]);
    fireEvent.click(await screen.findByLabelText("Evaluate eval_centroid"));
    fireEvent.click(screen.getByRole("button", { name: "Evaluate…" }));
    const dialog = await screen.findByRole("dialog", { name: "Evaluate Model" });

    // Detection shows; keypoint-only scores it doesn't have are left out.
    const det = within(dialog).getByText("Detection recall").closest("tr")!;
    expect(within(det).getAllByRole("cell")[1].textContent).toBe("1.000");
    expect(within(dialog).queryByText("mOKS")).toBeNull();
    expect(within(dialog).queryByText("Visibility precision")).toBeNull();
    const matched = within(dialog).getByText("Matched instances").closest("tr")!;
    expect(within(matched).getAllByRole("cell")[1].textContent).toBe("512");

    openTab("Instances");
    const list = await within(dialog).findByRole("list", { name: "Worst instances" });
    const worst = rankWorst(instanceScores(c.metrics, "distance"), "distance");
    const first = within(list).getAllByRole("listitem")[0];
    expect(first.textContent).toContain(`frame ${worst[0].frameIdx}`);
    expect(first.textContent).toContain("centroid");
  });

  it("a keypoint-only comparison has no detection rows", async () => {
    const a = await row("eval_model_a");
    await renderTable([a]);
    fireEvent.click(await screen.findByLabelText("Evaluate eval_model_a"));
    fireEvent.click(screen.getByRole("button", { name: "Evaluate…" }));
    const dialog = await screen.findByRole("dialog", { name: "Evaluate Model" });
    expect(within(dialog).getByText("mOKS")).toBeInTheDocument();
    expect(within(dialog).queryByText("Detection precision")).toBeNull();
  });
});

describe("Prototype plots in the evaluation window", () => {
  it("Overview: p99, mPCK by node, mean error ± SD by node, and the visibility matrix", async () => {
    const a = await row("eval_model_a");
    await renderTable([a]);
    fireEvent.click(await screen.findByLabelText("Evaluate eval_model_a"));
    fireEvent.click(screen.getByRole("button", { name: "Evaluate…" }));
    const dialog = await screen.findByRole("dialog", { name: "Evaluate Model" });

    const p99 = within(dialog).getByText("99th pct error (px)").closest("tr")!;
    expect(within(p99).getAllByRole("cell")[1].textContent).toBe(a.metrics!.distance!.p99!.toFixed(2));

    // mPCK by node is sleap-nn's mPCK_parts.
    const mpck = within(dialog).getByRole("img", { name: "mPCK by node" });
    const parts = (a.metrics!.raw.pck_metrics as { mPCK_parts: number[] }).mPCK_parts;
    expect(mpck.querySelector('[data-node="tail base"]')!.textContent).toContain(`${Math.round(parts[6] * 100)}%`);

    // Each node's bar carries a ± SD whisker and label.
    const mean = within(dialog).getByRole("img", { name: "Mean error by node" });
    expect(mean.querySelectorAll("[data-whisker]")).toHaveLength(7);
    expect(mean.querySelector('[data-node="nose"]')!.textContent).toMatch(/\d+\.\d ± \d+\.\d/);

    const vis = within(dialog).getByRole("table", { name: /Node visibility/ });
    const cells = within(vis).getAllByRole("cell").map((c) => c.textContent);
    const v = a.metrics!.visibility!;
    expect(cells).toEqual([v.tp, v.fn, v.fp, v.tn].map(String));
  });

  it("ranking by PCK colours the heatmap by hit rate at the threshold", async () => {
    const a = await row("eval_model_a");
    render(
      <EvalInstances
        models={evalModelsFrom([a])}
        pckThreshold={5}
        view={{ ...DEFAULT_INSTANCES_VIEW, metric: "pck" }}
        onViewChange={() => {}}
      />,
    );
    expect(screen.getByText("PCK@5 px by node over time")).toBeInTheDocument();
    const hm = screen.getByRole("img", { name: "Node PCK over time" });
    expect(hm.querySelector("title")!.textContent).toMatch(/% under the threshold$/);
    cleanup();

    render(<EvalInstances models={evalModelsFrom([a])} pckThreshold={5} view={DEFAULT_INSTANCES_VIEW} onViewChange={() => {}} />);
    expect(screen.getByRole("img", { name: "Node error over time" })).toBeInTheDocument();
  });
});

describe("Models evaluated on different frames", () => {
  it("warns when compared models were evaluated on different frames, with how many they share", async () => {
    const a = await row("eval_model_a");
    const b = await row("eval_model_b");
    await renderTable([a, b]);
    fireEvent.click(await screen.findByLabelText("Evaluate eval_model_a"));
    fireEvent.click(screen.getByLabelText("Evaluate eval_model_b"));
    fireEvent.click(screen.getByRole("button", { name: "Compare 2 Models…" }));
    const dialog = await screen.findByRole("dialog", { name: "Compare 2 Models" });
    const alert = within(dialog).getByRole("alert");
    expect(alert.textContent).toContain("These models were evaluated on different frames.");
    expect(alert.textContent).toContain(`${b.runName} shares 66 of its 73 frames with ${a.runName} (90% overlap).`);
  });

  it("marks the instances whose frame another compared model wasn't evaluated on", async () => {
    const a = await row("eval_model_a");
    const b = await row("eval_model_b");
    await renderTable([a, b]);
    fireEvent.click(await screen.findByLabelText("Evaluate eval_model_a"));
    fireEvent.click(screen.getByLabelText("Evaluate eval_model_b"));
    fireEvent.click(screen.getByRole("button", { name: "Compare 2 Models…" }));
    const dialog = await screen.findByRole("dialog", { name: "Compare 2 Models" });
    openTab("Instances");
    const list = await within(dialog).findByRole("list", { name: "Worst instances" });
    fireEvent.click(within(list).getByRole("button", { name: /Show 23 more/ }));

    // The first model in the window is the table's first ticked row.
    const first = [a, b].find((r) => list.textContent!.length > 0 && r.runName === within(dialog).getByRole("combobox", { name: "Model" }).textContent)!;
    const other = first === a ? b : a;
    const otherFrames = new Set(other.metrics!.distance!.frame_idxs);
    const expected = first.metrics!.distance!.frame_idxs.filter((f) => !otherFrames.has(f)).length;
    expect(expected).toBe(7);

    const marked = within(list).getAllByTestId("instance-not-in-other-models");
    expect(marked).toHaveLength(expected);
    for (const m of marked) {
      expect(m.textContent).toContain(`not in${other.runName}`);
      const frame = Number(/frame (\d+)/.exec(m.closest("li")!.textContent!)![1]);
      expect(otherFrames.has(frame)).toBe(false);
    }
  });

  it("no warning for a single model", async () => {
    const a = await row("eval_model_a");
    await renderTable([a]);
    fireEvent.click(await screen.findByLabelText("Evaluate eval_model_a"));
    fireEvent.click(screen.getByRole("button", { name: "Evaluate…" }));
    const dialog = await screen.findByRole("dialog", { name: "Evaluate Model" });
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });
});
