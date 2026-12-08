/**
 * Preferences sliders show their effect while dragged and save once, as one
 * undo step, when let go. "Trail follows" shows Centroid on a skeleton
 * without the saved node, as the trails themselves do.
 */
import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { render, screen, cleanup, act, fireEvent, within } from "@testing-library/react";
import { Skeleton } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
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
  if (release) act(() => void fireEvent.pointerUp(root, { pointerId: 1, clientX: xs.at(-1) }));
}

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
