/**
 * Preferences sliders show their effect while dragged and save once, as one
 * undo step, when let go. "Trail follows" shows Centroid on a skeleton
 * without the saved node, as the trails themselves do.
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { render, screen, cleanup, act, fireEvent, within } from "@testing-library/react";
import { Skeleton } from "@talmolab/sleap-io.js";
import { useAppStore, PREFERENCES_STORAGE_KEY } from "@/stores/appStore";
import { savedValue, usePreferencesStore } from "@/stores/preferencesStore";
import { PreferencesWindow } from "@/components/preferences/PreferencesWindow";

const prefs = () => usePreferencesStore.getState();
const size = () => useAppStore.getState().markerSize;

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ open: false, history: [], toast: null, flash: null, saveError: null, query: "", changedOnly: false });
});
afterEach(() => cleanup());

function openAt(page: "display" | "magnifier") {
  act(() => prefs().openPreferences({ page }));
  return render(<PreferencesWindow />);
}

/** Drag a 200 px wide slider's handle; `release` ends the drag. */
function drag(name: string, xs: number[], release = true) {
  const thumb = within(document.querySelector(`[data-setting-id="${name}"]`) as HTMLElement).getByRole("slider");
  const root = thumb.closest('[data-slot="slider"]') as HTMLElement;
  root.getBoundingClientRect = () => ({ left: 0, right: 200, width: 200, top: 0, bottom: 10, height: 10, x: 0, y: 0, toJSON: () => ({}) });
  const held = new Set<number>();
  root.setPointerCapture = (id) => void held.add(id);
  root.releasePointerCapture = (id) => void held.delete(id);
  root.hasPointerCapture = (id) => held.has(id);
  const [first, ...rest] = xs;
  act(() => void fireEvent.pointerDown(root, { pointerId: 1, clientX: first }));
  for (const x of rest) act(() => void fireEvent.pointerMove(root, { pointerId: 1, clientX: x }));
  if (release) {
    act(() => void fireEvent.pointerUp(root, { pointerId: 1, clientX: xs.at(-1) }));
    act(() => void fireEvent.lostPointerCapture(root, { pointerId: 1 }));
  }
  return root;
}

const savedText = () => localStorage.getItem(PREFERENCES_STORAGE_KEY);
const savedSize = () => (JSON.parse(savedText()!) as { state: { markerSize: number } }).state.markerSize;

