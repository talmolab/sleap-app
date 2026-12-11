/**
 * Instances panel on a project with several skeletons (mice + pellets): rows
 * are grouped (or labeled) by skeleton; single-skeleton projects keep the
 * flat list unchanged.
 */
import { describe, it, expect, beforeEach, beforeAll, vi } from "../bun-test";
import { act, render, screen, cleanup, fireEvent } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { Labels } from "@talmolab/sleap-io.js";
import {
  groupInstancesBySkeleton,
  projectUsesSeveralSkeletons,
  rangeInRowOrder,
} from "@/lib/instanceGroups";
import {
  makeDuplicateSkeletonProject,
  makeMouseSkeleton,
  makeTwoSkeletonProject,
  placedInstance,
} from "./multiSkeletonFixture";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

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
  localStorage.removeItem("sleap.dev.instanceGrouping");
});

describe("instanceGroups helpers", () => {
  it("detects instances of different skeletons", () => {
    expect(projectUsesSeveralSkeletons(makeTwoSkeletonProject().labels)).toBe(true);
    expect(projectUsesSeveralSkeletons(new Labels({ skeletons: [makeMouseSkeleton()] }))).toBe(false);
  });

  // Identical copies (old files) and unused skeletons don't count.
  it("ignores identical copies and unused skeletons", () => {
    expect(projectUsesSeveralSkeletons(makeDuplicateSkeletonProject().labels)).toBe(false);
    const { labels, mouse } = makeTwoSkeletonProject();
    for (const lf of labels.labeledFrames) lf.instances = lf.instances.filter((i) => i.skeleton === mouse);
    expect(projectUsesSeveralSkeletons(labels)).toBe(false);
  });

  it("groups a frame's rows in skeleton-list order", () => {
    const { labels, f0, pellet, mouse } = makeTwoSkeletonProject();
    // Pellet first on the frame: groups still follow labels.skeletons.
    f0.instances.unshift(placedInstance(pellet, [5, 5]));
    const groups = groupInstancesBySkeleton(f0.instances, labels.skeletons);
    expect(groups.map((g) => [g.name, g.indices])).toEqual([
      ["mouse", [1, 2]],
      ["pellet", [0, 3]],
    ]);
    expect(groups[0].skeleton).toBe(mouse);
  });

  it("shift ranges follow the rows as shown", () => {
    expect(rangeInRowOrder([1, 2, 0, 3], 2, 3)).toEqual([2, 0, 3]);
    expect(rangeInRowOrder([1, 2, 0, 3], 3, 1)).toEqual([3, 0, 2, 1]);
    expect(rangeInRowOrder([0, 1, 2], 0, 2)).toEqual([0, 1, 2]);
  });
});

describe("Instances panel", () => {
  async function renderPanel(labels: Labels, video: Labels["videos"][number]) {
    useAppStore.setState({ labels, video, frameIdx: 0 });
    const { InstancesPanel } = await import("@/components/panels/InstancesPanel");
    render(<InstancesPanel />);
  }

  it("shows a header per skeleton with its rows", async () => {
    const { labels, video } = makeTwoSkeletonProject();
    await renderPanel(labels, video);
    const headers = screen.getAllByTestId("instance-skeleton-group").map((h) => h.textContent);
    expect(headers).toEqual(["mouse · 2", "pellet · 1"]);
    expect(screen.getAllByRole("row")).toHaveLength(1 + 2 + 3); // head + 2 headers + 3 rows
  });

  it("uses a Skeleton column with the dev switch", async () => {
    localStorage.setItem("sleap.dev.instanceGrouping", "column");
    const { labels, video } = makeTwoSkeletonProject();
    await renderPanel(labels, video);
    expect(screen.queryByTestId("instance-skeleton-group")).toBeNull();
    expect(screen.getByText("Skeleton")).toBeInTheDocument();
    expect(screen.getAllByTestId("instance-skeleton-cell").map((c) => c.textContent)).toEqual([
      "mouse",
      "mouse",
      "pellet",
    ]);
  });

  // Single skeleton: no headers, no column — today's list.
  it("leaves single-skeleton projects unchanged", async () => {
    const { labels, video } = makeDuplicateSkeletonProject();
    await renderPanel(labels, video);
    expect(screen.queryByTestId("instance-skeleton-group")).toBeNull();
    expect(screen.queryByText("Skeleton")).toBeNull();
    expect(screen.getAllByRole("row")).toHaveLength(1 + 2);
  });

  it("folds a skeleton's group shut and open, and the fold stays across frames", async () => {
    const { labels, video } = makeTwoSkeletonProject();
    await renderPanel(labels, video);
    const header = () => screen.getByRole("button", { name: /pellet/i });
    expect(header()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(header());
    expect(header()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByRole("row")).toHaveLength(1 + 2 + 2); // pellet row hidden
    act(() => useAppStore.setState({ frameIdx: 0, editSeq: (useAppStore.getState().editSeq ?? 0) + 1 } as never));
    expect(header()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(header());
    expect(screen.getAllByRole("row")).toHaveLength(1 + 2 + 3);
  });

  // Shift+click selects what's between on screen, across a group header.
  it("shift-click selects the rows shown between", async () => {
    const { labels, video, f0, pellet } = makeTwoSkeletonProject();
    f0.instances.unshift(placedInstance(pellet, [5, 5])); // [pellet, mouse, mouse, pellet]
    await renderPanel(labels, video);
    const rows = screen.getAllByRole("row").filter((r) => !r.dataset.testid && r.closest("tbody"));
    // Shown: mouse(1), mouse(2), pellet(0), pellet(3). Click the 2nd mouse, shift the 1st pellet.
    fireEvent.click(rows[1]);
    fireEvent.click(rows[2], { shiftKey: true });
    expect(useAppStore.getState().instance).toBe(f0.instances[2]);
    expect(useAppStore.getState().mergePartner).toBe(f0.instances[0]);
  });
});
