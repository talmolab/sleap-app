/**
 * Canvas navigation defaults: pan mode is on by default (with a one-time
 * migration for stored preferences), a plain scroll zooms toward the pointer
 * unless Preferences ▸ Display ▸ Scroll wheel says Pan, and a click in pan
 * mode still selects.
 */

import { describe, it, expect, beforeEach } from "../bun-test";
import {
  PAN_CLICK_MAX_MOVE_PX,
  normalizedWheelDelta,
  panModePress,
  resolveWheelGesture,
  wheelZoomFactor,
  type WheelInput,
} from "@/lib/canvasNavigation";
import {
  useAppStore,
  defaultToPanFromPersisted,
  PERSISTED_KEYS,
  PREFERENCES_STORAGE_KEY,
  type AppState,
} from "@/stores/appStore";
import { getSetting } from "@/lib/settings/registry";

const wheel = (over: Partial<WheelInput> = {}): WheelInput => ({
  deltaX: 0,
  deltaY: 100,
  altKey: false,
  ctrlKey: false,
  shiftKey: false,
  ...over,
});

describe("resolveWheelGesture", () => {
  describe('Scroll wheel: "zoom" (the default)', () => {
    it("a plain vertical scroll zooms", () => {
      expect(resolveWheelGesture(wheel(), "zoom")).toBe("zoom");
      expect(resolveWheelGesture(wheel({ deltaY: -3 }), "zoom")).toBe("zoom");
    });

    it("Shift + scroll pans", () => {
      expect(resolveWheelGesture(wheel({ shiftKey: true }), "zoom")).toBe("pan");
      // Browsers often turn Shift + wheel into a horizontal delta.
      expect(resolveWheelGesture(wheel({ shiftKey: true, deltaX: 100, deltaY: 0 }), "zoom")).toBe("pan");
    });

    it("a mostly sideways scroll (tilt wheel, trackpad swipe left/right) pans", () => {
      expect(resolveWheelGesture(wheel({ deltaX: 40, deltaY: 5 }), "zoom")).toBe("pan");
      expect(resolveWheelGesture(wheel({ deltaX: -40, deltaY: 0 }), "zoom")).toBe("pan");
    });

    it("a mostly vertical diagonal scroll zooms", () => {
      expect(resolveWheelGesture(wheel({ deltaX: 5, deltaY: 40 }), "zoom")).toBe("zoom");
    });

    it("Ctrl + scroll and trackpad pinch (ctrlKey) zoom", () => {
      expect(resolveWheelGesture(wheel({ ctrlKey: true }), "zoom")).toBe("zoom");
      expect(resolveWheelGesture(wheel({ ctrlKey: true, shiftKey: true }), "zoom")).toBe("zoom");
    });
  });

  describe('Scroll wheel: "pan"', () => {
    it("every plain scroll pans, vertical or sideways, with or without Shift", () => {
      expect(resolveWheelGesture(wheel(), "pan")).toBe("pan");
      expect(resolveWheelGesture(wheel({ deltaX: 30, deltaY: 0 }), "pan")).toBe("pan");
      expect(resolveWheelGesture(wheel({ shiftKey: true }), "pan")).toBe("pan");
    });

    it("Ctrl + scroll and pinch still zoom", () => {
      expect(resolveWheelGesture(wheel({ ctrlKey: true }), "pan")).toBe("zoom");
    });
  });

  it("Alt + scroll rotates in either mode, even with Ctrl or Shift", () => {
    for (const mode of ["zoom", "pan"] as const) {
      expect(resolveWheelGesture(wheel({ altKey: true }), mode)).toBe("rotate");
      expect(resolveWheelGesture(wheel({ altKey: true, ctrlKey: true }), mode)).toBe("rotate");
      expect(resolveWheelGesture(wheel({ altKey: true, shiftKey: true }), mode)).toBe("rotate");
    }
  });
});

