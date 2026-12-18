/**
 * Laying out a `.slp` preview frame (lib/slpPreview.ts) and which files a
 * video's facts can be read from (lib/videoProbe.ts).
 */
import { describe, it, expect } from "../bun-test";
import { frameExtent, type SlpFrame } from "@/lib/slpPreview";
import { canProbeVideo } from "@/lib/videoProbe";

const point = (x: number, y: number, visible = true) => ({ x, y, visible });
const poses = (points: ReturnType<typeof point>[], size: { width: number | null; height: number | null }) => ({
  video_idx: 0,
  frame_idx: 0,
  ...size,
  instances: [{ is_predicted: false, skeleton_idx: 0, track_idx: null, points }],
});
const image = (over: Partial<NonNullable<SlpFrame["image"]>>): NonNullable<SlpFrame["image"]> => ({
  kind: "encoded",
  data: "",
  width: 0,
  height: 0,
  channels: 3,
  isBgr: false,
  origWidth: 0,
  origHeight: 0,
  isPreview: false,
  ...over,
});

describe("frameExtent", () => {
  it("is the video's frame when its size is known", () => {
    expect(frameExtent({ poses: poses([point(5, 5)], { width: 640, height: 480 }), image: null })).toEqual({
      width: 640,
      height: 480,
      x: 0,
      y: 0,
    });
  });

  it("is the full frame for a reduced preview picture, so the poses line up with it", () => {
    const frame: SlpFrame = {
      poses: poses([point(5, 5)], { width: null, height: null }),
      image: image({ width: 320, height: 240, origWidth: 1280, origHeight: 960, isPreview: true }),
    };
    expect(frameExtent(frame)).toEqual({ width: 1280, height: 960, x: 0, y: 0 });
  });

  it("is a box around the points, centered on them, when nothing says the frame's size", () => {
    const frame: SlpFrame = {
      poses: poses([point(100, 200), point(300, 260), point(900, 900, false), point(NaN, 1)], { width: null, height: null }),
      image: null,
    };
    const e = frameExtent(frame);
    // The hidden and the not-a-number points don't count.
    expect(e.x + e.width / 2).toBeCloseTo(200);
    expect(e.y + e.height / 2).toBeCloseTo(230);
    // A margin all round, and never a sliver.
    expect(e.width).toBeGreaterThanOrEqual(200 * 1.3);
    expect(e.height).toBeGreaterThanOrEqual(e.width * 0.62);
  });

  it("is something drawable for a frame with nothing in it", () => {
    expect(frameExtent({ poses: null, image: null })).toEqual({ width: 1, height: 1, x: 0, y: 0 });
  });
});

describe("canProbeVideo", () => {
  it("looks inside video containers and image stacks, not HDF5 or anything else", () => {
    for (const name of ["a.mp4", "A.MOV", "a.avi", "a.mkv", "a.seq", "a.tif"]) expect(canProbeVideo(name)).toBe(true);
    for (const name of ["a.slp", "a.h5", "a.txt", "a"]) expect(canProbeVideo(name)).toBe(false);
  });
});
