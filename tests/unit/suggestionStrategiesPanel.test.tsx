/**
 * Render tests for the Suggestions panel's generation-method UI (#162, Task 2).
 *
 * These prove the PANEL WIRING: each new generation method is reachable and
 * exposes its parameters, and clicking Generate dispatches the right method +
 * params into generateSuggestionFrames(...) and applies the result to the
 * store (labels.suggestions, with REPLACE semantics). Algorithm correctness is
 * covered by tests/unit/suggestionStrategies.test.ts — here the assertions are
 * on store state after Generate and on which param inputs render per method.
 *
 * Fixtures use REAL Labels/Video/Skeleton/PredictedInstance from
 * @talmolab/sleap-io.js with backend-less videos (explicit .shape); no decode.
 *
 * HAPPY-DOM LIMITATION — Radix <Select>: opening the Radix Select popover is
 * unreliable under happy-dom (it depends on pointer-capture / layout APIs and
 * a position:popper portal that happy-dom does not mount deterministically), so
 * we do NOT drive the method <Select> to switch methods. Instead the panel
 * exposes a tiny `initialMethod` test seam (defaulted to "stride" in
 * production) so a test can mount directly into a non-default method. The
 * Target <Select> is best-effort-driven once with pointer-capture polyfills and
 * gracefully falls back to the All-videos default assertion if the popover does
 * not open (the task explicitly permits this fallback). No timing hacks.
 */

import { describe, it, expect, beforeEach, beforeAll, vi } from "../bun-test";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
} from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import {
  Labels,
  Instance,
  LabeledFrame,
  PredictedInstance,
  Skeleton,
  Video,
} from "@talmolab/sleap-io.js";
import type { SuggestionFrame } from "@/types";