describe("wheelZoomFactor", () => {
  it("scrolling up / away zooms in, down zooms out, symmetrically", () => {
    const zin = wheelZoomFactor({ deltaY: -100, deltaMode: 0 }, false);
    const zout = wheelZoomFactor({ deltaY: 100, deltaMode: 0 }, false);
    expect(zin).toBeGreaterThan(1);
    expect(zout).toBeLessThan(1);
    expect(zin * zout).toBeCloseTo(1, 10);
  });

  it("one mouse-wheel notch (~100 px) zooms about 1.2x, gentler than Ctrl / pinch", () => {
    const notch = wheelZoomFactor({ deltaY: -100, deltaMode: 0 }, false);
    expect(notch).toBeGreaterThan(1.15);
    expect(notch).toBeLessThan(1.3);
    // The Ctrl + scroll / pinch rate is unchanged from before (exp(0.4)).
    expect(wheelZoomFactor({ deltaY: -100, deltaMode: 0 }, true)).toBeCloseTo(Math.exp(0.4), 10);
  });

  it("a trackpad's small deltas zoom a little each, and add up smoothly", () => {
    const step = wheelZoomFactor({ deltaY: -4, deltaMode: 0 }, false);
    expect(step).toBeGreaterThan(1);
    expect(step).toBeLessThan(1.01);
    // 25 small steps of 4 px = one 100 px notch.
    expect(step ** 25).toBeCloseTo(wheelZoomFactor({ deltaY: -100, deltaMode: 0 }, false), 10);
  });

  it("line- and page-mode deltas (Firefox) are converted to pixels and clamped", () => {
    expect(normalizedWheelDelta(1, 1)).toBe(40);
    expect(normalizedWheelDelta(3, 1)).toBe(100);
    expect(normalizedWheelDelta(-1, 2)).toBe(-100);
    expect(normalizedWheelDelta(5000, 0)).toBe(100);
    // A 3-line Firefox notch zooms no more than a 100 px Chrome notch.
    expect(wheelZoomFactor({ deltaY: -3, deltaMode: 1 }, false)).toBeCloseTo(
      wheelZoomFactor({ deltaY: -100, deltaMode: 0 }, false),
      10,
    );
  });
});

describe("panModePress", () => {
  const press = (over: Partial<Parameters<typeof panModePress>[0]> = {}) =>
    panModePress({
      onEditHandle: false,
      onAnnotation: false,
      placingNodes: false,
      zoomDragModifier: false,
      zoomBoxGesture: false,
      ...over,
    });

  it("a plain press on empty canvas, a prediction or an instance's body pans (a click selects on release)", () => {
    expect(press()).toBe("pan");
    expect(press({ onAnnotation: true })).toBe("pan");
    expect(PAN_CLICK_MAX_MOVE_PX).toBeGreaterThan(0);
  });

  it("edit handles (a user node, the selected box's scale corner) are dragged, as in select mode", () => {
    expect(press({ onEditHandle: true, onAnnotation: true })).toBe("default");
    // With a modifier too: Alt+drag a node moves the instance, Ctrl+drag clones.
    expect(press({ onEditHandle: true, onAnnotation: true, zoomBoxGesture: true })).toBe("default");
    expect(press({ onEditHandle: true, onAnnotation: true, zoomDragModifier: true })).toBe("default");
  });

  it("node placement clicks place nodes, whatever is held", () => {
    expect(press({ placingNodes: true })).toBe("default");
    expect(press({ placingNodes: true, zoomDragModifier: true })).toBe("default");
    expect(press({ placingNodes: true, zoomBoxGesture: true })).toBe("default");
  });

  it("Cmd/Ctrl + drag: on an instance or box it's the select-mode gesture (Ctrl clones); on empty canvas it zooms", () => {
    expect(press({ zoomDragModifier: true, onAnnotation: true })).toBe("default");
    expect(press({ zoomDragModifier: true })).toBe("zoom-drag");
  });

  it("Alt + drag: on an instance or a model's pose it's the select-mode gesture; on empty canvas it draws a zoom box", () => {
    expect(press({ zoomBoxGesture: true, onAnnotation: true })).toBe("default");
    expect(press({ zoomBoxGesture: true })).toBe("zoom-box");
  });
});

