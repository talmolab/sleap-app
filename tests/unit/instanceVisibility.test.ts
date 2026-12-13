import { describe, it, expect } from "../bun-test";
import type { Instance } from "@/types";
import {
  instanceVisible,
  instanceShowsNonVisible,
  focusedInstance,
  nonVisibleNodesDefault,
  countPlacedNonVisibleNodes,
  migrateDisplayMode,
  type DisplayChoices,
  type VisibilitySlice,
} from "@/lib/instanceVisibility";

// Instances are keyed by object identity; plain objects stand in fine here.
const a = { id: "a" } as unknown as Instance;
const b = { id: "b" } as unknown as Instance;
const c = { id: "c" } as unknown as Instance;

function slice(over: Partial<VisibilitySlice> = {}): VisibilitySlice {
  return {
    showInstances: true,
    hiddenInstances: new Set(),
    viewOnlyInstance: null,
    showNonVisibleOverride: new Map(),
    ...over,
  };
}

describe("instanceVisible", () => {
  it("global Show-Instances off hides everything", () => {
    expect(instanceVisible(slice({ showInstances: false }), a)).toBe(false);
  });
  it("view-only shows only that instance", () => {
    const s = slice({ viewOnlyInstance: b });
    expect(instanceVisible(s, a)).toBe(false);
    expect(instanceVisible(s, b)).toBe(true);
  });
  it("hidden set hides listed instances", () => {
    const s = slice({ hiddenInstances: new Set([a]) });
    expect(instanceVisible(s, a)).toBe(false);
    expect(instanceVisible(s, b)).toBe(true);
  });
});

describe("instanceShowsNonVisible", () => {
  it("absent override falls back to the global default", () => {
    expect(instanceShowsNonVisible(slice(), a, true)).toBe(true);
    expect(instanceShowsNonVisible(slice(), a, false)).toBe(false);
  });
  it("per-instance override beats the global default", () => {
    const s = slice({ showNonVisibleOverride: new Map([[a, false]]) });
    expect(instanceShowsNonVisible(s, a, true)).toBe(false);
    expect(instanceShowsNonVisible(s, b, true)).toBe(true);
  });
});

describe("focusedInstance", () => {
  const all = [a, b, c];
  it("is the selected instance when it is on the frame", () => {
    expect(focusedInstance(b, all)).toBe(b);
  });
  it("falls back to the first instance with nothing selected (never blank)", () => {
    expect(focusedInstance(null, all)).toBe(a);
  });
  it("falls back to the first instance for a stale selection", () => {
    const stale = { id: "z" } as unknown as Instance;
    expect(focusedInstance(stale, all)).toBe(a);
  });
  it("is null on an empty frame", () => {
    expect(focusedInstance(b, [])).toBeNull();
  });
});

describe("Show only the selected instance", () => {
  it("draws only the focused instance", () => {
    const s = slice({ showOnlySelectedInstance: true, focusInstance: b });
    expect([a, b, c].map((i) => instanceVisible(s, i))).toEqual([false, true, false]);
  });
  it("wins over the per-instance hide and solo toggles", () => {
    const s = slice({
      showOnlySelectedInstance: true,
      focusInstance: b,
      hiddenInstances: new Set([b]),
      viewOnlyInstance: a,
    });
    expect([a, b, c].map((i) => instanceVisible(s, i))).toEqual([false, true, false]);
  });
  it("Show Instances off still hides everything", () => {
    const s = slice({ showInstances: false, showOnlySelectedInstance: true, focusInstance: b });
    expect(instanceVisible(s, b)).toBe(false);
  });
  it("does nothing for instances of other frames (no focus given)", () => {
    const s = slice({ showOnlySelectedInstance: true });
    expect([a, b, c].map((i) => instanceVisible(s, i))).toEqual([true, true, true]);
  });
  it("off: the per-instance toggles decide again (nothing left behind)", () => {
    const s = slice({ showOnlySelectedInstance: false, focusInstance: b });
    expect([a, b, c].map((i) => instanceVisible(s, i))).toEqual([true, true, true]);
  });
});

