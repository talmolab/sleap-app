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
import { BoundingBox, Track, type Labels } from "@talmolab/sleap-io.js";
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
    // The 1-node pellet starts as Centroid Only; the mouse keeps the panel's model type.
    await waitFor(() => expect(screen.getByTestId("skeleton-queue-type-pellet").textContent).toBe("Poses · Centroid Only"));
    expect(screen.getByTestId("skeleton-queue-type-mouse").textContent).toBe("Poses · Top-Down");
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

  // Identical duplicate skeletons aren't "several skeletons": no queue list.
  it("renders the panel unchanged for identical duplicate skeletons", () => {
    renderWith(makeDuplicateSkeletonProject().labels);
    expect(screen.queryByTestId("skeleton-queue")).toBeNull();
  });
});

describe("store-level guard", () => {
  // The panel isn't the only way in (menu, Connect): the store refuses too.
  // A single run would read every skeleton; the queue passes `targetRun`.
  it("startTraining without a skeleton run refuses on a multi-skeleton project", async () => {
    useAppStore.getState().setLabels(makeTwoSkeletonProject().labels, "p.slp");
    await useTrainingStore.getState().startTraining();
    expect(useTrainingStore.getState().status).toBe("idle");
  });
});

describe("Training panel: the box row", () => {
  /** One mouse skeleton with poses, plus pellet and cup boxes. */
  function mouseAndBoxes(): Labels {
    const { labels } = makeTwoSkeletonProject();
    for (const lf of labels.labeledFrames) lf.instances = lf.instances.filter((i) => i.skeleton.name === "mouse");
    labels.skeletons.splice(1, 1);
    labels.labeledFrames[0].bboxes.push(BoundingBox.fromXywh(10, 10, 20, 20, { category: "pellet" }));
    labels.labeledFrames[1].bboxes.push(BoundingBox.fromXywh(50, 10, 20, 20, { category: "cup" }));
    return labels;
  }

  it("beside one skeleton it starts unticked (one run, as before); ticking it queues two targets", async () => {
    renderWith(mouseAndBoxes());
    expect(screen.getByText("Targets to train")).toBeTruthy();
    expect(screen.getByTestId("skeleton-queue-boxes")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("skeleton-queue-type-boxes").textContent).toBe("Boxes · Box Detector"));
    expect(screen.getByTestId("skeleton-queue-position-boxes").textContent).toBe("–");
    expect(screen.queryByText(/2 targets/)).toBeNull();
    fireEvent.click(screen.getByLabelText("Train Boxes"));
    expect(screen.getByTestId("skeleton-queue-position-boxes").textContent).toBe("2");
    expect(screen.getByText(/\(2 targets, 3 models\)/)).toBeTruthy();
  });

  it("picks the categories its detector learns (all by default, at least one)", () => {
    renderWith(mouseAndBoxes());
    const row = screen.getByTestId("skeleton-queue-categories-boxes");
    expect(row.textContent).toContain("pellet");
    expect(row.textContent).toContain("cup");
    fireEvent.click(screen.getByLabelText("Learn cup"));
    expect(useTrainingStore.getState().skeletonSettings.boxes?.categories).toEqual(["pellet"]);
    // The last one left can't be unticked.
    expect((screen.getByLabelText("Learn pellet") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Learn cup"));
    expect(useTrainingStore.getState().skeletonSettings.boxes?.categories).toBeNull();
  });
});

describe("Training panel: a row's Re-ID run", () => {
  /** mouse + pellet, the mice on tracks. */
  function tracked(): Labels {
    const p = makeTwoSkeletonProject();
    const a = new Track("a");
    const b = new Track("b");
    p.labels.tracks.push(a, b);
    const mice = p.f0.instances.filter((i) => i.skeleton === p.mouse);
    mice[0].track = a;
    mice[1].track = b;
    p.f10.instances.filter((i) => i.skeleton === p.mouse)[0].track = a;
    return p.labels;
  }

  it("ticking Re-ID adds a sub-row under its row and one more model, not one more target", async () => {
    renderWith(tracked());
    await waitFor(() => expect(screen.getByText(/\(2 skeletons, 3 models\)/)).toBeTruthy());
    expect(screen.queryByTestId("skeleton-queue-mouse.reid")).toBeNull();
    fireEvent.click(screen.getByLabelText("Train a Re-ID model for mouse"));
    expect(useTrainingStore.getState().skeletonSettings.mouse?.reid).toBe(true);
    await waitFor(() =>
      expect(screen.getByTestId("skeleton-queue-type-mouse.reid").textContent).toBe("Embeddings · Re-ID Embedding"),
    );
    expect(screen.getByText(/\(2 skeletons, 4 models\)/)).toBeTruthy();
    // It moves with its row: no move buttons, and the rows keep their places.
    expect(screen.queryByLabelText("Move mouse · Re-ID up")).toBeNull();
    expect(screen.getByTestId("skeleton-queue-position-pellet").textContent).toBe("2");
    // Unticking its row drops it too.
    fireEvent.click(screen.getByLabelText("Train mouse"));
    await waitFor(() => expect(screen.getByText(/\(1 skeleton, 1 model\)/)).toBeTruthy());
  });

  it("without tracks it says why it can't train", () => {
    renderWith(makeTwoSkeletonProject().labels);
    fireEvent.click(screen.getByLabelText("Train a Re-ID model for mouse"));
    expect(screen.getByTestId("skeleton-queue-mouse.reid").textContent).toMatch(/learns from tracks/);
  });
});
