/** Export Clips preview: zoom/pan view, frame navigation, encoded-preview frame runs. */

import { describe, it, expect } from "../bun-test";
import {
  FIT_VIEW,
  PREVIEW_ZOOM_MAX,
  adjacentFrame,
  clampPan,
  encodedPreviewRun,
  fitScale,
  viewPlacement,
  zoomAbout,
} from "@/lib/clipPreviewView";

describe("preview view", () => {
  it("fits the frame to the pane and centres it, growing past 1:1 in a big pane", () => {
    expect(fitScale(800, 400, 1000, 1000)).toBe(0.4);
    expect(fitScale(2000, 2000, 1000, 500)).toBe(2);
    expect(viewPlacement(FIT_VIEW, 800, 400, 1000, 1000)).toEqual({ x: 200, y: 0, scale: 0.4 });
  });

  it("zooms about the cursor: the image point under it stays put", () => {
    const box = [800, 400, 1000, 1000] as const;
    const before = viewPlacement(FIT_VIEW, ...box);
    const [px, py] = [300, 100];
    const ix = (px - before.x) / before.scale;
    const iy = (py - before.y) / before.scale;
    const v = zoomAbout(FIT_VIEW, 4, px, py, ...box);
    const after = viewPlacement(v, ...box);
    expect(v.zoom).toBe(4);
    expect(after.x + ix * after.scale).toBeCloseTo(px, 6);
    expect(after.y + iy * after.scale).toBeCloseTo(py, 6);
  });

  it("never zooms out past fit or in past the maximum, and re-centres at fit", () => {
    expect(zoomAbout(FIT_VIEW, 0.5, 10, 10, 800, 400, 1000, 1000)).toBe(FIT_VIEW);
    expect(zoomAbout(FIT_VIEW, 1e6, 10, 10, 800, 400, 1000, 1000).zoom).toBe(PREVIEW_ZOOM_MAX);
    expect(clampPan({ zoom: 1, panX: 50, panY: -9 }, 800, 400, 1000, 1000)).toEqual(FIT_VIEW);
  });

  it("keeps a zoomed image from being dragged off the pane", () => {
    // zoom 2 → image is 800 px on screen; it may move at most half of that.
    const v = clampPan({ zoom: 2, panX: 5000, panY: -5000 }, 800, 400, 1000, 1000);
    expect(v).toEqual({ zoom: 2, panX: 400, panY: -400 });
  });
});

describe("adjacentFrame", () => {
  const labeled = [2, 5, 9];
  it("finds the previous / next labeled frame, strictly", () => {
    expect(adjacentFrame(labeled, 5, 1)).toBe(9);
    expect(adjacentFrame(labeled, 5, -1)).toBe(2);
    expect(adjacentFrame(labeled, 6, -1)).toBe(5);
    expect(adjacentFrame(labeled, 0, 1)).toBe(2);
    expect(adjacentFrame(labeled, 9, 1)).toBeNull();
    expect(adjacentFrame(labeled, 2, -1)).toBeNull();
    expect(adjacentFrame([], 3, 1)).toBeNull();
  });
});

describe("encodedPreviewRun", () => {
  const range = { start: 100, end: 400 };

  it("encodes from the frame's key frame, at most the lead before it", () => {
    // 10 fps, key frame every 2 s → key frames at clip positions 0, 20, 40…
    expect(encodedPreviewRun(null, range, 125, 10, 2, 12)).toEqual([120, 121, 122, 123, 124, 125]);
    expect(encodedPreviewRun(null, range, 139, 10, 2, 12)).toEqual(
      Array.from({ length: 13 }, (_, i) => 127 + i)
    );
  });

  it("shows a key frame alone when it is one (or every frame is)", () => {
    expect(encodedPreviewRun(null, range, 120, 10, 2)).toEqual([120]);
    expect(encodedPreviewRun(null, range, 133, 10, 0)).toEqual([133]);
  });

  it("follows the clip's own frame list when it skips frames", () => {
    const frames = [100, 110, 111, 150, 160, 161, 162];
    // 1 fps, key frame every 4 s → positions 0 and 4 (frame 160) are key frames.
    expect(encodedPreviewRun(frames, range, 162, 1, 4)).toEqual([160, 161, 162]);
    expect(encodedPreviewRun(frames, range, 150, 1, 4)).toEqual([100, 110, 111, 150]);
  });

  it("returns nothing for a frame outside the clip", () => {
    expect(encodedPreviewRun(null, range, 99, 10, 2)).toEqual([]);
    expect(encodedPreviewRun([100, 120], range, 110, 10, 2)).toEqual([]);
  });
});
