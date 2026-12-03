import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { renderHook, act, cleanup } from "@testing-library/react";
import { Instance, Labels, LabeledFrame, Skeleton, Video } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";

// ⌘/Ctrl+Backspace deletes a word (or to the line start) in a text field; it
// must not also delete the instance selected on the canvas.

const mac = /Mac|iPod|iPhone|iPad/.test(navigator.platform);

function setup() {
  const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, 64, 64, 1] }, openBackend: false });
  const inst = Instance.fromArray([[1, 2], [3, 4]], sk);
  const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
  const labels = new Labels({ videos: [video], skeletons: [sk], labeledFrames: [lf] });
  const store = useAppStore.getState();
  store.setLabels(labels, "t.slp");
  store.setVideo(video);
  store.setFrameIdx(0);
  store.setInstance(inst);
  renderHook(() => useKeyboardShortcuts());
  return lf;
}

async function pressModBackspace(target: EventTarget): Promise<KeyboardEvent> {
  const ev = new KeyboardEvent("keydown", {
    key: "Backspace",
    code: "Backspace",
    metaKey: mac,
    ctrlKey: !mac,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    target.dispatchEvent(ev);
  });
  return ev;
}

describe("⌘/Ctrl+Backspace (Delete Instance)", () => {
  let input: HTMLInputElement;

  beforeEach(() => {
    input = document.createElement("input");
    input.type = "text";
    input.value = "my search words";
    document.body.appendChild(input);
  });

  afterEach(() => {
    input.remove();
    cleanup();
  });

  it("leaves the selected instance alone while typing in a text field", async () => {
    const lf = setup();
    input.focus();
    const ev = await pressModBackspace(input);
    expect(lf.instances.length).toBe(1);
    // The field keeps the key, so its own word/line delete still happens.
    expect(ev.defaultPrevented).toBe(false);
  });

  it("still deletes the selected instance from the canvas", async () => {
    const lf = setup();
    await pressModBackspace(document.body);
    expect(lf.instances.length).toBe(0);
  });
});