describe("pan mode default and migration", () => {
  const merge = (p: unknown) =>
    useAppStore.persist.getOptions().merge!(p, useAppStore.getInitialState()) as AppState;
  const saved = () => JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY) as string).state;

  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState(useAppStore.getInitialState());
  });

  it("a fresh install starts in pan mode with the scroll wheel zooming", () => {
    const s = useAppStore.getInitialState();
    expect(s.defaultToPan).toBe(true);
    expect(s.defaultToPanExplicitlySet).toBe(false);
    expect(s.scrollWheelAction).toBe("zoom");
    expect(getSetting("display.defaultToPan")?.default).toBe(true);
    expect(getSetting("display.scrollWheelAction")?.default).toBe("zoom");
  });

  it("both preferences and the explicit-choice flag are saved", () => {
    expect(PERSISTED_KEYS).toContain("defaultToPan");
    expect(PERSISTED_KEYS).toContain("defaultToPanExplicitlySet");
    expect(PERSISTED_KEYS).toContain("scrollWheelAction");
  });

  it("an older store's saved 'off' (the old default, saved untouched) becomes pan", () => {
    expect(defaultToPanFromPersisted({ defaultToPan: false })).toBe(true);
    const m = merge({ defaultToPan: false });
    expect(m.defaultToPan).toBe(true);
    expect(m.defaultToPanExplicitlySet).toBe(false);
  });

  it("an older store's saved 'on' stays on", () => {
    expect(merge({ defaultToPan: true }).defaultToPan).toBe(true);
  });

  it("a saved choice made since the change is kept, on or off", () => {
    expect(defaultToPanFromPersisted({ defaultToPan: false, defaultToPanExplicitlySet: true })).toBe(false);
    expect(merge({ defaultToPan: false, defaultToPanExplicitlySet: true }).defaultToPan).toBe(false);
    expect(merge({ defaultToPan: true, defaultToPanExplicitlySet: true }).defaultToPan).toBe(true);
  });

  it("a missing or corrupt value takes the default", () => {
    expect(merge({}).defaultToPan).toBe(true);
    expect(merge({ defaultToPan: "yes", defaultToPanExplicitlySet: true }).defaultToPan).toBe(true);
  });

  it("toggle and set (P, the menu, the canvas button, Preferences) mark the choice explicit", () => {
    useAppStore.getState().toggle("defaultToPan");
    expect(useAppStore.getState().defaultToPan).toBe(false);
    expect(useAppStore.getState().defaultToPanExplicitlySet).toBe(true);
    useAppStore.setState(useAppStore.getInitialState());
    useAppStore.getState().set("defaultToPan", true);
    expect(useAppStore.getState().defaultToPanExplicitlySet).toBe(true);
    // Other keys leave it alone.
    useAppStore.setState(useAppStore.getInitialState());
    useAppStore.getState().toggle("showLabels");
    useAppStore.getState().set("markerSize", 6);
    expect(useAppStore.getState().defaultToPanExplicitlySet).toBe(false);
  });

  it("an unknown scroll-wheel value falls back to zoom; a saved choice is kept", () => {
    expect(merge({}).scrollWheelAction).toBe("zoom");
    expect(merge({ scrollWheelAction: "spin" }).scrollWheelAction).toBe("zoom");
    expect(merge({ scrollWheelAction: "pan" }).scrollWheelAction).toBe("pan");
  });

  it("an older saved copy loads as pan on every launch, even after unrelated saves", async () => {
    // What an older build saved for someone who never touched the setting.
    localStorage.setItem(
      PREFERENCES_STORAGE_KEY,
      JSON.stringify({ state: { defaultToPan: false, markerSize: 7 }, version: 0 }),
    );
    await useAppStore.persist.rehydrate();
    expect(useAppStore.getState().defaultToPan).toBe(true);
    expect(useAppStore.getState().markerSize).toBe(7);

    // An unrelated change saves; the next launch is still in pan mode.
    useAppStore.getState().set("markerSize", 8);
    await useAppStore.persist.rehydrate();
    expect(useAppStore.getState().defaultToPan).toBe(true);
    expect(saved().markerSize).toBe(8);
  });

  it("turning pan mode off after the upgrade survives a reload", async () => {
    localStorage.setItem(
      PREFERENCES_STORAGE_KEY,
      JSON.stringify({ state: { defaultToPan: false }, version: 0 }),
    );
    await useAppStore.persist.rehydrate();
    expect(useAppStore.getState().defaultToPan).toBe(true);

    useAppStore.getState().toggle("defaultToPan");
    expect(saved().defaultToPan).toBe(false);
    expect(saved().defaultToPanExplicitlySet).toBe(true);
    await useAppStore.persist.rehydrate();
    expect(useAppStore.getState().defaultToPan).toBe(false);
  });
});
