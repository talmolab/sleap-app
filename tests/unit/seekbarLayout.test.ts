import { describe, expect, it } from "bun:test";
import {
  nextSeekbarRows,
  occupancyRuns,
  seekbarBarLayout,
  showSeekbarHeaderRow,
  sizeCanvasToCss,
  SEEKBAR_FLAG_ROW_PX,
  SEEKBAR_MARK_PX,
  SEEKBAR_MARK_ROW_PX,
  SEEKBAR_ROW_PAD_PX,
  SEEKBAR_RULER_PX,
} from "@/lib/seekbarLayout";

describe("seekbarBarLayout", () => {
  it("collapses the flag row when there are no suggestions or marked frame", () => {
    const l = seekbarBarLayout({ hasFlags: false });
    expect(l.flagTop).toBeNull();
    expect(l.height).toBe(SEEKBAR_RULER_PX + SEEKBAR_MARK_ROW_PX);
    // The ticks sit right under the ruler, centred in their row.
    expect(l.markTop).toBe(SEEKBAR_RULER_PX + (SEEKBAR_MARK_ROW_PX - SEEKBAR_MARK_PX) / 2);
    expect(l.rowHeight).toBe(l.height + 2 * SEEKBAR_ROW_PAD_PX);
  });

  it("adds the flag row under the ruler when there are flags", () => {
    const l = seekbarBarLayout({ hasFlags: true });
    expect(l.flagTop).toBe(SEEKBAR_RULER_PX);
    expect(l.height).toBe(SEEKBAR_RULER_PX + SEEKBAR_FLAG_ROW_PX + SEEKBAR_MARK_ROW_PX);
    // Ticks start below the flag row, so flags and ticks never overlap.
    expect(l.markTop).toBeGreaterThanOrEqual(SEEKBAR_RULER_PX + SEEKBAR_FLAG_ROW_PX);
    expect(l.markTop + SEEKBAR_MARK_PX).toBeLessThanOrEqual(l.height);
  });

  it("is shorter than the old fixed 52px bar either way", () => {
    expect(seekbarBarLayout({ hasFlags: true }).height).toBeLessThan(52);
    expect(seekbarBarLayout({ hasFlags: false }).height).toBeLessThan(52);
  });
});

describe("showSeekbarHeaderRow", () => {
  it("shows only when turned on and there are labels to graph", () => {
    expect(showSeekbarHeaderRow({ enabled: true, hasLabeledFrames: true })).toBe(true);
    expect(showSeekbarHeaderRow({ enabled: true, hasLabeledFrames: false })).toBe(false);
    expect(showSeekbarHeaderRow({ enabled: false, hasLabeledFrames: true })).toBe(false);
  });
});

describe("occupancyRuns", () => {
  it("merges consecutive frames into runs", () => {
    expect(occupancyRuns([0, 1, 2, 5, 6, 9])).toEqual([
      [0, 2],
      [5, 6],
      [9, 9],
    ]);
  });

  it("handles unsorted input and duplicates", () => {
    expect(occupancyRuns([7, 3, 4, 4, 8, 3])).toEqual([
      [3, 4],
      [7, 8],
    ]);
  });

  it("is empty for no frames", () => {
    expect(occupancyRuns([])).toEqual([]);
  });
});

describe("sizeCanvasToCss", () => {
  function fakeCanvas() {
    const transforms: number[][] = [];
    let allocations = 0;
    let w = 300;
    let h = 150;
    const canvas = {
      get width() {
        return w;
      },
      set width(v: number) {
        w = v;
        allocations++;
      },
      get height() {
        return h;
      },
      set height(v: number) {
        h = v;
        allocations++;
      },
      getContext: () => ({
        setTransform: (...args: number[]) => transforms.push(args),
      }),
    };
    return { canvas: canvas as unknown as HTMLCanvasElement, transforms, allocations: () => allocations };
  }

  it("sizes the backing store to CSS size × DPR and scales the context", () => {
    const { canvas, transforms } = fakeCanvas();
    sizeCanvasToCss(canvas, 785, 32, 1.5);
    expect(canvas.width).toBe(1178); // round(1177.5)
    expect(canvas.height).toBe(48);
    expect(transforms).toEqual([[1.5, 0, 0, 1.5, 0, 0]]);
  });

  it("doesn't reallocate when the size is unchanged, and never compounds the scale", () => {
    const { canvas, transforms, allocations } = fakeCanvas();
    sizeCanvasToCss(canvas, 400, 30, 2);
    const after = allocations();
    sizeCanvasToCss(canvas, 400, 30, 2);
    expect(allocations()).toBe(after);
    expect(transforms).toEqual([
      [2, 0, 0, 2, 0, 0],
      [2, 0, 0, 2, 0, 0],
    ]);
  });
});

describe("nextSeekbarRows", () => {
  const v1 = { name: "v1" };
  const v2 = { name: "v2" };

  it("decides from what a newly shown video has", () => {
    expect(nextSeekbarRows(null, { video: v1, hasLabeledFrames: false, hasFlags: false })).toEqual({
      video: v1,
      header: false,
      flags: false,
    });
  });

  it("keeps a row once it showed for the video, even after its data goes", () => {
    const shown = nextSeekbarRows(null, { video: v1, hasLabeledFrames: true, hasFlags: true });
    const after = nextSeekbarRows(shown, { video: v1, hasLabeledFrames: false, hasFlags: false });
    expect(after).toBe(shown); // same object: no re-render, no height change
  });

  it("adds a row on the next navigation after data appears", () => {
    const empty = nextSeekbarRows(null, { video: v1, hasLabeledFrames: false, hasFlags: false });
    expect(nextSeekbarRows(empty, { video: v1, hasLabeledFrames: true, hasFlags: false }).header).toBe(true);
  });

  it("starts over for another video", () => {
    const shown = nextSeekbarRows(null, { video: v1, hasLabeledFrames: true, hasFlags: true });
    expect(nextSeekbarRows(shown, { video: v2, hasLabeledFrames: false, hasFlags: false })).toEqual({
      video: v2,
      header: false,
      flags: false,
    });
  });
});
