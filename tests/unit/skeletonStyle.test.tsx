/**
 * Several skeletons on one video (#99 item 3): each skeleton gets its own
 * colour / marker shape, a legend says which is which, and the status bar
 * marks the project. Single-skeleton projects are unchanged.
 */

import { describe, it, expect, beforeEach, beforeAll, vi } from "../bun-test";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";

vi.mock("@/lib/notify", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import { useAppStore } from "@/stores/appStore";
import { useSkeletonOverlayStore } from "@/stores/skeletonOverlayStore";
import {
  SKELETON_COLORS,
  legendEntries,
  skeletonStyles,
  usedSkeletons,
} from "@/lib/skeletonStyle";
import { renderInstances, type RenderedInstance } from "@/canvas/SkeletonRenderer";
import { SkeletonLegend } from "@/components/video/SkeletonLegend";
import { SkeletonCountMarker } from "@/components/layout/SkeletonCountMarker";
import { skeletonColorMode } from "@/hooks/useSkeletonStyles";
import { Labels, Skeleton } from "@talmolab/sleap-io.js";
import {
  makeDuplicateSkeletonProject,
  makeMouseSkeleton,
  makeTwoSkeletonProject,
  placedInstance,
} from "./multiSkeletonFixture";

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

beforeEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
  useSkeletonOverlayStore.setState({ colorBySkeleton: true, showLegend: true });
  localStorage.removeItem("sleap.dev.skeletonLegend");
  localStorage.removeItem("sleap.dev.skeletonColors");
});

describe("skeletonStyles", () => {
  it("is empty for a single skeleton (draws as before)", () => {
    const labels = new Labels({ skeletons: [makeMouseSkeleton()] });
    expect(skeletonStyles(labels, "others").size).toBe(0);
  });

  // An unused extra skeleton doesn't make the overlay "multi".
  it("ignores skeletons no instance uses", () => {
    const { labels, mouse } = makeTwoSkeletonProject();
    labels.labeledFrames.forEach((lf) => {
      lf.instances = lf.instances.filter((i) => i.skeleton === mouse);
    });
    expect(usedSkeletons(labels).map((u) => u.skeleton.name)).toEqual(["mouse"]);
    expect(skeletonStyles(labels, "others").size).toBe(0);
  });

  // Mice (most instances) keep track/instance colours and circles; pellets
  // get their own colour and squares.
  it("others: the main skeleton keeps its colours, the rest get one each", () => {
    const { labels, mouse, pellet } = makeTwoSkeletonProject();
    const styles = skeletonStyles(labels, "others");
    expect(styles.get(mouse)).toMatchObject({ color: null, shape: "circle", instances: 3 });
    expect(styles.get(pellet)).toMatchObject({ color: SKELETON_COLORS[0], shape: "square", instances: 2 });
  });

  it("all: every skeleton gets its own colour", () => {
    const { labels, mouse, pellet } = makeTwoSkeletonProject();
    const styles = skeletonStyles(labels, "all");
    expect(styles.get(mouse)!.color).toEqual(SKELETON_COLORS[0]);
    expect(styles.get(pellet)!.color).toEqual(SKELETON_COLORS[1]);
  });

  it("shape: colours unchanged, shapes differ", () => {
    const { labels, mouse, pellet } = makeTwoSkeletonProject();
    const styles = skeletonStyles(labels, "shape");
    expect(styles.get(pellet)!.color).toBeNull();
    expect(styles.get(mouse)!.shape).not.toBe(styles.get(pellet)!.shape);
  });

  // The skeleton with the most instances keeps circles even when listed second.
  it("picks the primary by instance count, not list order", () => {
    const { labels, mouse, pellet } = makeTwoSkeletonProject();
    labels.skeletons = [pellet, mouse];
    const styles = skeletonStyles(labels, "others");
    expect(styles.get(mouse)!.shape).toBe("circle");
    expect(styles.get(pellet)!.shape).toBe("square");
  });

  // Old files with identical copies are one skeleton: no styling.
  it("treats identical copies as one skeleton", () => {
    const { labels } = makeDuplicateSkeletonProject();
    expect(skeletonStyles(labels, "others").size).toBe(0);
    const pellet = new Skeleton({ nodes: ["centroid"], name: "pellet" });
    labels.skeletons.push(pellet);
    labels.labeledFrames[0].instances.push(placedInstance(pellet, [1, 1]));
    const styles = skeletonStyles(labels, "others");
    expect(styles.get(labels.skeletons[0])).toBe(styles.get(labels.skeletons[1]));
    expect(legendEntries(styles).length).toBe(2);
  });

  it("colour toggle off falls back to shapes only", () => {
    expect(skeletonColorMode(false)).toBe("shape");
    expect(skeletonColorMode(true)).toBe("others");
    localStorage.setItem("sleap.dev.skeletonColors", "all");
    expect(skeletonColorMode(true)).toBe("all");
  });
});