describe("dragging a slider", () => {
  it("changes the setting while dragged, with nothing to undo yet", () => {
    openAt("display");
    const redraws = useAppStore.getState().overlayVersion;
    drag("display.markerSize", [100, 200], false);
    expect(size()).toBe(20);
    expect(useAppStore.getState().overlayVersion).toBeGreaterThan(redraws);
    expect(prefs().history).toEqual([]);
  });

  it("is one undo step, from the value before the drag", async () => {
    const before = size();
    openAt("display");
    drag("display.markerSize", [100, 150, 200]);
    await act(async () => {});
    expect(size()).toBe(20);
    expect(prefs().history.map((h) => h.changes)).toEqual([[{ id: "display.markerSize", prev: before, next: 20 }]]);
    await act(() => prefs().undo());
    expect(size()).toBe(before);
  });

  it("saves nothing until let go", async () => {
    openAt("display");
    const before = savedText();
    expect(before).not.toBeNull();
    const root = drag("display.markerSize", [100, 150, 200], false);
    expect(size()).toBe(20);
    expect(savedText()).toBe(before);
    // Nor does another change made meanwhile save it.
    act(() => useAppStore.getState().set("predictedEdgesDashed", true));
    expect(savedSize()).not.toBe(20);

    act(() => void fireEvent.pointerUp(root, { pointerId: 1, clientX: 200 }));
    act(() => void fireEvent.lostPointerCapture(root, { pointerId: 1 }));
    await act(async () => {});
    expect(savedSize()).toBe(20);
    expect(prefs().saveError).toBeNull();
  });

  it("isn't disturbed by another window saving something else", () => {
    openAt("display");
    drag("display.markerSize", [100, 200], false);
    const saved = JSON.parse(savedText()!);
    saved.state.predictedEdgesDashed = true;
    const newValue = JSON.stringify(saved);
    localStorage.setItem(PREFERENCES_STORAGE_KEY, newValue);
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: PREFERENCES_STORAGE_KEY, newValue })));
    expect(useAppStore.getState().predictedEdgesDashed).toBe(true);
    expect(size()).toBe(20);
  });

  const endings: [string, (root: HTMLElement) => void][] = [
    ["the system takes the pointer", (root) => void fireEvent.pointerCancel(root, { pointerId: 1 })],
    ["the slider loses the pointer", (root) => void fireEvent.lostPointerCapture(root, { pointerId: 1 })],
    ["the app loses focus", () => void window.dispatchEvent(new Event("blur"))],
  ];
  for (const [why, end] of endings) {
    it(`puts the old value back when ${why} mid-drag`, async () => {
      useAppStore.setState({ markerSize: 15 });
      openAt("display");
      const root = drag("display.markerSize", [100, 200], false);
      expect(size()).toBe(20);
      act(() => end(root));
      expect(size()).toBe(15);
      expect(savedSize()).toBe(15);
      expect(savedValue("display.markerSize", size())).toBe(15);
      expect(screen.getByRole("button", { name: "Reset Marker size to its default" })).toBeTruthy();
      // Moving on and letting go changes nothing.
      act(() => void fireEvent.pointerMove(root, { pointerId: 1, clientX: 50 }));
      act(() => void fireEvent.pointerUp(root, { pointerId: 1, clientX: 50 }));
      await act(async () => {});
      expect(size()).toBe(15);
      expect(prefs().history).toEqual([]);
    });
  }

  it("saves an arrow key press at once, as one undo step", async () => {
    const before = size();
    openAt("display");
    const thumb = within(document.querySelector('[data-setting-id="display.markerSize"]') as HTMLElement).getByRole("slider");
    act(() => void fireEvent.keyDown(thumb, { key: "ArrowRight" }));
    await act(async () => {});
    expect(size()).toBe(before + 1);
    expect(savedSize()).toBe(before + 1);
    expect(prefs().history).toHaveLength(1);
  });

  it("shows the reset button once let go, not while it would move the slider", async () => {
    const reset = () => screen.queryByRole("button", { name: "Reset Marker size to its default" });
    openAt("display");
    drag("display.markerSize", [100, 200], false);
    expect(size()).toBe(20);
    expect(reset()).toBeNull();
    drag("display.markerSize", [200, 190]);
    await act(async () => {});
    expect(reset()).not.toBeNull();
  });

  it("puts the old value back if the window closes mid-drag", () => {
    const before = size();
    openAt("display");
    drag("display.markerSize", [100, 200], false);
    act(() => prefs().closePreferences());
    expect(size()).toBe(before);
  });

  it("keeps the row under Show changed only while the drag passes the default", () => {
    const def = useAppStore.getInitialState().markerSize;
    useAppStore.setState({ markerSize: 15 });
    openAt("display");
    act(() => prefs().setChangedOnly(true));
    // 1–20 over 200 px.
    drag("display.markerSize", [150, ((def - 1) / 19) * 200], false);
    expect(size()).toBe(def);
    expect(screen.getByText("Marker size")).toBeTruthy();
    act(() => prefs().closePreferences());
  });
});

describe("Trail follows", () => {
  const row = () => document.querySelector('[data-setting-id="magnifier.trailNode"]') as HTMLElement;
  const shown = () => within(row()).getByRole("combobox").textContent;

  it("shows Centroid, and says why, when the skeleton lacks the saved node", () => {
    useAppStore.setState({ trailNode: "snout", skeleton: new Skeleton({ nodes: ["head", "tail"] }) });
    openAt("magnifier");
    expect(shown()).toBe("Centroid");
    expect(row().textContent).toContain("This skeleton has no “snout” node");
    // Still saved, for projects that have it.
    expect(useAppStore.getState().trailNode).toBe("snout");
  });

  it("shows Centroid with no project open", () => {
    useAppStore.setState({ trailNode: "snout", skeleton: null });
    openAt("magnifier");
    expect(shown()).toBe("Centroid");
  });

  it("shows the saved node when the skeleton has it", () => {
    useAppStore.setState({ trailNode: "head", skeleton: new Skeleton({ nodes: ["head", "tail"] }) });
    openAt("magnifier");
    expect(shown()).toBe("head");
  });
});