describe("Show non-visible nodes for", () => {
  it("all instances: everyone's, while Show Non-Visible Nodes is on", () => {
    const s = slice({ nonVisibleNodesScope: "all", focusInstance: b });
    expect([a, b, c].map((i) => instanceShowsNonVisible(s, i, true))).toEqual([true, true, true]);
    expect([a, b, c].map((i) => instanceShowsNonVisible(s, i, false))).toEqual([false, false, false]);
  });
  it("selected instance only: just the focused instance's", () => {
    const s = slice({ nonVisibleNodesScope: "selected", focusInstance: b });
    expect([a, b, c].map((i) => instanceShowsNonVisible(s, i, true))).toEqual([false, true, false]);
  });
  it("selected instance only, with Show Non-Visible Nodes off: none", () => {
    const s = slice({ nonVisibleNodesScope: "selected", focusInstance: b });
    expect(nonVisibleNodesDefault(s, b, false)).toBe(false);
  });
  it("the per-instance override beats the scope both ways", () => {
    const s = slice({
      nonVisibleNodesScope: "selected",
      focusInstance: b,
      showNonVisibleOverride: new Map([
        [a, true],
        [b, false],
      ]),
    });
    expect([a, b, c].map((i) => instanceShowsNonVisible(s, i, true))).toEqual([true, false, false]);
    // ...and beats Show Non-Visible Nodes being off.
    expect(instanceShowsNonVisible(s, a, false)).toBe(true);
  });
  it("defaults to all instances when no scope is given", () => {
    expect(nonVisibleNodesDefault(slice({ focusInstance: b }), a, true)).toBe(true);
  });
});

describe("countPlacedNonVisibleNodes", () => {
  const pt = (x: number, visible: boolean) => ({ xy: [x, x], visible });
  const inst = (...points: ReturnType<typeof pt>[]) => ({ points }) as unknown as Instance;
  it("counts non-visible nodes that have a position", () => {
    expect(countPlacedNonVisibleNodes([inst(pt(1, false), pt(2, true)), inst(pt(3, false))])).toBe(2);
  });
  it("skips nodes with no position: they can never be drawn", () => {
    expect(countPlacedNonVisibleNodes([inst(pt(Number.NaN, false), pt(2, true))])).toBe(0);
  });
  it("is 0 for no instances", () => {
    expect(countPlacedNonVisibleNodes([])).toBe(0);
  });
});

describe("migrateDisplayMode (saved qcDisplayMode)", () => {
  const defaults: DisplayChoices = {
    showOnlySelectedInstance: false,
    nonVisibleNodesScope: "all",
    showNonVisibleNodes: true,
  };
  it("manual keeps the defaults", () => {
    expect(migrateDisplayMode({ qcDisplayMode: "manual" }, defaults)).toEqual(defaults);
  });
  it("selected_only shows only the selected instance", () => {
    expect(migrateDisplayMode({ qcDisplayMode: "selected_only" }, defaults)).toEqual({
      ...defaults,
      showOnlySelectedInstance: true,
    });
  });
  it("all_visible_only turns Show Non-Visible Nodes off", () => {
    expect(migrateDisplayMode({ qcDisplayMode: "all_visible_only" }, defaults)).toEqual({
      ...defaults,
      showNonVisibleNodes: false,
    });
  });
  it("all_plus_selected_invisible shows the selected instance's only", () => {
    expect(migrateDisplayMode({ qcDisplayMode: "all_plus_selected_invisible" }, defaults)).toEqual({
      ...defaults,
      nonVisibleNodesScope: "selected",
    });
  });
  it("keeps a saved Show Non-Visible Nodes off with a mode that showed some", () => {
    expect(
      migrateDisplayMode({ qcDisplayMode: "all_plus_selected_invisible", showNonVisibleNodes: false }, defaults),
    ).toEqual({ ...defaults, nonVisibleNodesScope: "selected", showNonVisibleNodes: false });
  });
  it("an unknown or missing mode keeps the defaults", () => {
    expect(migrateDisplayMode({ qcDisplayMode: "bogus" }, defaults)).toEqual(defaults);
    expect(migrateDisplayMode({}, defaults)).toEqual(defaults);
  });
  it("new keys, once saved, win over a leftover old mode", () => {
    expect(
      migrateDisplayMode(
        { qcDisplayMode: "selected_only", showOnlySelectedInstance: false, nonVisibleNodesScope: "all" },
        defaults,
      ),
    ).toEqual(defaults);
  });
  it("unusable saved values fall back to the defaults", () => {
    expect(
      migrateDisplayMode(
        { showOnlySelectedInstance: "yes" as unknown as boolean, nonVisibleNodesScope: "some" as unknown as "all" },
        defaults,
      ),
    ).toEqual(defaults);
  });
});