// Toast is fire-and-forget here; stub it so Generate doesn't depend on sonner.
vi.mock("@/lib/notify", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

beforeAll(() => {
  // Radix Select/Slider read ResizeObserver at mount under happy-dom.
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  // Pointer-capture / scroll APIs Radix calls when opening; happy-dom lacks
  // them. Polyfilling lets the best-effort Target-select open succeed when it
  // can (we still tolerate it not opening).
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture ??= () => false;
  proto.setPointerCapture ??= () => {};
  proto.releasePointerCapture ??= () => {};
  proto.scrollIntoView ??= () => {};
});

/** Reset the store + unmount any prior render between tests. */
function resetStore() {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
}

/** Backend-less video with an explicit shape (no file to open). */
function makeVideo(frames: number, name = "test.mp4"): Video {
  return new Video({
    filename: name,
    backendMetadata: { shape: [frames, 480, 640, 3] },
    openBackend: false,
  });
}

/** 2-node skeleton with one edge. */
function makeSkeleton(): Skeleton {
  const skel = new Skeleton({ nodes: ["a", "b"], name: "test" });
  skel.addEdge(skel.nodes[0], skel.nodes[1]);
  return skel;
}

/** A PredictedInstance with a frame-level score and visible points. */
function predictedInstance(
  skeleton: Skeleton,
  score: number,
): PredictedInstance {
  const inst = PredictedInstance.fromArray(
    [
      [1, 1],
      [2, 2],
    ],
    skeleton,
    score,
  );
  for (const p of inst.points) {
    p.visible = true;
    p.complete = true;
  }
  return inst;
}

/**
 * A PredictedInstance with an explicit INSTANCE score and a DIFFERENT per-point
 * score — so a test can tell which metric the Score column renders.
 */
function predictedInstanceScored(
  skeleton: Skeleton,
  instanceScore: number,
  pointScore: number,
): PredictedInstance {
  const inst = predictedInstance(skeleton, instanceScore);
  for (const p of inst.points) p.score = pointScore;
  return inst;
}

describe("SuggestionsPanel generation methods (#162)", () => {
  beforeEach(() => {
    resetStore();
  });

  it("exposes each new method (mounted via the test seam) with its params + human label", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );

    // Each method's distinctive param input(s) render, and the method trigger
    // shows the human label (proving the METHOD_LABELS mapping + Select value).
    const cases: Array<{
      method:
        | "frame_chunk"
        | "prediction_score"
        | "velocity"
        | "max_displacement";
      label: string;
      paramLabels: RegExp[];
    }> = [
      {
        method: "frame_chunk",
        label: "Frame chunk",
        paramLabels: [/frame chunk from/i, /frame chunk to/i],
      },
      {
        method: "prediction_score",
        label: "Prediction score",
        paramLabels: [/score limit/i, /instance limit lower/i],
      },
      {
        method: "velocity",
        label: "Velocity",
        paramLabels: [/velocity node/i, /velocity threshold/i],
      },
      {
        method: "max_displacement",
        label: "Max displacement",
        paramLabels: [/displacement threshold/i],
      },
    ];

    for (const c of cases) {
      cleanup();
      render(<SuggestionsPanel initialMethod={c.method} />);
      // The Select trigger displays the human label for the active method.
      expect(screen.getByLabelText(/generation method/i)).toHaveTextContent(
        c.label,
      );
      // The method's param inputs are present.
      for (const re of c.paramLabels) {
        expect(screen.getByLabelText(re)).toBeInTheDocument();
      }
    }
  });

  it("clamps the velocity threshold input to its [0, 1] domain", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    render(<SuggestionsPanel initialMethod="velocity" />);

    const input = screen.getByLabelText(
      /velocity threshold/i,
    ) as HTMLInputElement;
    // An out-of-range value (> 1) is clamped to the upper bound 1; the
    // controlled input reflects the clamped state.
    fireEvent.change(input, { target: { value: "5" } });
    expect(input.value).toBe("1");
    // A negative value is clamped to the lower bound 0.
    fireEvent.change(input, { target: { value: "-2" } });
    expect(input.value).toBe("0");
  });

  it("frame_chunk + Generate (default Add mode) appends the range to existing suggestions (#327)", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    // Pre-existing suggestion — the default "Add" mode keeps it.
    labels.suggestions = [{ video, frameIdx: 99 } as SuggestionFrame];
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    render(<SuggestionsPanel initialMethod="frame_chunk" />);

    // Narrow the (0-based, inclusive) chunk to a small deterministic window.
    fireEvent.change(screen.getByLabelText(/frame chunk from/i), {
      target: { value: "2" },
    });
    fireEvent.change(screen.getByLabelText(/frame chunk to/i), {
      target: { value: "5" },
    });

    fireEvent.click(screen.getByRole("button", { name: /generate suggestions/i }));

    // Default Add: existing [99] kept, then frames 2..5 appended.
    // Generation is async now (it yields to keep the progress bar live), so wait.
    await waitFor(() =>
      expect(
        (useAppStore.getState().labels?.suggestions ?? []).map((s) => s.frameIdx),
      ).toEqual([99, 2, 3, 4, 5]),
    );
    for (const s of useAppStore.getState().labels?.suggestions ?? [])
      expect(s.video).toBe(video);
  });

  it("frame_chunk + Generate in Replace mode swaps the list wholesale (#327)", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    labels.suggestions = [{ video, frameIdx: 99 } as SuggestionFrame];
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    render(<SuggestionsPanel initialMethod="frame_chunk" />);

    // From 0 is allowed: frames count from 0, like the status bar (#581).
    fireEvent.change(screen.getByLabelText(/frame chunk from/i), {
      target: { value: "0" },
    });
    fireEvent.change(screen.getByLabelText(/frame chunk to/i), {
      target: { value: "3" },
    });

    // Switch to Replace, then Generate: the prior [99] is discarded.
    fireEvent.click(screen.getByRole("button", { name: /^replace$/i }));
    fireEvent.click(screen.getByRole("button", { name: /generate suggestions/i }));

    await waitFor(() =>
      expect(
        (useAppStore.getState().labels?.suggestions ?? []).map((s) => s.frameIdx),
      ).toEqual([0, 1, 2, 3]),
    );
  });

  it("prediction_score + Generate selects only the qualifying predicted frames", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });

    // frame 0: two low-score predicted (qualified=2, in [1,2]) -> include
    const lf0 = new LabeledFrame({ video, frameIdx: 0 });
    lf0.instances.push(predictedInstance(skel, 1.0));
    lf0.instances.push(predictedInstance(skel, 2.0));
    // frame 5: three low-score predicted (qualified=3 > upper=2) -> exclude
    const lf5 = new LabeledFrame({ video, frameIdx: 5 });
    lf5.instances.push(predictedInstance(skel, 1.0));
    lf5.instances.push(predictedInstance(skel, 1.0));
    lf5.instances.push(predictedInstance(skel, 1.0));
    labels.labeledFrames.push(lf0, lf5);
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    render(<SuggestionsPanel initialMethod="prediction_score" />);

    fireEvent.click(screen.getByRole("button", { name: /generate suggestions/i }));

    // Defaults scoreLimit=3, lower=1, upper=2 -> only frame 0 qualifies.
    await waitFor(() =>
      expect(
        (useAppStore.getState().labels?.suggestions ?? []).map((s) => s.frameIdx),
      ).toEqual([0]),
    );
  });

  it("Mean Score column shows the mean instance score (not the min, not the point-mean)", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    // Two predicted instances — instance scores 0.40 and 0.90 (mean 0.65), every
    // point score 0.70. The "Mean Score" column must render the MEAN 0.65, NOT
    // the 0.40 min (that lives in the hover tooltip) and NOT the 0.70 point-mean.
    // (The tooltip is a Radix portal on hover — not asserted here per the
    // documented happy-dom Radix limitation; it's verified in desktop E2E.)
    const lf = new LabeledFrame({ video, frameIdx: 7 });
    lf.instances.push(predictedInstanceScored(skel, 0.4, 0.7));
    lf.instances.push(predictedInstanceScored(skel, 0.9, 0.7));
    labels.labeledFrames.push(lf);
    labels.suggestions = [{ video, frameIdx: 7 } as SuggestionFrame];
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    render(<SuggestionsPanel />);

    expect(screen.getByText("0.65")).toBeInTheDocument(); // the mean of 0.40 and 0.90
    expect(screen.queryByText("0.40")).not.toBeInTheDocument(); // min lives in the hover tooltip
    expect(screen.queryByText("0.70")).not.toBeInTheDocument(); // not the point-mean
  });

  it("Target = current video restricts to the active video (seam)", async () => {
    // Explicit current-video path via the seam (the default is now All videos, #324).
    const skel = makeSkeleton();
    const v1 = makeVideo(100, "v1.mp4");
    const v2 = makeVideo(100, "v2.mp4");
    const labels = new Labels({ videos: [v1, v2], skeletons: [skel] });
    labels.suggestions = [];
    useAppStore.getState().setLabels(labels, "test.slp");
    useAppStore.getState().setVideo(v1); // active video

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    render(<SuggestionsPanel initialTarget="current" />);

    fireEvent.click(screen.getByRole("button", { name: /generate suggestions/i }));

    // Default perVideo (20) strided over 100 frames, current video (v1) only.
    await waitFor(() =>
      expect((useAppStore.getState().labels?.suggestions ?? []).length).toBe(20),
    );
    expect(
      (useAppStore.getState().labels?.suggestions ?? []).every(
        (s) => s.video === v1,
      ),
    ).toBe(true);
  });

  it("Target defaults to All videos and spans every video (#324)", async () => {
    const skel = makeSkeleton();
    const v1 = makeVideo(100, "v1.mp4");
    const v2 = makeVideo(100, "v2.mp4");
    const labels = new Labels({ videos: [v1, v2], skeletons: [skel] });
    labels.suggestions = [];
    useAppStore.getState().setLabels(labels, "test.slp");
    useAppStore.getState().setVideo(v1); // active video (should be ignored for "all")

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    // Default Target is now All videos (#324) — no seam needed.
    render(<SuggestionsPanel />);

    fireEvent.click(screen.getByRole("button", { name: /generate suggestions/i }));

    // 20 strided frames per video, spanning both videos.
    await waitFor(() =>
      expect((useAppStore.getState().labels?.suggestions ?? []).length).toBe(40),
    );
    const result = useAppStore.getState().labels?.suggestions ?? [];
    expect(result.some((s) => s.video === v1)).toBe(true);
    expect(result.some((s) => s.video === v2)).toBe(true);
  });

  it("Tools › Add labeled frames merges user-labeled frames (not predicted-only) (#327)", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    // frame 10: a USER (non-predicted) instance -> user-labeled.
    const lfUser = new LabeledFrame({ video, frameIdx: 10 });
    lfUser.instances.push(
      Instance.fromArray(
        [
          [1, 1],
          [2, 2],
        ],
        skel,
      ),
    );
    // frame 20: predicted-only -> NOT user-labeled.
    const lfPred = new LabeledFrame({ video, frameIdx: 20 });
    lfPred.instances.push(predictedInstance(skel, 1.0));
    labels.labeledFrames.push(lfUser, lfPred);
    labels.suggestions = [];
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    render(<SuggestionsPanel />);

    fireEvent.click(screen.getByRole("button", { name: /add labeled frames/i }));

    // Only the user-labeled frame (10) is added; predicted-only (20) is not.
    const result = useAppStore.getState().labels?.suggestions ?? [];
    expect(result.map((s) => s.frameIdx)).toEqual([10]);
  });

  it("Tools › Remove unlabeled keeps only suggestions on user-labeled frames (#327)", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    const lfUser = new LabeledFrame({ video, frameIdx: 10 });
    lfUser.instances.push(
      Instance.fromArray(
        [
          [1, 1],
          [2, 2],
        ],
        skel,
      ),
    );
    labels.labeledFrames.push(lfUser);
    // Suggestions on a labeled frame (10) and an unlabeled one (20).
    labels.suggestions = [
      { video, frameIdx: 10 } as SuggestionFrame,
      { video, frameIdx: 20 } as SuggestionFrame,
    ];
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    render(<SuggestionsPanel />);

    fireEvent.click(screen.getByRole("button", { name: /remove unlabeled/i }));

    const result = useAppStore.getState().labels?.suggestions ?? [];
    expect(result.map((s) => s.frameIdx)).toEqual([10]);
  });

  it("shows the progress bar + Cancel while a non-decoding strategy scans", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    labels.suggestions = [];
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    render(<SuggestionsPanel initialMethod="stride" />);

    // Nothing generating -> no bar, and the primary action is Generate.
    expect(screen.queryByTestId("generation-progress")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: /generate suggestions/i }),
    );

    // The run yields before its first scan, so the bar (and Cancel in place of
    // Generate) is on screen as soon as the click handler returns.
    expect(screen.getByTestId("generation-progress")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^cancel$/i })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /generate suggestions/i }),
    ).not.toBeInTheDocument();

    // ...and it tears down once the run settles. Wait on the STORE, not the
    // DOM: the run's final state updates land when waitFor's act wrapper
    // closes, so a DOM-polling waitFor would spin forever waiting for a
    // re-render that only happens after it returns.
    await waitFor(() =>
      expect(useAppStore.getState().labels?.suggestions.length).toBe(20),
    );
    expect(screen.queryByTestId("generation-progress")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /generate suggestions/i }),
    ).toBeInTheDocument();
  });

  it("Cancel during a scan leaves the existing suggestions untouched", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    labels.suggestions = [{ video, frameIdx: 42 } as SuggestionFrame];
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    const { toast } = await import("@/lib/notify");
    render(<SuggestionsPanel initialMethod="stride" />);

    fireEvent.click(
      screen.getByRole("button", { name: /generate suggestions/i }),
    );
    // Abort before the run's first yield resolves.
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));

    await waitFor(() => expect(toast.info).toHaveBeenCalledWith("Generation canceled"));
    // The pre-existing list survives an aborted run.
    expect(
      (useAppStore.getState().labels?.suggestions ?? []).map((s) => s.frameIdx),
    ).toEqual([42]);
    expect(screen.queryByTestId("generation-progress")).not.toBeInTheDocument();
  });

  it("Generate with an empty Per video box toasts and generates nothing (#327)", async () => {
    const skel = makeSkeleton();
    const video = makeVideo(100);
    const labels = new Labels({ videos: [video], skeletons: [skel] });
    labels.suggestions = [];
    useAppStore.getState().setLabels(labels, "test.slp");

    const { SuggestionsPanel } = await import(
      "@/components/panels/SuggestionsPanel"
    );
    const { toast } = await import("@/lib/notify");
    render(<SuggestionsPanel initialMethod="stride" />);

    // Empty the Per video box (now allowed), then Generate — it must abort.
    fireEvent.change(screen.getByLabelText(/per video/i), {
      target: { value: "" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /generate suggestions/i })
    );

    expect(toast.error).toHaveBeenCalledWith(
      "Per video can't be none or invalid"
    );
    expect(useAppStore.getState().labels?.suggestions.length ?? 0).toBe(0);
  });
});
