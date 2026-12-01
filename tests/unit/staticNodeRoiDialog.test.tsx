/**
 * Static Node to ROI dialog: lists 1-node skeletons with their spread,
 * pre-ticks the still ones, and converts the ticked rows.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { Instance, Labels, LabeledFrame, Skeleton, Video } from "@talmolab/sleap-io.js";
import { StaticNodeRoiDialog } from "@/components/dialogs/StaticNodeRoiDialog";
import { useAppStore } from "@/stores/appStore";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

afterEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
});

function setup() {
  const video = new Video({ filename: "/v/rig.mp4", backendMetadata: { shape: [10, 480, 640, 3] }, openBackend: false });
  const spout = new Skeleton({ nodes: ["tip"], name: "spout" });
  const lever = new Skeleton({ nodes: ["end"], name: "lever" });
  const frames = Array.from({ length: 6 }, (_, f) =>
    new LabeledFrame({
      video,
      frameIdx: f,
      instances: [Instance.fromArray([[100, 50]], spout), Instance.fromArray([[f * 40, 50]], lever)],
    }),
  );
  const labels = new Labels({ labeledFrames: frames, videos: [video], skeletons: [spout, lever] });
  const st = useAppStore.getState();
  st.setLabels(labels, "t.slp");
  st.setVideo(video);
  st.setFrameIdx(0);
  st.set("staticNodeRoiOpen", true);
  return { labels, spout };
}

describe("StaticNodeRoiDialog", () => {
  it("pre-ticks the still skeleton only and converts it, removing its instances", async () => {
    const { labels, spout } = setup();
    render(<StaticNodeRoiDialog />);
    const spoutBox = screen.getByLabelText("Convert spout on rig.mp4") as HTMLInputElement;
    const leverBox = screen.getByLabelText("Convert lever on rig.mp4") as HTMLInputElement;
    expect(spoutBox.checked).toBe(true);
    expect(leverBox.checked).toBe(false);
    expect(screen.getByText("barely moves")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add 1 static ROI" }));
    await waitFor(() => expect(labels.staticRois).toHaveLength(1));
    expect(labels.staticRois[0].name).toBe("spout");
    expect(labels.labeledFrames.flatMap((lf) => lf.instances).some((i) => i.skeleton === spout)).toBe(false);
    expect(useAppStore.getState().staticNodeRoiOpen).toBe(false);
  });
});
