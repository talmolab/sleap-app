/**
 * The cleanup dialog lists only unused skeletons / identical copies, removes
 * just the ticked ones, and the Skeleton panel header links to it.
 */

import { describe, it, expect, beforeEach, beforeAll, vi } from "../bun-test";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";

vi.mock("@/lib/notify", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import { useAppStore } from "@/stores/appStore";
import {
  SkeletonCleanupDialog,
  useSkeletonCleanupDialog,
} from "@/components/dialogs/SkeletonCleanupDialog";
import { SkeletonPicker } from "@/components/panels/SkeletonPicker";
import { Skeleton } from "@talmolab/sleap-io.js";
import { makeTwoSkeletonProject } from "./multiSkeletonFixture";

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
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
  useSkeletonCleanupDialog.setState({ open: false, keepActive: true });
});

function withLeftovers() {
  const p = makeTwoSkeletonProject();
  const old = new Skeleton({ nodes: ["x"], name: "old" });
  const spare = new Skeleton({ nodes: ["y", "z"], name: "spare" });
  p.labels.skeletons.push(old, spare);
  useAppStore.getState().setLabels(p.labels, "two.slp");
  return { ...p, old, spare };
}

describe("SkeletonCleanupDialog", () => {
  it("lists only unused skeletons and removes just the ticked ones", async () => {
    const { labels, mouse, pellet, spare } = withLeftovers();
    render(<SkeletonCleanupDialog />);
    act(() => useSkeletonCleanupDialog.getState().show({ keepActive: false }));

    const list = await screen.findByRole("list", { name: "Skeletons to remove" });
    expect(list.textContent).toContain("old");
    expect(list.textContent).toContain("spare");
    expect(list.textContent).not.toContain("mouse");
    expect(screen.getByText(/Stays: mouse, pellet/)).toBeTruthy();

    // Untick "old": only "spare" goes.
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Remove 1 skeleton" }));
    await waitFor(() => expect(labels.skeletons.map((s) => s.name)).toEqual(["mouse", "pellet", "old"]));
    expect(labels.skeletons).not.toContain(spare);
    expect(labels.skeletons).toEqual(expect.arrayContaining([mouse, pellet]));
  });

  it("Keep all changes nothing", async () => {
    const { labels } = withLeftovers();
    render(<SkeletonCleanupDialog />);
    act(() => useSkeletonCleanupDialog.getState().show({ keepActive: false }));
    fireEvent.click(await screen.findByRole("button", { name: "Keep all" }));
    expect(labels.skeletons.length).toBe(4);
    expect(useSkeletonCleanupDialog.getState().open).toBe(false);
  });
});

describe("SkeletonPicker cleanup link", () => {
  it("shows the unused count and opens the dialog", () => {
    withLeftovers();
    render(<SkeletonPicker />);
    const link = screen.getByTestId("skeleton-cleanup-link");
    expect(link.textContent).toContain("2 unused skeletons");
    fireEvent.click(link);
    expect(useSkeletonCleanupDialog.getState().open).toBe(true);
    expect(useSkeletonCleanupDialog.getState().keepActive).toBe(true);
  });

  // Mice + pellets, nothing extra: no link, header as before.
  it("doesn't show for a project whose skeletons are all used", () => {
    const { labels } = makeTwoSkeletonProject();
    useAppStore.getState().setLabels(labels, "two.slp");
    render(<SkeletonPicker />);
    expect(screen.queryByTestId("skeleton-cleanup-link")).toBeNull();
  });
});
