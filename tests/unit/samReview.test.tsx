/**
 * Reviewing SAM's masks in the AI labeling panel's Segmentation mode: which
 * frames have SAM masks, ticks (unsure ones start unticked), Accept & next /
 * Reject & next as one undo step per frame, the A / X keys, and the panel:
 * queued boxes, Segment, the running batch and the review cards.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import {
  Labels,
  LabeledFrame,
  Skeleton,
  Video,
  UserBoundingBox,
  PredictedSegmentationMask,
  UserSegmentationMask,
  encodeRle,
} from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands/CommandContext";
import { useAppStore } from "@/stores/appStore";
import { classifyDirty } from "@/lib/autosaveDirty";
import { AI_LABELING_PANEL_ID } from "@/lib/aiReview";
import {
  SAM_UNSURE,
  decideSamFrameAndNext,
  handleSamReviewKey,
  isPicked,
  neighbourSamFrame,
  samMasksOn,
  samReviewFrames,
  useSamReviewStore,
} from "@/lib/sam/samReview";
import { enqueueSamBox, resetSamQueue, samQueueIdle, setSamBackend, type SamRequest } from "@/lib/sam/samQueue";
import { SegmentationLabeling, boxesOnFrames } from "@/components/panels/AiSegmentationMode";
import { AI_LABELING_MODES } from "@/components/panels/AiLabelingPanel";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

const H = 40;
const W = 50;

function square(x1: number, y1: number, x2: number, y2: number): Uint8Array {
  const r = new Uint8Array(H * W);
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) r[y * W + x] = 1;
  return r;
}

const sam = (score: number, category = "mouse", name = "") =>
  new PredictedSegmentationMask({ rleCounts: encodeRle(square(0, 0, 10, 10), H, W), height: H, width: W, score, category, name, source: "sam3" });

function setup() {
  const sk = new Skeleton({ nodes: ["a"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [30, H, W, 3] }, openBackend: false });
  const f2 = new LabeledFrame({ video, frameIdx: 2 });
  const f9 = new LabeledFrame({ video, frameIdx: 9 });
  const f5 = new LabeledFrame({ video, frameIdx: 5 });
  // Frame 2: a sure and an unsure SAM mask, a model's (non-SAM) prediction, and a user mask "mouse 1".
  const model = new PredictedSegmentationMask({ rleCounts: encodeRle(square(0, 0, 4, 4), H, W), height: H, width: W, score: 0.5, source: "seg-model" });
  const user = UserSegmentationMask.fromArray(square(30, 30, 35, 35), H, W, { category: "mouse", name: "mouse 1" });
  f2.masks.push(sam(0.95), model, sam(SAM_UNSURE - 0.1), user);
  f9.masks.push(sam(0.9));
  const labels = new Labels({ labeledFrames: [f9, f2, f5], skeletons: [sk], videos: [video] });
  const st = useAppStore.getState();
  st.setLabels(labels, "t.slp");
  st.setVideo(video);
  st.setFrameIdx(2);
  st.setLabeledFrame(f2);
  return { labels, video, f2, f9, f5 };
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  useSamReviewStore.setState({ picks: new Map() });
  commandContext.reset();
  resetSamQueue();
});
afterEach(() => cleanup());

describe("SAM mask review", () => {
  it("finds the frames with SAM masks, in order, and steps between them", () => {
    const { labels, video, f2 } = setup();
    expect(samMasksOn(f2)).toEqual([0, 2]); // not the model's prediction or the user mask
    expect(samReviewFrames(labels).map((s) => s.frameIdx)).toEqual([2, 9]);
    expect(neighbourSamFrame(labels, { video, frameIdx: 2 }, 1)?.frameIdx).toBe(9);
    expect(neighbourSamFrame(labels, { video, frameIdx: 9 }, 1)?.frameIdx).toBe(2); // wraps
    expect(neighbourSamFrame(labels, null, -1)?.frameIdx).toBe(9);
  });

  it("starts unsure masks unticked", () => {
    const { f2 } = setup();
    expect(isPicked(f2.masks[0] as PredictedSegmentationMask)).toBe(true);
    expect(isPicked(f2.masks[2] as PredictedSegmentationMask)).toBe(false);
    useSamReviewStore.getState().setPicked(f2.masks[2], true);
    expect(isPicked(f2.masks[2] as PredictedSegmentationMask)).toBe(true);
  });

  it("Accept & next keeps the ticked masks as named user masks, deletes the rest, as one undo step", async () => {
    const { f2 } = setup();
    expect(await decideSamFrameAndNext("accept")).toBe(true);
    // The sure SAM mask is now "mouse 2" (after the user's "mouse 1"); the unsure one is gone.
    expect(f2.masks.map((m) => [m.constructor.name, m.name, m.source])).toEqual([
      ["UserSegmentationMask", "mouse 2", "sam3"],
      ["PredictedSegmentationMask", "", "seg-model"],
      ["UserSegmentationMask", "mouse 1", ""],
    ]);
    expect(useAppStore.getState().frameIdx).toBe(9); // on to the next frame with SAM masks
    expect(classifyDirty(commandContext.takeSnapshot("ReviewSamMasks")).kind).toBe("frames");
    expect(commandContext.undo()).toBe(true);
    expect(samMasksOn(f2)).toEqual([0, 2]);
  });

  it("Reject & next deletes the frame's SAM masks only", async () => {
    const { f2 } = setup();
    await decideSamFrameAndNext("reject");
    expect(f2.masks.map((m) => m.source)).toEqual(["seg-model", ""]);
  });

  it("A / X act only while the AI labeling panel is open on a frame with SAM masks", () => {
    const { f2, f5 } = setup();
    expect(handleSamReviewKey("accept")).toBe(false);
    useAppStore.setState({ sidebarOpenPanels: [AI_LABELING_PANEL_ID] });
    useAppStore.getState().setLabeledFrame(f5);
    expect(handleSamReviewKey("accept")).toBe(false);
    useAppStore.getState().setLabeledFrame(f2);
    expect(handleSamReviewKey("reject")).toBe(true);
  });
});

describe("Segmentation mode of the AI labeling panel", () => {
  it("is one of the panel's modes", () => {
    expect(AI_LABELING_MODES.map((m) => m.id)).toEqual(["pose", "segmentation", "boxes"]);
    expect(boxesOnFrames(1, 1)).toBe("1 box on 1 frame");
    expect(boxesOnFrames(12, 5)).toBe("12 boxes on 5 frames");
  });

  it("shows queued boxes and sends them with Segment; then reviews the masks", async () => {
    const { video, f2, f5 } = setup();
    const sent: SamRequest[][] = [];
    setSamBackend({
      label: "stand-in",
      needsImage: false,
      async run(requests, onResult) {
        sent.push([...requests]);
        requests.forEach((r, i) =>
          onResult(i, { mask: square(r.extent[0], r.extent[1], r.extent[2], r.extent[3]), height: H, width: W, score: 0.93, offset: [0, 0] }),
        );
      },
    });
    const box = new UserBoundingBox({ x1: 12, y1: 12, x2: 22, y2: 20, category: "mouse" });
    f5.bboxes.push(box);
    render(<SegmentationLabeling />);
    expect(screen.getByTestId("sam-backend").textContent).toContain("this app");
    act(() => {
      enqueueSamBox(box, { video, frameIdx: 5, frameKey: "5", image: null, offset: [0, 0] });
    });
    expect(screen.getByTestId("sam-queued").textContent).toContain("1 box on 1 frame queued");
    await act(async () => {
      fireEvent.click(screen.getByTestId("sam-segment"));
      await samQueueIdle();
    });
    expect(sent).toHaveLength(1);
    expect(f5.masks).toHaveLength(1);
    expect(f5.masks[0].name).toBe("mouse 1");

    // On frame 2: two SAM masks to review, the unsure one unticked.
    expect(screen.getAllByTestId("sam-mask")).toHaveLength(2);
    const boxes = screen.getAllByRole("checkbox", { name: /Keep mask/ }) as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    await act(async () => {
      fireEvent.click(screen.getByTestId("sam-accept-next"));
    });
    expect(samMasksOn(f2)).toEqual([]);
  });
});
