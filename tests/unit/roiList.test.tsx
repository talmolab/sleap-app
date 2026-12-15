/**
 * The ROI list in the Instances panel (#155): the video's static ROIs and the
 * frame's own, with labelroi's swatch / name / shape / delete and its
 * measurements, the polygon tool's options, hover / select, and ROI → mask.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { Labels, LabeledFrame, Instance, Video, Skeleton, UserROI, PredictedROI } from "@talmolab/sleap-io.js";
import { RoiList, roiToolHint } from "@/components/panels/RoiList";
import { togglePolygonTool } from "@/lib/polygonTools";
import { useAppStore } from "@/stores/appStore";
import { lineGeometry, polygonGeometry } from "@/lib/roiGeometry";
import { addCategory } from "@/lib/maskInstances";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

afterEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
});

function setup() {
  const sk = new Skeleton({ nodes: ["a"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, 40, 50, 3] }, openBackend: false });
  const inst = Instance.fromArray([[10, 10]], sk);
  const arena = new UserROI({
    geometry: polygonGeometry([[0, 0], [20, 0], [20, 10], [0, 10]]),
    name: "arena",
    video,
  });
  const path = new PredictedROI({ geometry: lineGeometry([[0, 0], [3, 4]]), score: 0.42, name: "path" });
  const feeder = new UserROI({ geometry: polygonGeometry([[1, 1], [5, 1], [5, 5], [1, 5]]), name: "feeder" });
  const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst], rois: [path, feeder] });
  const labels = new Labels({ labeledFrames: [lf], skeletons: [sk], videos: [video], rois: [arena] });
  const store = useAppStore.getState();
  store.setLabels(labels, "t.slp");
  store.setVideo(video);
  store.setFrameIdx(0);
  store.setLabeledFrame(lf);
  store.set("displayedFrameSize", [50, 40]);
  return { labels, lf, inst };
}

describe("RoiList", () => {
  it("is hidden with no ROIs unless the ROI tool is on, then shows its options and hint", () => {
    const { container } = render(<RoiList labeledFrame={null} />);
    expect(container.textContent).toBe("");
    cleanup();
    // The mask polygon (L) is a polygon tool too, but not the ROI list's.
    togglePolygonTool("mask");
    expect(render(<RoiList labeledFrame={null} />).container.textContent).toBe("");
    cleanup();
    togglePolygonTool("roi");
    expect(useAppStore.getState().polygonToolMode).toBe(true);
    expect(useAppStore.getState().polygonDrawsMasks).toBe(false);
    render(<RoiList labeledFrame={null} />);
    expect(screen.getByText("ROIs (0)")).toBeTruthy();
    expect(screen.getByText(roiToolHint("polygon", true))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Polyline/ }));
    fireEvent.click(screen.getByRole("button", { name: "This frame" }));
    expect(useAppStore.getState().roiShape).toBe("polyline");
    expect(useAppStore.getState().roiWholeVideo).toBe(false);
    expect(screen.getByText(roiToolHint("polyline", false))).toBeTruthy();
  });

  it("lists the static ROI then the frame's, with shape, scope, type and labelroi's measurements", () => {
    const { lf } = setup();
    useAppStore.getState().set("roiSwatches", { s0: [255, 0, 0] });
    render(<RoiList labeledFrame={lf} />);
    expect(screen.getByText("ROIs (3)")).toBeTruthy();
    for (const h of ["Name", "Shape", "On", "Area", "Perimeter", "Vertices"]) {
      expect(screen.getByRole("columnheader", { name: h })).toBeTruthy();
    }
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows.map((r) => (r.querySelector("input") as HTMLInputElement).value)).toEqual(["arena", "path", "feeder"]);
    expect(rows[0].textContent).toContain("video");
    expect(rows[0].textContent).toContain("200"); // area
    expect(rows[0].textContent).toContain("60"); // perimeter
    expect(rows[1].textContent).toContain("polyline");
    expect(rows[1].textContent).toContain("pred 0.42");
    expect(rows[2].textContent).toContain("frame");
    expect((screen.getByTestId("roi-swatch-s0") as HTMLElement).style.background).toContain("255, 0, 0");
    // A polyline encloses no area: no mask from it.
    expect((screen.getByLabelText("Make ROI 2 a mask") as HTMLButtonElement).disabled).toBe(true);
  });

  it("hover highlights, click selects and deselects", () => {
    const { lf } = setup();
    render(<RoiList labeledFrame={lf} />);
    const row = screen.getAllByRole("row")[3];
    fireEvent.mouseEnter(row);
    expect(useAppStore.getState().hoveredRoiKey).toBe("f1");
    fireEvent.click(row);
    expect(useAppStore.getState().selectedRoiKey).toBe("f1");
    fireEvent.click(row);
    expect(useAppStore.getState().selectedRoiKey).toBeNull();
  });

  it("shows only the Draw toggle while the ROI tool is off; its options only while it's on", () => {
    const { lf } = setup();
    render(<RoiList labeledFrame={lf} />);
    const draw = screen.getByRole("button", { name: /Draw/ });
    expect(draw.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("group", { name: "Shape the ROI tool draws" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Where new ROIs go" })).toBeNull();
    fireEvent.click(draw);
    expect(useAppStore.getState().polygonToolMode).toBe(true);
    expect(screen.getByRole("button", { name: /Drawing/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("group", { name: "Shape the ROI tool draws" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Where new ROIs go" })).toBeTruthy();
  });

  it("picks an ROI's category from the project's list, as masks do", () => {
    const { labels, lf } = setup();
    addCategory(labels, "spout");
    render(<RoiList labeledFrame={lf} />);
    const pick = screen.getByLabelText("ROI 1 category") as HTMLSelectElement;
    expect(pick.tagName).toBe("SELECT");
    expect([...pick.options].map((o) => o.text)).toEqual(["no category", "spout", "+ New category…"]);
    fireEvent.change(pick, { target: { value: "spout" } });
    expect(labels.staticRois[0].category).toBe("spout");
  });

  it("renames, accepts, deletes and converts to a mask", () => {
    const { labels, lf } = setup();
    render(<RoiList labeledFrame={lf} />);
    const name = screen.getByLabelText("ROI 1 name") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "open field" } });
    fireEvent.blur(name);
    expect(labels.staticRois[0].name).toBe("open field");
    fireEvent.click(screen.getByLabelText("Accept ROI 2"));
    expect(lf.rois[0]).toBeInstanceOf(UserROI);
    fireEvent.click(screen.getByLabelText("Make ROI 3 a mask"));
    expect(lf.rois).toHaveLength(1);
    expect(lf.masks).toHaveLength(1);
    expect(lf.masks[0].name).toBe("feeder");
    fireEvent.click(screen.getByLabelText("Delete ROI 1"));
    expect(labels.staticRois).toHaveLength(0);
  });
});
