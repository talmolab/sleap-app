/**
 * The Segmentation mode's queue table and its helpers: each queued box listed
 * by frame, taken out with ✕, reached by clicking its row; adding boxes that
 * already exist (the selected one, this frame's, every frame's) without sending
 * one twice; one category for new boxes and masks; review cards with category,
 * name and Edit; a SAM mask corrected with the brush staying in review; and the
 * Boxes list's SAM column.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import {
  Labels,
  LabeledFrame,
  Skeleton,
  Video,
  UserBoundingBox,
  PredictedBoundingBox,
  PredictedSegmentationMask,
  UserSegmentationMask,
  encodeRle,
} from "@talmolab/sleap-io.js";
import { commandContext } from "@/commands/CommandContext";
import { PaintMask } from "@/commands/maskCommands";
import { useAppStore } from "@/stores/appStore";
import {
  enqueueSamBox,
  removeFromSamQueue,
  resetSamQueue,
  runSamQueue,
  samQueueIdle,
  setSamBackend,
  useSamQueueStore,
  wasSegmented,
  type SamRequest,
} from "@/lib/sam/samQueue";
import { addableBoxesOnAllFrames, addableBoxesOnFrame, queueBoxesOnAllFrames, queueBoxesOnFrame } from "@/lib/sam/segmentBox";
import { isSamMaskEdited } from "@/lib/sam/samEdits";
import { isPicked, samMasksOn, useSamReviewStore } from "@/lib/sam/samReview";
import { SegmentationLabeling } from "@/components/panels/AiSegmentationMode";
import { BboxList } from "@/components/panels/BboxList";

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

/** A backend that reads frames itself (like sleap-nn) and fills each box; `answer` releases a batch. */
function sleapNnLike() {
  const sent: SamRequest[][] = [];
  setSamBackend({
    label: "stand-in",
    needsImage: false,
    async run(requests, onResult) {
      sent.push([...requests]);
      requests.forEach((r, i) => onResult(i, { mask: square(...(r.extent.map(Math.round) as [number, number, number, number])), height: H, width: W, score: 0.9, offset: [0, 0] }));
    },
  });
  return sent;
}

function setup() {
  const sk = new Skeleton({ nodes: ["a"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [30, H, W, 3] }, openBackend: false });
  const drawn = new UserBoundingBox({ x1: 2, y1: 2, x2: 12, y2: 10, category: "mouse" });
  const detected = new PredictedBoundingBox({ x1: 20, y1: 5, x2: 30, y2: 15, score: 0.8 });
  const later = new UserBoundingBox({ x1: 5, y1: 5, x2: 15, y2: 15 });
  const f0 = new LabeledFrame({ video, frameIdx: 0 });
  const f7 = new LabeledFrame({ video, frameIdx: 7 });
  f0.bboxes.push(drawn, detected);
  f7.bboxes.push(later);
  const labels = new Labels({ labeledFrames: [f0, f7], skeletons: [sk], videos: [video] });
  const st = useAppStore.getState();
  st.setLabels(labels, "t.slp");
  st.setVideo(video);
  st.setFrameIdx(0);
  st.setLabeledFrame(f0);
  return { labels, video, f0, f7, drawn, detected, later };
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  useSamReviewStore.setState({ picks: new Map() });
  commandContext.reset();
  resetSamQueue();
});
afterEach(() => cleanup());

describe("adding boxes that already exist", () => {
  it("offers this frame's and every frame's boxes, drawn or predicted, skipping queued and segmented ones", async () => {
    const { video, drawn, detected, later } = setup();
    sleapNnLike();
    expect(addableBoxesOnFrame()).toEqual([drawn, detected]);
    expect(addableBoxesOnAllFrames().map((x) => x.box)).toEqual([drawn, detected, later]);

    expect(queueBoxesOnFrame()).toBe(2);
    expect(addableBoxesOnFrame()).toEqual([]);
    expect(queueBoxesOnAllFrames()).toBe(1); // only the one not queued yet
    expect(useSamQueueStore.getState().items.map((i) => [i.frameIdx, i.state])).toEqual([
      [0, "queued"],
      [0, "queued"],
      [7, "queued"],
    ]);

    runSamQueue();
    await samQueueIdle();
    expect([drawn, detected, later].every(wasSegmented)).toBe(true);
    // Segmented boxes aren't offered again.
    expect(addableBoxesOnAllFrames()).toEqual([]);
    enqueueSamBox(drawn, { video, frameIdx: 0, frameKey: "0", image: null, offset: [0, 0] }); // explicitly, it can be
    expect(useSamQueueStore.getState().queued.has(drawn)).toBe(true);
  });

  it("every frame needs a backend that reads frames itself", () => {
    setup();
    setSamBackend({ label: "webgpu-like", needsImage: true, run: async () => {} });
    expect(addableBoxesOnAllFrames()).toEqual([]);
  });

  it("✕ takes a queued box out of the queue; the box stays", () => {
    const { f0, drawn } = setup();
    sleapNnLike();
    queueBoxesOnFrame();
    expect(removeFromSamQueue(drawn)).toBe(true);
    expect(useSamQueueStore.getState().queued.has(drawn)).toBe(false);
    expect(f0.bboxes).toContain(drawn);
    expect(removeFromSamQueue(drawn)).toBe(false);
  });
});

