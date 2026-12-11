/**
 * Dragging a whole user instance on the canvas: scaling it by a corner of its
 * selection box, and Alt+drag on a node to move it. Driven through the real
 * VideoPlayer mouse handlers, with no decoded frame (the video file is
 * missing), so the canvas's frame size is 0x0 and scene coords equal client
 * coords.
 */

import { describe, it, expect, beforeEach, beforeAll, vi } from "../bun-test";
import { render, fireEvent, cleanup, act } from "@testing-library/react";
import { Instance, LabeledFrame, Labels, Skeleton, Video } from "@talmolab/sleap-io.js";
import { nodeDragTarget } from "@/lib/canvasGestures";
import { useAppStore } from "@/stores/appStore";
import { commandContext } from "@/commands/CommandContext";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

const START: [number, number][] = [
  [100, 100],
  [140, 100],
  [120, 150],
];

function setupProject(defaultToPan: boolean) {
  const skeleton = new Skeleton({ nodes: ["head", "thorax", "tail"], name: "mouse" });
  // No shape and no backend: like a project whose video file is missing.
  const video = new Video({ filename: "missing.mp4", openBackend: false });
  const inst = new Instance({
    skeleton,
    points: START.map((xy) => ({ xy: [...xy] as [number, number], visible: true, complete: false })),
  });
  const other = new Instance({
    skeleton,
    points: [
      { xy: [300, 300], visible: true, complete: false },
      { xy: [340, 300], visible: true, complete: false },
      { xy: [320, 350], visible: true, complete: false },
    ],
  });
  const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst, other] });
  const labels = new Labels({ videos: [video], skeletons: [skeleton], labeledFrames: [lf] });
  useAppStore.setState(useAppStore.getInitialState());
  commandContext.reset();
  useAppStore.setState({
    labels,
    video,
    skeleton,
    frameIdx: 0,
    labeledFrame: lf,
    instance: inst,
    defaultToPan,
    labelingMode: "select",
  });
  return { inst, other };
}

function overlayOf(container: HTMLElement): HTMLCanvasElement {
  // VideoPlayer mounts 3 canvases in order: frame, heatmap, overlay.
  const overlay = container.querySelectorAll("canvas")[2] as HTMLCanvasElement;
  expect(overlay).toBeDefined();
  overlay.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 600, bottom: 400, width: 600, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  return overlay;
}

/** Press at `from`, move through to `to` in steps, release. */
async function drag(
  el: HTMLElement,
  from: [number, number],
  to: [number, number],
  mods: { altKey?: boolean } = {},
) {
  await act(async () => {
    fireEvent.mouseDown(el, { button: 0, clientX: from[0], clientY: from[1], ...mods });
  });
  for (let k = 1; k <= 4; k++) {
    const x = from[0] + ((to[0] - from[0]) * k) / 4;
    const y = from[1] + ((to[1] - from[1]) * k) / 4;
    await act(async () => {
      fireEvent.mouseMove(el, { buttons: 1, clientX: x, clientY: y, ...mods });
    });
  }
  await act(async () => {
    fireEvent.mouseUp(el, { button: 0, clientX: to[0], clientY: to[1], ...mods });
  });
}

const xy = (i: Instance) => i.points.map((p) => [p.xy[0], p.xy[1]]);

describe("nodeDragTarget", () => {
  it("Alt moves the whole instance even though the press selected the node", () => {
    expect(nodeDragTarget(true, 1)).toBe("instance");
    expect(nodeDragTarget(true, 0)).toBe("instance");
  });

  it("a multi-node selection moves together, Alt or not", () => {
    expect(nodeDragTarget(false, 3)).toBe("selection");
    expect(nodeDragTarget(true, 3)).toBe("selection");
  });

  it("a plain drag moves only the pressed node", () => {
    expect(nodeDragTarget(false, 1)).toBe("node");
  });
});

describe("VideoPlayer: scaling an instance by its box corner with no video frame", () => {
  beforeEach(() => {
    cleanup();
  });

  it("scales about the opposite corner instead of squashing into the top-left", async () => {
    const { inst, other } = setupProject(false);
    const { VideoPlayer } = await import("@/components/video/VideoPlayer");
    const { container } = render(<VideoPlayer />);
    const overlay = overlayOf(container);

    // Selection box: node bounds (100..140, 100..150) padded by 10 screen px
    // at zoom 1, so its SE corner is at (150, 160) and NW at (90, 90).
    // Dragging SE by (+60, +60) doubles the box: 60x70 -> 120x130.
    await drag(overlay, [150, 160], [210, 220]);

    const sx = 120 / 60;
    const sy = 130 / 70;
    const want = START.map(([x, y]) => [90 + (x - 90) * sx, 90 + (y - 90) * sy]);
    xy(inst).forEach(([x, y], i) => {
      expect(x).toBeCloseTo(want[i][0], 6);
      expect(y).toBeCloseTo(want[i][1], 6);
    });
    // The other instance is untouched.
    expect(xy(other)).toEqual([
      [300, 300],
      [340, 300],
      [320, 350],
    ]);

    // One undo restores it (undo swaps in the snapshot's instances).
    act(() => {
      expect(commandContext.undo()).toBe(true);
    });
    const restored = useAppStore.getState().labels!.labeledFrames[0].instances[0];
    expect(xy(restored)).toEqual(START);
  });
});

describe("VideoPlayer: Alt+drag on a node moves the whole instance", () => {
  beforeEach(() => {
    cleanup();
  });

  for (const defaultToPan of [false, true]) {
    it(`moves every node by the drag (${defaultToPan ? "pan" : "select"} mode)`, async () => {
      const { inst, other } = setupProject(defaultToPan);
      const { VideoPlayer } = await import("@/components/video/VideoPlayer");
      const { container } = render(<VideoPlayer />);
      const overlay = overlayOf(container);

      // Press on the tail node (120, 150), drag by (+20, +30).
      await drag(overlay, [120, 150], [140, 180], { altKey: true });

      xy(inst).forEach(([x, y], i) => {
        expect(x).toBeCloseTo(START[i][0] + 20, 6);
        expect(y).toBeCloseTo(START[i][1] + 30, 6);
      });
      expect(xy(other)).toEqual([
        [300, 300],
        [340, 300],
        [320, 350],
      ]);
    });
  }

  it("a plain drag still moves only the pressed node", async () => {
    const { inst } = setupProject(false);
    const { VideoPlayer } = await import("@/components/video/VideoPlayer");
    const { container } = render(<VideoPlayer />);
    const overlay = overlayOf(container);

    await drag(overlay, [120, 150], [140, 180]);

    expect(xy(inst)).toEqual([
      [100, 100],
      [140, 100],
      [140, 180],
    ]);
  });
});
