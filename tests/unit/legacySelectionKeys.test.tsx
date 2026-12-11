/**
 * Legacy SLEAP keys (widgets/video.py keyPressEvent / _register_shortcuts):
 * 1–9 select the Nth instance on the frame, and Shift + a frame-step key
 * (or Home/End) grows the seekbar selection. These drive the real global
 * handler.
 */

import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { renderHook, cleanup, act } from "@testing-library/react";
import { Instance, LabeledFrame, Labels, Skeleton, Video } from "@talmolab/sleap-io.js";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { useAppStore } from "@/stores/appStore";
import { liveQcQueue, qcOkTarget, useQcStore } from "@/stores/qcStore";
import type { QcFinding } from "@/lib/analyze/labelQc";
import { extendFrameRange, withShift } from "@/lib/frameRangeExtend";

const isMac = /Mac|iPod|iPhone|iPad/.test(navigator.platform);

const skeleton = new Skeleton({ nodes: ["head", "tail"], edges: [["head", "tail"]] });
const video = new Video({ filename: "clip.mp4", openBackend: false, backendMetadata: { shape: [100, 480, 640, 1] } });

let labels: Labels;
let lf: LabeledFrame;

function seed(frameIdx = 5) {
  lf = new LabeledFrame({
    video,
    frameIdx: 7,
    instances: [0, 50, 100].map((d) => Instance.fromNumpy({ pointsData: [[10 + d, 10], [20 + d, 20]], skeleton })),
  });
  labels = new Labels({ videos: [video], skeletons: [skeleton], labeledFrames: [lf] });
  useAppStore.setState({
    labels,
    video,
    skeleton,
    frameIdx,
    instance: null,
    labeledFrame: frameIdx === 7 ? lf : null,
    frameRange: null,
  });
}

function press(code: string, mods: { shift?: boolean; mod?: boolean; alt?: boolean } = {}, target: EventTarget = window) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: code.startsWith("Digit") ? code.slice(5) : code,
        code,
        shiftKey: !!mods.shift,
        altKey: !!mods.alt,
        metaKey: !!mods.mod && isMac,
        ctrlKey: !!mods.mod && !isMac,
        bubbles: true,
      }),
    );
  });
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  useQcStore.setState(useQcStore.getInitialState());
});
afterEach(() => cleanup());

describe("extendFrameRange", () => {
  it("starts a selection at the frame you left", () => {
    expect(extendFrameRange(null, 5, 6)).toEqual([5, 6]);
    expect(extendFrameRange(null, 5, 2)).toEqual([2, 5]);
  });

  it("moves the end the playhead was on, keeping the other", () => {
    expect(extendFrameRange([5, 6], 6, 7)).toEqual([5, 7]);
    expect(extendFrameRange([5, 7], 7, 6)).toEqual([5, 6]);
    expect(extendFrameRange([2, 5], 2, 1)).toEqual([1, 5]);
  });

  it("flips to the other side when stepping back past the start", () => {
    expect(extendFrameRange([5, 5], 5, 4)).toEqual([4, 5]);
    expect(extendFrameRange([4, 5], 4, 3)).toEqual([3, 5]);
  });

  it("leaves the selection alone when the frame didn't change", () => {
    expect(extendFrameRange([2, 5], 5, 5)).toEqual([2, 5]);
    expect(extendFrameRange(null, 5, 5)).toBeNull();
  });
});

describe("withShift", () => {
  it("adds Shift before the key", () => {
    expect(withShift("ArrowRight")).toBe("Shift+ArrowRight");
    expect(withShift("$mod+Alt+ArrowLeft")).toBe("$mod+Alt+Shift+ArrowLeft");
  });

  it("skips bindings that already have Shift", () => {
    expect(withShift("$mod+Shift+ArrowRight")).toBeNull();
  });
});

