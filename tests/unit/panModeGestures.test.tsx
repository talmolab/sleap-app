/**
 * Pan mode (the default) only changes what a drag on empty canvas does. The
 * gestures that act on an instance must do the same thing in pan mode and in
 * select mode; Ctrl+drag (clone) is exercised here end to end. Cmd/Ctrl+drag
 * on empty canvas zooms in pan mode (its own gesture), and a plain drag there
 * pans. jsdom decodes no frame, so the frame size is unknown here, as when
 * the video file is missing.
 */

import { describe, it, expect, beforeEach, beforeAll, vi } from "../bun-test";
import { render, fireEvent, cleanup, act } from "@testing-library/react";
import { Instance, LabeledFrame, Labels, Skeleton, Video } from "@talmolab/sleap-io.js";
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

/** One user instance, selected, with nodes at (100,100), (120,140), (140,100). */
function setup(pan: boolean) {
  const skeleton = new Skeleton({ nodes: ["head", "thorax", "tail"], name: "mouse" });
  const video = new Video({
    filename: "clip.mp4",
    backendMetadata: { shape: [20, 400, 600, 3] },
    openBackend: false,
  });
  const inst = new Instance({
    skeleton,
    points: [
      { xy: [100, 100], visible: true, complete: true },
      { xy: [120, 140], visible: true, complete: true },
      { xy: [140, 100], visible: true, complete: true },
    ],
  });
  const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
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
    defaultToPan: pan,
    // Node names off, so a press near a node can't hit its label instead.
    showLabels: false,
  });
  return { lf, inst };
}

async function mount() {
  const { VideoPlayer } = await import("@/components/video/VideoPlayer");
  const { container } = render(<VideoPlayer />);
  // VideoPlayer mounts 3 canvases in order: frame, heatmap, overlay.
  const overlay = container.querySelectorAll("canvas")[2] as HTMLCanvasElement;
  overlay.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 600, bottom: 400, width: 600, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const zoomBadge = () => container.textContent?.match(/(\d+)%/)?.[0] ?? null;
  return { overlay, zoomBadge };
}

type Mods = { ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean };

/** Press at `from`, move to `to`, release; one act() per event. */
async function drag(el: HTMLElement, from: [number, number], to: [number, number], mods: Mods = {}) {
  const step = (fire: () => void) => act(async () => fire());
  await step(() => fireEvent.mouseDown(el, { button: 0, clientX: from[0], clientY: from[1], ...mods }));
  await step(() => fireEvent.mouseMove(el, { clientX: (from[0] + to[0]) / 2, clientY: (from[1] + to[1]) / 2, ...mods }));
  await step(() => fireEvent.mouseMove(el, { clientX: to[0], clientY: to[1], ...mods }));
  await step(() => fireEvent.mouseUp(el, { button: 0, clientX: to[0], clientY: to[1], ...mods }));
}

const modes = [
  { name: "select mode", pan: false },
  { name: "pan mode", pan: true },
];

describe("instance gestures are the same in pan mode and select mode", () => {
  beforeEach(() => cleanup());

  for (const { name, pan } of modes) {
    it(`Ctrl+drag a user instance's node clones it (${name})`, async () => {
      const { lf, inst } = setup(pan);
      const { overlay, zoomBadge } = await mount();
      await drag(overlay, [120, 140], [200, 200], { ctrlKey: true });
      expect(lf.instances).toHaveLength(2);
      // The original stays put; the copy moved with the drag.
      expect(inst.points[1].xy).toEqual([120, 140]);
      expect(lf.instances[1].points[1].xy[0]).toBeCloseTo(200, 3);
      expect(zoomBadge()).toBeNull();
    });

    it(`Ctrl+drag near an instance's center (off its nodes) clones it (${name})`, async () => {
      const { lf } = setup(pan);
      const { overlay, zoomBadge } = await mount();
      await drag(overlay, [120, 115], [220, 215], { ctrlKey: true });
      expect(lf.instances).toHaveLength(2);
      expect(zoomBadge()).toBeNull();
    });

    it(`Alt+drag a node moves the whole instance (${name})`, async () => {
      const { lf, inst } = setup(pan);
      const { overlay, zoomBadge } = await mount();
      await drag(overlay, [120, 140], [170, 170], { altKey: true });
      expect(lf.instances).toHaveLength(1);
      // Every node moved by the drag (+50, +30), not just the pressed one.
      const xy = inst.points.map((p) => p.xy.map((v) => Math.round(v)));
      expect(xy).toEqual([[150, 130], [170, 170], [190, 130]]);
      expect(zoomBadge()).toBeNull();
    });

    it(`dragging a corner of the selection box scales the instance (${name})`, async () => {
      const { inst } = setup(pan);
      const { overlay, zoomBadge } = await mount();
      // Nodes span (100..140, 100..140); the box adds 10 px: its bottom-right
      // corner is at (150, 150), the opposite one at (90, 90). Dragging the
      // corner to (210, 210) doubles the box about (90, 90).
      await drag(overlay, [150, 150], [210, 210]);
      const xy = inst.points.map((p) => p.xy.map((v) => Math.round(v)));
      expect(xy).toEqual([[110, 110], [150, 190], [190, 110]]);
      expect(zoomBadge()).toBeNull();
    });
  }
});

describe("empty canvas: where pan mode differs", () => {
  beforeEach(() => cleanup());

  it("pan mode: Ctrl+drag on empty canvas zooms and clones nothing", async () => {
    const { lf } = setup(true);
    const { overlay, zoomBadge } = await mount();
    expect(zoomBadge()).toBeNull();
    await drag(overlay, [400, 300], [460, 300], { ctrlKey: true });
    expect(lf.instances).toHaveLength(1);
    expect(zoomBadge()).not.toBeNull();
  });

  it("select mode: Ctrl+drag on empty canvas neither zooms nor clones", async () => {
    const { lf } = setup(false);
    const { overlay, zoomBadge } = await mount();
    await drag(overlay, [400, 300], [460, 300], { ctrlKey: true });
    expect(lf.instances).toHaveLength(1);
    expect(zoomBadge()).toBeNull();
  });

  it("pan mode: a plain drag on empty canvas pans (no edit) and a click there clears the selection", async () => {
    const { lf, inst } = setup(true);
    const { overlay } = await mount();
    await drag(overlay, [400, 300], [450, 320]);
    expect(lf.instances).toHaveLength(1);
    expect(inst.points[0].xy).toEqual([100, 100]);
    // The selection survives a pan...
    expect(useAppStore.getState().instance).toBe(inst);
    // ...and a click (no movement) on empty canvas clears it, as in select mode.
    await drag(overlay, [400, 300], [400, 300]);
    expect(useAppStore.getState().instance).toBeNull();
  });
});
