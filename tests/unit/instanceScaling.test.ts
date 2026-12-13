/**
 * Scaling an instance by dragging a corner of its selection box (legacy
 * SLEAP's VisibleBoundingBox): the opposite corner stays put, the box stays
 * in the frame and never flips, and every point scales with the box.
 */

import { describe, it, expect } from "../bun-test";
import {
  dragScaleCorner,
  hitTestScaleCorner,
  scalePoint,
  selectionBoxRect,
} from "@/lib/instanceScaling";

const box = { x1: 10, y1: 20, x2: 110, y2: 70 };

describe("selectionBoxRect", () => {
  it("pads the drawn nodes' bounds", () => {
    const nodes = [
      { x: 20, y: 30, visible: true },
      { x: 100, y: 60, visible: true },
      { x: 500, y: 500, visible: false },
    ];
    expect(selectionBoxRect(nodes, 10, false)).toEqual(box);
    expect(selectionBoxRect(nodes, 10, true)).toEqual({ x1: 10, y1: 20, x2: 510, y2: 510 });
  });

  it("is null with nothing drawn", () => {
    expect(selectionBoxRect([{ x: NaN, y: NaN, visible: true }], 10, true)).toBeNull();
    expect(selectionBoxRect([{ x: 1, y: 1, visible: false }], 10, false)).toBeNull();
  });
});

describe("hitTestScaleCorner", () => {
  it("finds the corner under the pointer", () => {
    expect(hitTestScaleCorner(box, 11, 21, 3)).toBe("nw");
    expect(hitTestScaleCorner(box, 109, 22, 3)).toBe("ne");
    expect(hitTestScaleCorner(box, 10, 70, 3)).toBe("sw");
    expect(hitTestScaleCorner(box, 112, 68, 3)).toBe("se");
  });

  it("misses the middle of the box and its edges", () => {
    expect(hitTestScaleCorner(box, 60, 45, 3)).toBeNull();
    expect(hitTestScaleCorner(box, 60, 20, 3)).toBeNull();
  });
});

describe("dragScaleCorner", () => {
  it("moves only the dragged corner", () => {
    expect(dragScaleCorner(box, "se", 210, 120, 640, 480, 5)).toEqual({ x1: 10, y1: 20, x2: 210, y2: 120 });
    expect(dragScaleCorner(box, "nw", 0, 0, 640, 480, 5)).toEqual({ x1: 0, y1: 0, x2: 110, y2: 70 });
  });

  it("keeps the box inside the frame", () => {
    expect(dragScaleCorner(box, "se", 900, 900, 640, 480, 5)).toEqual({ x1: 10, y1: 20, x2: 640, y2: 480 });
    expect(dragScaleCorner(box, "nw", -50, -50, 640, 480, 5)).toEqual({ x1: 0, y1: 0, x2: 110, y2: 70 });
  });

  it("never flips past the opposite corner", () => {
    expect(dragScaleCorner(box, "se", 0, 0, 640, 480, 5)).toEqual({ x1: 10, y1: 20, x2: 15, y2: 25 });
    expect(dragScaleCorner(box, "ne", 500, 400, 640, 480, 5)).toEqual({ x1: 10, y1: 65, x2: 500, y2: 70 });
  });
});

describe("scalePoint", () => {
  it("scales about the corner opposite the dragged one", () => {
    const to = { x1: 10, y1: 20, x2: 210, y2: 120 }; // se dragged: 2x
    expect(scalePoint([60, 45], box, to, "se", 640, 480)).toEqual([110, 70]);
    expect(scalePoint([10, 20], box, to, "se", 640, 480)).toEqual([10, 20]);
  });

  it("scales x and y independently", () => {
    const to = { x1: 60, y1: 20, x2: 110, y2: 70 }; // nw dragged right: half as wide
    expect(scalePoint([10, 45], box, to, "nw", 640, 480)).toEqual([60, 45]);
    expect(scalePoint([110, 45], box, to, "nw", 640, 480)).toEqual([110, 45]);
  });

  it("keeps a point that started outside the box inside the frame", () => {
    const to = { x1: 10, y1: 20, x2: 310, y2: 220 };
    expect(scalePoint([300, 300], box, to, "se", 640, 480)).toEqual([640, 480]);
  });
});

describe("unknown frame size (video file missing)", () => {
  // With the video missing and its size not saved, the frame size is 0x0.
  // Clamping to it squashed every point into the top-left corner.
  it("drags the corner without clamping", () => {
    expect(dragScaleCorner(box, "se", 210, 120, 0, 0, 5)).toEqual({ x1: 10, y1: 20, x2: 210, y2: 120 });
    expect(dragScaleCorner(box, "nw", -40, -30, 0, 0, 5)).toEqual({ x1: -40, y1: -30, x2: 110, y2: 70 });
  });

  it("scales points with the box instead of collapsing them", () => {
    const to = dragScaleCorner(box, "se", 210, 120, 0, 0, 5);
    expect(scalePoint([60, 45], box, to, "se", 0, 0)).toEqual([110, 70]);
    expect(scalePoint([110, 70], box, to, "se", 0, 0)).toEqual([210, 120]);
  });

  it("still keeps the box from flipping", () => {
    expect(dragScaleCorner(box, "se", 0, 0, 0, 0, 5)).toEqual({ x1: 10, y1: 20, x2: 15, y2: 25 });
  });
});
