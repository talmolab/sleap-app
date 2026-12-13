/**
 * ViewPanel tests: the quick view controls (overlay toggles, color by) are
 * wired to appStore, and the lasting display preferences that moved to the
 * Preferences window are reached from links that open it at the right
 * setting instead of being edited here too.
 */
import { describe, it, expect, beforeEach, beforeAll, afterEach } from "../bun-test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { ViewPanel } from "@/components/panels/ViewPanel";

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture ??= () => false;
  proto.setPointerCapture ??= () => {};
  proto.releasePointerCapture ??= () => {};
  proto.scrollIntoView ??= () => {};
});

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ open: false, focusId: null, query: "" });
});

afterEach(() => {
  cleanup();
});

describe("ViewPanel controls", () => {
  it("toggles the overlay checkboxes", () => {
    render(<ViewPanel />);

    const cases = [
      ["Show track scores", "showTrackScore"],
      ["Show track names", "showTrackNames"],
      ["Show mean node score", "showMeanNodeScore"],
      ["Show centroids", "showCentroids"],
    ] as const;

    for (const [label, key] of cases) {
      const before = useAppStore.getState()[key];
      const checkbox = screen.getByLabelText(label) as HTMLInputElement;
      expect(checkbox.checked).toBe(before);
      fireEvent.click(checkbox);
      expect(useAppStore.getState()[key]).toBe(!before);
      expect(checkbox.checked).toBe(!before);
    }
  });

  it("greys out track scores, with the reason, while track names are hidden", () => {
    render(<ViewPanel />);
    const scores = screen.getByLabelText("Show track scores") as HTMLInputElement;
    expect(scores.disabled).toBe(false);
    fireEvent.click(screen.getByLabelText("Show track names"));
    expect(useAppStore.getState().showTrackNames).toBe(false);
    expect(scores.disabled).toBe(true);
    expect(scores.closest("label")?.title).toMatch(/Show track names/);
  });

  it("changes what gets a distinct color", () => {
    render(<ViewPanel />);
    const trigger = screen.getByRole("combobox", { name: "Color by" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "Track" }));
    expect(useAppStore.getState().distinctlyColor).toBe("track");
  });

  // Each setting has one place to change it: style, color, trails and the
  // magnifier are in Preferences, not repeated here.
  it("no longer edits style, palette, trail or neighboring-frame settings", () => {
    render(<ViewPanel />);
    for (const label of ["Bold lines", "Crosshair when zoomed", "Fade older trail segments", "Play frames in magnifier"]) {
      expect(screen.queryByLabelText(label)).toBeNull();
    }
    expect(screen.queryByRole("combobox", { name: "Trail node" })).toBeNull();
    // The one slider left is the intensity window's Gamma (per video, not a preference).
    expect(screen.queryAllByRole("slider")).toHaveLength(1);
    expect(screen.getByLabelText("Gamma").contains(screen.getByRole("slider"))).toBe(true);
  });

  it("opens Preferences at the display page and at each moved setting", () => {
    render(<ViewPanel />);
    const cases: [RegExp, string | null, string][] = [
      [/^Display preferences/, null, "display"],
      [/^Style:/, "display.edgeStyle", "display"],
      [/^Color:/, "display.palette", "display"],
      [/^Trails/, "magnifier.trailLength", "magnifier"],
      [/^Magnifier/, "magnifier.show", "magnifier"],
      [/^Visualize neighboring frames/, "magnifier.temporalLoupe", "magnifier"],
    ];
    for (const [name, id, page] of cases) {
      usePreferencesStore.setState({ open: false, focusId: null });
      fireEvent.click(screen.getByRole("button", { name }));
      const s = usePreferencesStore.getState();
      expect({ name: String(name), open: s.open, page: s.page as string, focusId: s.focusId }).toEqual({
        name: String(name),
        open: true,
        page,
        focusId: id,
      });
    }
  });
});

describe("ViewPanel display choices", () => {
  /** A frame with one non-visible node: placed at (1, 1), or with no position. */
  const frameWithNonVisibleNode = (placed: boolean) =>
    ({
      instances: [{ points: [{ xy: placed ? [1, 1] : [Number.NaN, Number.NaN], visible: false }] }],
    }) as never;

  it("asks whose non-visible nodes only while they are shown", () => {
    useAppStore.setState({ showNonVisibleNodes: false });
    render(<ViewPanel />);
    expect(screen.queryByRole("combobox", { name: "Show non-visible nodes for" })).toBeNull();
    fireEvent.click(screen.getByLabelText("Show non-visible nodes"));
    expect(screen.getByRole("combobox", { name: "Show non-visible nodes for" })).toBeTruthy();
  });

  it("picks whose non-visible nodes are drawn", () => {
    render(<ViewPanel />);
    fireEvent.click(screen.getByRole("combobox", { name: "Show non-visible nodes for" }));
    fireEvent.click(screen.getByRole("option", { name: "Selected instance only" }));
    expect(useAppStore.getState().nonVisibleNodesScope).toBe("selected");
  });

  it("says when the frame has no non-visible nodes that could be drawn", () => {
    useAppStore.setState({ labeledFrame: frameWithNonVisibleNode(false) });
    const { unmount } = render(<ViewPanel />);
    expect(screen.queryByText(/None on this frame/)).toBeTruthy();
    unmount();
    useAppStore.setState({ labeledFrame: frameWithNonVisibleNode(true) });
    render(<ViewPanel />);
    expect(screen.queryByText(/None on this frame/)).toBeNull();
  });

  it("toggles Show only the selected instance and says how to pick", () => {
    render(<ViewPanel />);
    expect(screen.queryByText(/Showing the first instance/)).toBeNull();
    fireEvent.click(screen.getByLabelText("Show only the selected instance"));
    expect(useAppStore.getState().showOnlySelectedInstance).toBe(true);
    expect(screen.getByText(/Showing the first instance/)).toBeTruthy();
  });
});