describe("correcting a SAM mask", () => {
  const sam = () =>
    new PredictedSegmentationMask({ rleCounts: encodeRle(square(0, 0, 10, 10), H, W), height: H, width: W, score: 0.6, source: "sam3", category: "mouse", name: "mouse 1" });

  it("the brush keeps a SAM mask in review, marked edited and ticked; a model's prediction still becomes a user mask", async () => {
    const { f0 } = setup();
    const m = sam();
    const model = new PredictedSegmentationMask({ rleCounts: encodeRle(square(30, 30, 40, 40), H, W), height: H, width: W, score: 0.6, source: "seg-model" });
    f0.masks.push(m, model);
    expect(isPicked(m)).toBe(false); // unsure (0.6)
    await commandContext.execute(PaintMask, { points: [[12, 5]], radius: 3, op: "add", index: 0 });
    expect(f0.masks[0]).toBe(m);
    expect(f0.masks[0]).toBeInstanceOf(PredictedSegmentationMask);
    expect(isSamMaskEdited(m)).toBe(true);
    expect(isPicked(m)).toBe(true); // corrected: kept on Accept & next
    expect(samMasksOn(f0)).toEqual([0]);
    expect(m.area).toBeGreaterThan(100);

    await commandContext.execute(PaintMask, { points: [[35, 35]], radius: 2, op: "cut", index: 1 });
    expect(f0.masks[1]).toBeInstanceOf(UserSegmentationMask);

    // Undo puts the SAM mask's raster back.
    commandContext.undo();
    commandContext.undo();
    expect(f0.masks[0].area).toBe(100);
  });
});

describe("Segmentation panel", () => {
  it("one category picker sets both the box tool's and the brush's category", () => {
    setup();
    sleapNnLike();
    render(<SegmentationLabeling />);
    const pick = screen.getByLabelText("Category for new boxes and masks") as HTMLSelectElement;
    fireEvent.change(pick, { target: { value: "mouse" } });
    expect(useAppStore.getState().defaultBboxCategory).toBe("mouse");
    expect(useAppStore.getState().maskCategory).toBe("mouse");
  });

  it("lists queued boxes by frame; a row selects its box; ✕ takes it out; Add buttons add existing boxes", () => {
    const { video, drawn, later } = setup();
    sleapNnLike();
    render(<SegmentationLabeling />);
    expect(screen.queryByTestId("sam-queue")).toBeNull();
    act(() => {
      fireEvent.click(screen.getByText(/Boxes on this frame \(2\)/));
    });
    act(() => {
      fireEvent.click(screen.getByText(/All frames \(1\)/));
    });
    const rows = screen.getAllByTestId("sam-queue-row");
    expect(rows.map((r) => r.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      expect.stringMatching(/^0.*10×8.*queued$/),
      expect.stringMatching(/^—?.*10×10.*queued$/),
      expect.stringMatching(/^7.*10×10.*queued$/),
    ]);
    act(() => {
      fireEvent.click(rows[2]);
    });
    expect(useAppStore.getState().frameIdx).toBe(7);
    expect(useAppStore.getState().video).toBe(video);
    expect(useAppStore.getState().bboxToSelect).toBe(later);
    act(() => {
      // Frame 0 has two queued boxes; the first row is the drawn one.
      fireEvent.click(screen.getAllByLabelText("Take the box on frame 0 out of the queue", { selector: "button" })[0]);
    });
    expect(useSamQueueStore.getState().queued.has(drawn)).toBe(false);
    expect(screen.getByTestId("sam-queued").textContent).toContain("2 boxes on 2 frames queued");
  });

  it("review cards rename, recategorize and Edit (the brush on that mask)", () => {
    const { f0 } = setup();
    sleapNnLike();
    f0.masks.push(
      new PredictedSegmentationMask({ rleCounts: encodeRle(square(0, 0, 10, 10), H, W), height: H, width: W, score: 0.9, source: "sam3", category: "mouse", name: "mouse 1" }),
    );
    render(<SegmentationLabeling />);
    act(() => {
      fireEvent.change(screen.getByLabelText("Mask 1 category"), { target: { value: "" } });
    });
    // An automatic name follows its category.
    act(() => {
      fireEvent.change(screen.getByLabelText("Mask 1 category"), { target: { value: "mouse" } });
    });
    expect(f0.masks[0].category).toBe("mouse");
    const name = screen.getByLabelText("Mask 1 name") as HTMLInputElement;
    act(() => {
      fireEvent.change(name, { target: { value: "big mouse" } });
      fireEvent.blur(name);
    });
    expect(f0.masks[0].name).toBe("big mouse");
    act(() => {
      fireEvent.click(screen.getByLabelText("Edit mask 1"));
    });
    expect(useAppStore.getState().selectedMaskIdx).toBe(0);
    expect(useAppStore.getState().maskPaintTool).toBe("brush");
  });
});

describe("Boxes list SAM column", () => {
  it("adds a box to SAM's queue, then says queued", () => {
    const { f0, drawn } = setup();
    sleapNnLike();
    render(<BboxList labeledFrame={f0} />);
    act(() => {
      fireEvent.click(screen.getByLabelText("Add box 1 to SAM's queue"));
    });
    expect(useSamQueueStore.getState().queued.has(drawn)).toBe(true);
    expect(screen.getByText("queued")).toBeTruthy();
  });
});