describe("renderer: per-instance marker shape", () => {
  function fakeCtx() {
    const calls: string[] = [];
    const ctx = new Proxy(
      {},
      {
        get: (_t, prop: string) => {
          if (["rect", "arc", "moveTo", "lineTo"].includes(prop)) return () => calls.push(prop);
          if (prop === "measureText") return () => ({ width: 10 });
          if (prop === "globalAlpha") return 1;
          return () => {};
        },
        set: () => true,
      },
    ) as unknown as CanvasRenderingContext2D;
    return { ctx, calls };
  }
  const inst = (shape?: "square"): RenderedInstance => ({
    nodes: [{ x: 5, y: 5, visible: true, complete: true, name: "c" }],
    edges: [],
    color: [255, 0, 0],
    isPredicted: false,
    isSelected: false,
    trackName: null,
    visible: true,
    showNonVisible: true,
    markerShape: shape,
  });

  it("draws a square for an instance that asks for one, circles otherwise", () => {
    const a = fakeCtx();
    renderInstances(a.ctx, [inst("square")], { showLabels: false });
    expect(a.calls).toContain("rect");
    expect(a.calls).not.toContain("arc");
    const b = fakeCtx();
    renderInstances(b.ctx, [inst()], { showLabels: false });
    expect(b.calls).toContain("arc");
  });
});

describe("SkeletonLegend and the status-bar marker", () => {
  function open() {
    const p = makeTwoSkeletonProject();
    useAppStore.getState().setLabels(p.labels, "two.slp");
    return { ...p, styles: skeletonStyles(p.labels, "others") };
  }

  it("lists each skeleton with its count on this frame", () => {
    const { f0, styles } = open();
    render(<SkeletonLegend styles={styles} frame={f0} />);
    const rows = screen.getAllByTestId("skeleton-legend-row").map((r) => r.textContent);
    expect(rows).toEqual(["mouse2", "pellet1"]);
    expect(screen.getByTestId("skeleton-legend").dataset.placement).toBe("top-left");
  });

  it("renders nothing for a single skeleton", () => {
    render(<SkeletonLegend styles={new Map()} frame={null} />);
    expect(screen.queryByTestId("skeleton-legend")).toBeNull();
  });

  it("palette toggles skeleton colours; ✕ hides it", () => {
    const { f0, styles } = open();
    render(<SkeletonLegend styles={styles} frame={f0} />);
    fireEvent.click(screen.getByRole("button", { name: "Use instance colours" }));
    expect(useSkeletonOverlayStore.getState().colorBySkeleton).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Hide skeleton legend" }));
    expect(useSkeletonOverlayStore.getState().showLegend).toBe(false);
  });

  it("moves to the status bar with the dev switch", () => {
    localStorage.setItem("sleap.dev.skeletonLegend", "status-bar");
    const { f0, styles } = open();
    render(<SkeletonLegend styles={styles} frame={f0} />);
    expect(screen.queryByTestId("skeleton-legend")).toBeNull();
    act(() => useAppStore.setState({ labeledFrame: f0 }));
    render(<SkeletonCountMarker />);
    expect(screen.getByTestId("skeleton-legend-inline").textContent).toContain("pellet");
  });

  it("status bar marks a multi-skeleton project and reopens the legend", () => {
    open();
    useSkeletonOverlayStore.setState({ showLegend: false });
    render(<SkeletonCountMarker />);
    const marker = screen.getByTestId("skeleton-count-marker");
    expect(marker.textContent).toContain("2 skeletons");
    fireEvent.click(marker);
    expect(useSkeletonOverlayStore.getState().showLegend).toBe(true);
    expect(useAppStore.getState().sidebarOpenPanels).toContain("skeleton");
  });

  it("no marker for one skeleton", () => {
    useAppStore.getState().setLabels(new Labels({ skeletons: [makeMouseSkeleton()] }), "one.slp");
    render(<SkeletonCountMarker />);
    expect(screen.queryByTestId("skeleton-count-marker")).toBeNull();
  });
});
