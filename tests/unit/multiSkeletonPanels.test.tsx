/**
 * The real Training panel on projects that use several different skeletons:
 * no gate any more — it lists the skeletons Start trains (one run each), and
 * identical duplicate skeletons (old files) see the panel exactly as on main.
 */

import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { useConnectStore } from "@/stores/connectStore";
import { emptyModelProgress, useTrainingStore } from "@/stores/trainingStore";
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
  useTrainingStore.getState().reset();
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

  it("lists the skeletons to train with their order and own model types (layout A)", async () => {
    renderWith(makeTwoSkeletonProject().labels);
    // The 1-node pellet starts as Centroid only; the mouse keeps the panel's model type.
    await waitFor(() => expect(screen.getByTestId("skeleton-queue-type-pellet").textContent).toBe("Centroid only"));
    expect(screen.getByTestId("skeleton-queue-type-mouse").textContent).toBe("Top-Down");
    expect(screen.getByTestId("skeleton-queue-position-mouse").textContent).toBe("1");
    expect(screen.getByTestId("skeleton-queue-position-pellet").textContent).toBe("2");
    expect(screen.getByText(/\(2 skeletons, 3 models\)/)).toBeTruthy();
    // Moving the pellet up reorders the training.
    fireEvent.click(screen.getByLabelText("Move pellet up"));
    expect(screen.getByTestId("skeleton-queue-position-pellet").textContent).toBe("1");
    expect(screen.getByTestId("skeleton-queue-position-mouse").textContent).toBe("2");
    // The panel shows the mouse's settings to start with.
    expect(useTrainingStore.getState().settingsSkeleton).toBe("mouse");
  });

  it("shows each skeleton's queue status while a queue runs", () => {
    useTrainingStore.setState({
      status: "running",
      skeletonQueue: {
        current: 0,
        runs: [
          { name: "mouse", tag: "mouse", status: "running", modelDirs: [], pipelineDirs: [], models: [] },
          { name: "pellet", tag: "pellet", status: "pending", modelDirs: [], pipelineDirs: [], models: [] },
        ],
      },
    });
    renderWith(makeTwoSkeletonProject().labels);
    expect(screen.getByTestId("skeleton-queue-status-mouse").textContent).toContain("training");
    expect(screen.getByTestId("skeleton-queue-status-pellet").textContent).toContain("waiting");
  });

  it("shows every skeleton's models after a queue, grouped by skeleton", () => {
    const done = (label: string) => ({ ...emptyModelProgress(label), status: "completed" as const });
    const mouseModels = [done("mouse · Centroid"), done("mouse · Centered Instance")];
    const pelletModels = [done("pellet · Centroid"), done("pellet · Centered Instance")];
    useTrainingStore.setState({
      status: "completed",
      models: pelletModels,
      modelOutputDirs: ["/m/mouse.c", "/m/mouse.ci", "/m/pellet.c", "/m/pellet.ci"],
      skeletonQueue: {
        current: 1,
        runs: [
          { name: "mouse", tag: "mouse", status: "completed", modelDirs: ["/m/mouse.c", "/m/mouse.ci"], pipelineDirs: [], models: mouseModels },
          { name: "pellet", tag: "pellet", status: "completed", modelDirs: ["/m/pellet.c", "/m/pellet.ci"], pipelineDirs: [], models: pelletModels },
        ],
      },
    });
    renderWith(makeTwoSkeletonProject().labels);
    expect(screen.getByText(/4 models for 2 skeletons trained/)).toBeTruthy();
    expect(screen.getByTestId("trained-models-mouse").textContent).toContain("/m/mouse.ci");
    expect(screen.getByTestId("trained-models-pellet").textContent).toContain("/m/pellet.c");
    expect(screen.getByTestId("queue-models-mouse").textContent).toContain("mouse · Centered Instance");
    expect(screen.getByTestId("queue-models-pellet").textContent).toContain("pellet · Centroid");
  });

  // Train Again after a two-skeleton run keeps each skeleton's own settings,
  // the skeleton shown and which skeletons are ticked; the run's summary goes.
  it("Train Again keeps each skeleton's settings and ticks", async () => {
    renderWith(makeTwoSkeletonProject().labels);
    await waitFor(() => expect(screen.getByTestId("skeleton-queue-type-pellet").textContent).toBe("Centroid only"));
    // The mouse (shown) trains Bottom-Up; the pellet is unticked.
    useTrainingStore.getState().setConfig("modelType", "bottom_up");
    await waitFor(() => expect(screen.getByTestId("skeleton-queue-type-mouse").textContent).toBe("Bottom-Up"));
    fireEvent.click(screen.getByLabelText("Train pellet"));
    expect(screen.getByTestId("skeleton-queue-position-pellet").textContent).toBe("–");
    // A two-skeleton run finished.
    useTrainingStore.setState({
      status: "completed",
      skeletonQueue: {
        current: 1,
        runs: [
          { name: "mouse", tag: "mouse", status: "completed", modelDirs: [], pipelineDirs: [], models: [] },
          { name: "pellet", tag: "pellet", status: "completed", modelDirs: [], pipelineDirs: [], models: [] },
        ],
      },
    });
    fireEvent.click(await screen.findByText("Train Again"));

    const st = useTrainingStore.getState();
    expect(st.status).toBe("idle");
    expect(st.skeletonQueue).toBeNull();
    expect(st.settingsSkeleton).toBe("mouse");
    expect(st.config.modelType).toBe("bottom_up");
    expect(st.skeletonSettings.mouse.config.modelType).toBe("bottom_up");
    expect(st.skeletonSettings.pellet.config.modelType).toBe("centroid");
    expect(st.skeletonUnpicked).toEqual(["pellet"]);
    await waitFor(() => expect(screen.getByTestId("skeleton-queue-type-mouse").textContent).toBe("Bottom-Up"));
    expect(screen.getByTestId("skeleton-queue-type-pellet").textContent).toBe("Centroid only");
    expect(screen.getByTestId("skeleton-queue-position-pellet").textContent).toBe("–");
    expect(screen.queryByTestId("skeleton-queue-status-mouse")).toBeNull();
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
