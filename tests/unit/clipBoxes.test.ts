/**
 * Boxes in exported clips: each box in its category's color with the
 * category name as its caption; ignore regions grey; boxes without a
 * category colored as the live view colors them.
 */
import { describe, it, expect } from "../bun-test";
import { Category, LabeledFrame, Labels, PredictedBoundingBox, UserBoundingBox, Video } from "@talmolab/sleap-io.js";
import { bboxCaption, IGNORE_BBOX_COLOR, UNTRACKED_BBOX_COLOR } from "@/canvas/BboxRenderer";
import { clipBoxesForFrame } from "@/lib/clipBoxes";

function project() {
  const video = new Video({ filename: "/v.mp4", backendMetadata: { shape: [10, 100, 100, 1] }, openBackend: false });
  const lf = new LabeledFrame({ video, frameIdx: 3, instances: [] });
  lf.bboxes.push(new UserBoundingBox({ x1: 1, y1: 1, x2: 20, y2: 20, category: "pup" }));
  lf.bboxes.push(new UserBoundingBox({ x1: 30, y1: 30, x2: 50, y2: 50, category: "cage" }));
  lf.bboxes.push(new UserBoundingBox({ x1: 60, y1: 60, x2: 70, y2: 70 }));
  lf.bboxes.push(new PredictedBoundingBox({ x1: 5, y1: 5, x2: 9, y2: 9, category: "pup", score: 0.87 }));
  const labels = new Labels({ videos: [video], labeledFrames: [lf] });
  labels.categories = [
    new Category({ name: "pup", metadata: { color: "#123456" } }),
    new Category({ name: "cage", metadata: { ignore: "true" } }),
  ];
  return { labels, video, lf };
}

const STYLE = { palette: "standard", colorBy: "track" as const, colorPredicted: true, projectHasTracks: false };

describe("clipBoxesForFrame", () => {
  it("colors boxes by category and captions them with its name", () => {
    const { labels, video, lf } = project();
    const boxes = clipBoxesForFrame(labels, lf, video, STYLE);
    expect(boxes).toHaveLength(4);
    expect(boxes[0].color).toEqual([0x12, 0x34, 0x56]);
    expect(bboxCaption(boxes[0])).toBe("pup");
    expect(boxes[1].color).toEqual(IGNORE_BBOX_COLOR);
    expect(bboxCaption(boxes[1])).toBe("cage (ignore)");
    expect(boxes[2].color).toEqual(UNTRACKED_BBOX_COLOR);
    expect(bboxCaption(boxes[2])).toBeNull();
    // A predicted box keeps its category color, with its score.
    expect(boxes[3].color).toEqual([0x12, 0x34, 0x56]);
    expect(bboxCaption(boxes[3])).toBe("pup 0.87");
  });

  it("has nothing to draw on a frame without boxes", () => {
    const { labels, video } = project();
    expect(clipBoxesForFrame(labels, undefined, video, STYLE)).toEqual([]);
    expect(clipBoxesForFrame(labels, new LabeledFrame({ video, frameIdx: 0 }), video, STYLE)).toEqual([]);
  });
});
