/**
 * From the evaluation window to the video: clicking a worst instance (or a
 * coverage frame) closes the windows, opens that frame of the matching project
 * video with the run's predictions drawn over it, and "Back to evaluation"
 * returns to the same tab. Uses real sleap-nn run outputs (metrics JSON plus
 * labels_gt / labels_pr .slp) and the real app and overlay stores.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, fireEvent, cleanup, within, waitFor, act } from "@testing-library/react";
import { useState } from "react";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Labels, Skeleton, Video, loadSlp } from "@talmolab/sleap-io.js";

const toastInfo = vi.fn((..._args: unknown[]) => {});
const toastError = vi.fn((..._args: unknown[]) => {});
const toastDismiss = vi.fn((..._args: unknown[]) => {});
vi.mock("@/lib/notify", () => ({
  toast: Object.assign(vi.fn(), {
    info: toastInfo,
    error: toastError,
    success: vi.fn(),
    warning: vi.fn(),
    dismiss: toastDismiss,
  }),
}));

const { ModelMetricsDialog } = await import("@/components/dialogs/ModelMetricsDialog");
const { buildModelMetricsRow } = await import("@/lib/metrics/loadModelMetrics");
const { runSplitFiles } = await import("@/lib/metrics/evalOnVideo");
const { instanceScores, rankWorst } = await import("@/lib/metrics/evaluation");
const { useAppStore } = await import("@/stores/appStore");
const { useModelOverlayStore } = await import("@/stores/modelOverlayStore");
const { useEvalReturnStore } = await import("@/stores/evalReturnStore");
import type { ModelMetricsRow } from "@/lib/metrics/types";
import type { RunFileDeps } from "@/lib/metrics/evalOnVideo";

const FIXTURES = join(import.meta.dir, "../fixtures/metrics");
const NODES = ["nose", "chin", "rf paw", "lf paw", "rr paw", "lr paw", "tail base"];
const fs = {
  readTextFile: async (p: string) => readFileSync(p, "utf-8"),
  exists: async (p: string) => existsSync(p),
};
const slpReads: string[] = [];
const runFileDeps: RunFileDeps = {
  loadPath: async (p) => {
    slpReads.push(p);
    return loadSlp(new Uint8Array(readFileSync(p)), { openVideos: false });
  },
  loadFile: async () => {
    throw new Error("not used");
  },
  exists: async (p) => existsSync(p),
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

let projectVideo: Video;
beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  useModelOverlayStore.getState().clear();
  toastInfo.mockClear();
  toastError.mockClear();
  toastDismiss.mockClear();
  slpReads.length = 0;
  projectVideo = new Video({
    filename: "/proj/videos/20260226_04.MP4",
    backendMetadata: { shape: [17700, 2160, 3840, 3] },
    openBackend: false,
  });
  const labels = new Labels({ videos: [projectVideo], skeletons: [new Skeleton({ nodes: NODES, name: "mouse" })] });
  useAppStore.getState().setLabels(labels, "project.slp");
});
afterEach(() => cleanup());

function Harness({ rows }: { rows: ModelMetricsRow[] }) {
  const [open, setOpen] = useState(true);
  const byPath = new Map(rows.map((r) => [r.path, r]));
  return (
    <ModelMetricsDialog
      open={open}
      onOpenChange={setOpen}
      runDirs={rows.map((r) => r.path)}
      buildRow={async (p) => byPath.get(p)!}
      runFileDeps={runFileDeps}
    />
  );
}

function openTab(name: string) {
  const tab = screen.getByRole("tab", { name });
  fireEvent.pointerDown(tab, { button: 0 });
  fireEvent.mouseDown(tab, { button: 0 });
}

async function openEvaluation(dirs: string[]) {
  const rows = await Promise.all(dirs.map((d) => buildModelMetricsRow(join(FIXTURES, d), { fs, split: "train" })));
  render(<Harness rows={rows} />);
  for (const d of dirs) fireEvent.click(await screen.findByLabelText(`Evaluate ${d}`));
  fireEvent.click(screen.getByRole("button", { name: dirs.length > 1 ? `Compare ${dirs.length} Models…` : "Evaluate…" }));
  return rows;
}

describe("show an instance on the video", () => {
  it("opens the frame with the run's predictions, and comes back to the same tab", async () => {
    const [a] = await openEvaluation(["eval_model_a"]);
    openTab("Instances");
    const list = await screen.findByRole("list", { name: "Worst instances" });
    const worst = rankWorst(instanceScores(a.metrics, "distance"), "distance")[0];
    await act(async () => {
      fireEvent.click(within(list).getAllByRole("button")[0]);
    });

    await waitFor(() => expect(toastInfo).toHaveBeenCalled());
    const app = useAppStore.getState();
    expect(app.video).toBe(projectVideo);
    expect(app.frameIdx).toBe(worst.frameIdx);
    expect(screen.queryByRole("dialog")).toBeNull();

    const overlay = useModelOverlayStore.getState().models;
    expect(overlay).toHaveLength(1);
    expect(overlay[0]).toMatchObject({ source: runSplitFiles(a.path, "train").pr, video: projectVideo, visible: true });
    expect(overlay[0].frames.get(worst.frameIdx)).toBeTruthy();

    type ToastData = { id: string; duration: number; action: { label: string; onClick: () => void } };
    const [message, data] = toastInfo.mock.calls[0] as unknown as [string, ToastData];
    expect(message).toBe(`Frame ${worst.frameIdx} of 20260226_04.MP4, with ${a.runName}'s predictions.`);
    expect(data.action.label).toBe("Back to evaluation");
    // Predictions are drawn, so the panel holds the way back and the toast closes on its own.
    expect(data.duration).toBeUndefined();
    const back = useEvalReturnStore.getState().returnToEvaluation;
    expect(back).toBeTruthy();
    toastDismiss.mockClear();

    act(() => back!());
    const dialog = await screen.findByRole("dialog", { name: "Evaluate Model" });
    expect(within(dialog).getByRole("tab", { name: "Instances" }).getAttribute("aria-selected")).toBe("true");
    // Back in the window, the toast and the panel's button go.
    await waitFor(() => expect(toastDismiss).toHaveBeenCalledWith(data.id));
    expect(useEvalReturnStore.getState().returnToEvaluation).toBeNull();
  });

  it("opening a second frame replaces the toast rather than adding another", async () => {
    await openEvaluation(["eval_model_a"]);
    openTab("Instances");
    let list = await screen.findByRole("list", { name: "Worst instances" });
    await act(async () => {
      fireEvent.click(within(list).getAllByRole("button")[0]);
    });
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(1));
    const first = toastInfo.mock.calls[0][1] as { id: string; action: { onClick: () => void } };
    expect(typeof first.id).toBe("string");

    act(() => first.action.onClick());
    list = await screen.findByRole("list", { name: "Worst instances" });
    await act(async () => {
      fireEvent.click(within(list).getAllByRole("button")[1]);
    });
    await waitFor(() => expect(toastInfo).toHaveBeenCalledTimes(2));
    expect((toastInfo.mock.calls[1][1] as { id: string }).id).toBe(first.id);
  });

  it("shows coverage per model and opens a frame a model got wrong", async () => {
    await openEvaluation(["eval_model_a", "eval_model_b"]);
    openTab("Coverage");
    const dialog = screen.getByRole("dialog", { name: "Compare 2 Models" });
    expect(await within(dialog).findByText("7 missing")).toBeInTheDocument();
    expect(await within(dialog).findByText("every labeled animal predicted, none extra")).toBeInTheDocument();

    const list = within(dialog).getByRole("list", { name: /Frames .* got wrong/ });
    const first = within(list).getAllByRole("button")[0];
    const frame = Number(/^frame (\d+)$/.exec(first.querySelector("span")?.textContent ?? "")![1]);
    await act(async () => {
      fireEvent.click(first);
    });
    await waitFor(() => expect(toastInfo).toHaveBeenCalled());
    expect(useAppStore.getState().frameIdx).toBe(frame);
  });

  it("reads each run's files once, however often the Coverage tab is opened", async () => {
    await openEvaluation(["eval_model_a", "eval_model_b"]);
    openTab("Coverage");
    const dialog = screen.getByRole("dialog", { name: "Compare 2 Models" });
    expect(await within(dialog).findByText("7 missing")).toBeInTheDocument();
    await waitFor(() => expect(slpReads).toHaveLength(4));

    openTab("Overview");
    expect(within(dialog).queryByText("7 missing")).toBeNull();
    openTab("Coverage");
    // Shown straight away, from what was read the first time.
    expect(within(dialog).getByText("7 missing")).toBeInTheDocument();
    expect(within(dialog).queryByText("Reading the run's files…")).toBeNull();
    await act(async () => {});
    expect(slpReads).toHaveLength(4);
  });

  it("comparing models, an instance opens with every model's predictions drawn", async () => {
    const [a, b] = await openEvaluation(["eval_model_a", "eval_model_b"]);
    // Hidden from an earlier look: opening the frame shows it again.
    useModelOverlayStore.getState().toggleHideModels();
    openTab("Instances");
    const list = await screen.findByRole("list", { name: "Worst instances" });
    await act(async () => {
      fireEvent.click(within(list).getAllByRole("button")[0]);
    });
    await waitFor(() => expect(toastInfo).toHaveBeenCalled());

    const overlay = useModelOverlayStore.getState();
    const sources = overlay.models.map((m) => m.source).sort();
    expect(sources).toEqual([runSplitFiles(a.path, "train").pr, runSplitFiles(b.path, "train").pr].sort());
    expect(overlay.models.every((m) => m.visible && m.video === projectVideo)).toBe(true);
    expect(overlay.hideModels).toBe(false);
    const [message] = toastInfo.mock.calls[0] as unknown as [string];
    expect(message).toContain(`${a.runName}'s`);
    expect(message).toContain(`${b.runName}'s`);
  });

  it("with nothing drawn, the toast stays until used (the panel isn't shown)", async () => {
    useAppStore
      .getState()
      .setLabels(new Labels({ videos: [new Video({ filename: "/other.mp4", openBackend: false })] }), "x.slp");
    await openEvaluation(["eval_model_a"]);
    openTab("Instances");
    const list = await screen.findByRole("list", { name: "Worst instances" });
    await act(async () => {
      fireEvent.click(within(list).getAllByRole("button")[0]);
    });
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    const [, data] = toastError.mock.calls[0] as unknown as [string, { duration?: number; action: { label: string } }];
    expect(data.duration).toBe(Infinity);
    expect(data.action.label).toBe("Back to evaluation");
  });

  it("Confidence shows each run's scores, reusing the files Coverage read", async () => {
    await openEvaluation(["eval_model_a", "eval_model_b"]);
    openTab("Coverage");
    const dialog = screen.getByRole("dialog", { name: "Compare 2 Models" });
    expect(await within(dialog).findByText("7 missing")).toBeInTheDocument();
    await waitFor(() => expect(slpReads).toHaveLength(4));

    openTab("Confidence");
    // Model A's labels_pr differs from what its metrics scored on 12 rows: those stay unlinked.
    expect(await within(dialog).findByText(/61 of 73 matched instances linked/)).toBeInTheDocument();
    expect(within(dialog).getByText(/73 of 73 matched instances linked/)).toBeInTheDocument();
    for (const name of [
      "Point score distribution",
      "Mean point score by node",
      "Node error by point score",
      "Points kept by a score cutoff",
    ]) {
      expect(within(dialog).getByRole("img", { name })).toBeInTheDocument();
    }
    await act(async () => {});
    expect(slpReads).toHaveLength(4);
  });

  it("explains when the project has no matching video", async () => {
    useAppStore
      .getState()
      .setLabels(new Labels({ videos: [new Video({ filename: "/other.mp4", openBackend: false })] }), "x.slp");
    await openEvaluation(["eval_model_a"]);
    openTab("Instances");
    const list = await screen.findByRole("list", { name: "Worst instances" });
    await act(async () => {
      fireEvent.click(within(list).getAllByRole("button")[0]);
    });
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError).toHaveBeenCalledWith("This project has no video matching 20260226_04.MP4.", expect.anything());
    expect(useModelOverlayStore.getState().models).toHaveLength(0);
  });
});