describe("Shift + frame keys extend the seekbar selection", () => {
  beforeEach(() => {
    seed(5);
    renderHook(() => useKeyboardShortcuts());
  });

  it("Shift+→ / Shift+← grow and shrink the selection from where you started", () => {
    press("ArrowRight", { shift: true });
    expect(useAppStore.getState().frameIdx).toBe(6);
    expect(useAppStore.getState().frameRange).toEqual([5, 6]);
    press("ArrowRight", { shift: true });
    expect(useAppStore.getState().frameRange).toEqual([5, 7]);
    press("ArrowLeft", { shift: true });
    press("ArrowLeft", { shift: true });
    press("ArrowLeft", { shift: true });
    expect(useAppStore.getState().frameIdx).toBe(4);
    expect(useAppStore.getState().frameRange).toEqual([4, 5]);
  });

  it("plain arrows move without touching the selection", () => {
    useAppStore.setState({ frameRange: [1, 3] });
    press("ArrowRight");
    expect(useAppStore.getState().frameIdx).toBe(6);
    expect(useAppStore.getState().frameRange).toEqual([1, 3]);
  });

  it("Shift+End selects to the last frame, Shift+Home to the first", () => {
    press("End", { shift: true });
    expect(useAppStore.getState().frameRange).toEqual([5, 99]);
    useAppStore.setState({ frameIdx: 5, frameRange: null });
    press("Home", { shift: true });
    expect(useAppStore.getState().frameRange).toEqual([0, 5]);
  });

  // SLEAP's large step is ⌘/Ctrl+Alt+→, so Shift on top of it selects too.
  it("⌘/Ctrl+Alt+Shift+→ takes the large step and selects", () => {
    useAppStore.setState({ largeStepSize: 20 });
    press("ArrowRight", { shift: true, mod: true, alt: true });
    expect(useAppStore.getState().frameIdx).toBe(25);
    expect(useAppStore.getState().frameRange).toEqual([5, 25]);
  });

  // ⌘/Ctrl+Shift+→ is already the large step here, so it keeps that meaning.
  it("⌘/Ctrl+Shift+→ stays the large step and doesn't select", () => {
    useAppStore.setState({ largeStepSize: 20 });
    press("ArrowRight", { shift: true, mod: true });
    expect(useAppStore.getState().frameIdx).toBe(25);
    expect(useAppStore.getState().frameRange).toBeNull();
  });

  it("does nothing while typing in a text field", () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    press("ArrowRight", { shift: true }, input);
    expect(useAppStore.getState().frameIdx).toBe(5);
    expect(useAppStore.getState().frameRange).toBeNull();
    input.remove();
  });
});

describe("1–9 select the Nth instance", () => {
  beforeEach(() => {
    seed(7);
    renderHook(() => useKeyboardShortcuts());
  });

  it("selects the instance by its place on the frame", () => {
    press("Digit2");
    expect(useAppStore.getState().instance).toBe(lf.instances[1]);
    press("Digit1");
    expect(useAppStore.getState().instance).toBe(lf.instances[0]);
    press("Digit3");
    expect(useAppStore.getState().instance).toBe(lf.instances[2]);
  });

  it("does nothing past the last instance", () => {
    press("Digit1");
    press("Digit5");
    expect(useAppStore.getState().instance).toBe(lf.instances[0]);
  });

  it("does nothing while typing in a text field", () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    press("Digit2", {}, input);
    expect(useAppStore.getState().instance).toBeNull();
    input.remove();
  });

  it("gives a digit to the action the user bound it to", () => {
    cleanup();
    useAppStore.setState({ shortcutOverrides: { "show labels": ["Digit2"] } });
    renderHook(() => useKeyboardShortcuts());
    const before = useAppStore.getState().showLabels;
    press("Digit2");
    expect(useAppStore.getState().instance).toBeNull();
    expect(useAppStore.getState().showLabels).toBe(!before);
  });
});

describe("3 with Label QC results", () => {
  const flagged: QcFinding = { kind: "duplicate", message: "duplicate here", video, videoIdx: 0, frameIdx: 7, instanceIdx: 0 };

  beforeEach(() => {
    seed(7);
    useQcStore.setState({
      labels,
      state: "done",
      findings: [flagged],
      anomaly: { instances: [], featureNames: [], gmmThreshold: 0.95 },
    });
    renderHook(() => useKeyboardShortcuts());
  });

  it("ignores the flag when the selected instance is flagged", () => {
    useAppStore.setState({ instance: lf.instances[0] });
    expect(qcOkTarget()).not.toBeNull();
    press("Digit3");
    expect(useAppStore.getState().instance).not.toBe(lf.instances[2]);
    const entry = liveQcQueue().find((e) => e.frameIdx === 7);
    expect(entry === undefined || entry.ok.includes(0)).toBe(true);
  });

  it("selects instance 3 when there's no flag to ignore here", () => {
    useAppStore.setState({ instance: lf.instances[1] });
    press("Digit3");
    expect(useAppStore.getState().instance).toBe(lf.instances[2]);
  });
});
