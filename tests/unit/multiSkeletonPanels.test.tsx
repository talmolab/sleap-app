/**
 * The real Training panel on projects that use several different skeletons:
 * no gate any more — it lists the skeletons Start trains (one run each), and
 * identical duplicate skeletons (old files) see the panel exactly as on main.
 */

import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { useConnectStore } from "@/stores/connectStore";
import { useTrainingStore } from "@/stores/trainingStore";
import type { Labels } from "@talmolab/sleap-io.js";
import {
  makeDuplicateSkeletonProject,
  makeTwoSkeletonProject,
} from "./multiSkeletonFixture";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const { TrainingPanel } = await import("@/components/panels/TrainingPanel");

/** In a browser build the panel needs a connected worker to show its body. */
function renderWith(labels: Labels) {
  useAppStore.getState().setLabels(labels, "p.slp");
  useConnectStore.setState({ connectionStatus: "connected" });
  return render(<TrainingPanel />);
}

afterEach(() => {
  cleanup();
  useAppStore.setState(useAppStore.getInitialState());
  useTrainingStore.setState({ status: "idle", skeletonQueue: null });
});

describe("Training panel on a multi-skeleton project", () => {
  it("shows the panel with one queue row per skeleton instead of a gate", () => {
    renderWith(makeTwoSkeletonProject().labels);
    expect(screen.queryByTestId("multi-skeleton-gate")).toBeNull();
    expect(screen.getByTestId("skeleton-queue")).toBeTruthy();
    expect(screen.getByTestId("skeleton-queue-mouse")).toBeTruthy();
    expect(screen.getByTestId("skeleton-queue-pellet")).toBeTruthy();
  });

  it("shows each skeleton's queue status while a queue runs", () => {
    useTrainingStore.setState({
      status: "running",
      skeletonQueue: {
        current: 0,
        runs: [
          { name: "mouse", tag: "mouse", status: "running", modelDirs: [] },
          { name: "pellet", tag: "pellet", status: "pending", modelDirs: [] },
        ],
      },
    });
    renderWith(makeTwoSkeletonProject().labels);
    expect(screen.getByTestId("skeleton-queue-status-mouse").textContent).toContain("training");
    expect(screen.getByTestId("skeleton-queue-status-pellet").textContent).toContain("waiting");
  });

  // Identical duplicate skeletons aren't "several skeletons": no queue list.
  it("renders the panel unchanged for identical duplicate skeletons", () => {
    renderWith(makeDuplicateSkeletonProject().labels);
    expect(screen.queryByTestId("skeleton-queue")).toBeNull();
  });
});

describe("store-level guard", () => {
  // The panel isn't the only way in (menu, Connect): the store refuses too.
  // A single run would read every skeleton; the queue passes `skeletonRun`.
  it("startTraining without a skeleton run refuses on a multi-skeleton project", async () => {
    useAppStore.getState().setLabels(makeTwoSkeletonProject().labels, "p.slp");
    await useTrainingStore.getState().startTraining();
    expect(useTrainingStore.getState().status).toBe("idle");
  });
});
