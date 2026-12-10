/**
 * Smart whole-window drag-and-drop routing (`windowDrop.ts`):
 * - on Welcome (`!projectLoaded`) a dropped video opens straight away as an
 *   untitled project (desktop through the window gate, browser directly) —
 *   no New Project dialog in the way;
 * - a drop that includes a `.slp` keeps today's project-open behavior;
 * - on a loaded project a video still asks "Add video to project?", and a
 *   desktop drop can instead open it in a new window;
 * - `NewProjectDialog` still pre-populates from `newProjectSeedStore` (the
 *   HDF5 dataset chooser hand-off uses it).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, waitFor, act } from "@testing-library/react";
import { Labels } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import {
  useNewProjectSeedStore,
  seedNewProjectWithVideos,
} from "@/stores/newProjectSeedStore";

const mockToast = vi.fn();
const mockRouteSlpDrop = vi.fn(async () => {});
const mockOpenMedia = vi.fn(async () => ({ outcome: "opened" }));
const mockOpenOrFocusMedia = vi.fn(async () => {});
const mockOpenNewInstance = vi.fn(async () => {});
let choiceAnswer: string | null = null;
const mockChoice = vi.fn(async () => choiceAnswer);

vi.mock("@/lib/notify", () => ({
  toast: Object.assign(mockToast, {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));
vi.mock("@/lib/slpDrop", () => ({ routeSlpDrop: mockRouteSlpDrop }));
vi.mock("@/lib/openMedia", () => ({
  openMediaAsProject: mockOpenMedia,
  planHdf5QuickOpen: () => ({ kind: "auto" }),
}));
vi.mock("@/lib/windowRouting", () => ({ openOrFocusMediaPaths: mockOpenOrFocusMedia }));
vi.mock("@/lib/newInstance", () => ({ openNewInstance: mockOpenNewInstance }));
vi.mock("@/stores/choiceStore", () => ({ choiceDialog: mockChoice }));

function resetStores() {
  useAppStore.setState(useAppStore.getInitialState());
  useNewProjectSeedStore.setState({ pendingVideos: [] });
  for (const m of [
    mockToast,
    mockRouteSlpDrop,
    mockOpenMedia,
    mockOpenOrFocusMedia,
    mockOpenNewInstance,
    mockChoice,
  ]) {
    m.mockClear();
  }
  choiceAnswer = null;
}

describe("Welcome drop opens videos immediately", () => {
  beforeEach(() => {
    cleanup();
    resetStores();
  });
  afterEach(cleanup);

  it("routeDroppedPaths opens dropped video paths through the window gate (no dialog)", async () => {
    const { routeDroppedPaths } = await import("@/lib/windowDrop");
    await routeDroppedPaths(["/data/exp/clip.mp4", "/data/exp/flies.avi"]);
    expect(mockOpenOrFocusMedia).toHaveBeenCalledWith([
      "/data/exp/clip.mp4",
      "/data/exp/flies.avi",
    ]);
    expect(useAppStore.getState().newProjectDialogOpen).toBe(false);
    expect(useNewProjectSeedStore.getState().pendingVideos).toHaveLength(0);
  });

  it("routeDroppedPaths also takes raw HDF5 movies and names non-videos it skipped", async () => {
    const { routeDroppedPaths } = await import("@/lib/windowDrop");
    await routeDroppedPaths(["C:\\d\\raw.h5", "C:\\d\\notes.txt"]);
    expect(mockOpenOrFocusMedia).toHaveBeenCalledWith(["C:\\d\\raw.h5"]);
    expect(mockToast).toHaveBeenCalledWith("Skipped notes.txt (not a video or image).");
  });

  it("routeDroppedPaths delegates .slp drops (even mixed with videos) and rejects unsupported files", async () => {
    const { routeDroppedPaths } = await import("@/lib/windowDrop");

    await routeDroppedPaths(["/data/project.slp"]);
    expect(mockRouteSlpDrop).toHaveBeenCalledWith("/data/project.slp");

    await routeDroppedPaths(["/data/clip.mp4", "/data/other.slp"]);
    expect(mockRouteSlpDrop).toHaveBeenLastCalledWith("/data/other.slp");
    expect(mockOpenOrFocusMedia).not.toHaveBeenCalled();

    await routeDroppedPaths(["/data/readme.pdf"]);
    expect(useAppStore.getState().newProjectDialogOpen).toBe(false);
    expect(mockToast).toHaveBeenCalledWith(
      'Can\'t open "readme.pdf" — drop a .slp project or a supported video file.',
    );
  });

  it("routeDroppedFiles opens dropped browser video Files as an untitled project", async () => {
    const { routeDroppedFiles } = await import("@/lib/windowDrop");
    const videoFile = new File(["bytes"], "trial_01.mp4", { type: "video/mp4" });
    await routeDroppedFiles([videoFile]);
    expect(mockOpenMedia).toHaveBeenCalledWith([videoFile]);
    expect(useAppStore.getState().newProjectDialogOpen).toBe(false);
  });

  it("routeDroppedFiles rejects unsupported browser files on Welcome with a clear toast", async () => {
    const { routeDroppedFiles } = await import("@/lib/windowDrop");
    await routeDroppedFiles([new File(["hello"], "sheet.csv")]);
    expect(mockOpenMedia).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(
      'Can\'t open "sheet.csv" — drop a .slp project or a supported video file.',
    );
  });
});

describe("drop on a loaded project", () => {
  beforeEach(() => {
    cleanup();
    resetStores();
    useAppStore.getState().setLabels(new Labels(), "proj.slp", "/p/proj.slp");
  });

  it("desktop: offers Add or Open in new window, and opens all videos in one new window", async () => {
    const { routeDroppedPaths } = await import("@/lib/windowDrop");
    choiceAnswer = "newWindow";
    await routeDroppedPaths(["/v/a.mp4", "/v/b.mp4"]);
    const opts = (mockChoice.mock.calls[0] as unknown as [{ options: { key: string }[] }])[0]
      .options;
    expect(opts.map((o) => o.key)).toEqual(["add", "newWindow"]);
    expect(mockOpenNewInstance).toHaveBeenCalledWith({ files: ["/v/a.mp4", "/v/b.mp4"] });
    // The current project is untouched.
    expect(useAppStore.getState().projectPath).toBe("/p/proj.slp");
    expect(useAppStore.getState().labels!.videos).toHaveLength(0);
  });

  it("browser: only Add (a File can't be handed to another tab)", async () => {
    const { routeDroppedFiles } = await import("@/lib/windowDrop");
    await routeDroppedFiles([new File(["v"], "a.mp4")]);
    const opts = (mockChoice.mock.calls[0] as unknown as [{ options: { key: string }[] }])[0]
      .options;
    expect(opts.map((o) => o.key)).toEqual(["add"]);
    expect(mockOpenMedia).not.toHaveBeenCalled();
  });
});

describe("NewProjectDialog seed hand-off (unchanged)", () => {
  beforeEach(() => {
    cleanup();
    resetStores();
  });
  afterEach(cleanup);

  it("pre-populates from newProjectSeedStore and starts fresh on reopen", async () => {
    const { NewProjectDialog } = await import("@/components/dialogs/NewProjectDialog");
    render(<NewProjectDialog />);

    act(() => {
      seedNewProjectWithVideos([
        { file: new File([], "clip.mp4"), absPath: "/data/exp/clip.mp4" },
      ]);
      useAppStore.getState().setNewProjectDialogOpen(true);
    });
    await waitFor(() => {
      expect(screen.getByText("clip.mp4")).toBeInTheDocument();
    });
    expect(useNewProjectSeedStore.getState().pendingVideos).toHaveLength(0);

    act(() => {
      useAppStore.getState().setNewProjectDialogOpen(false);
    });
    act(() => {
      useAppStore.getState().setNewProjectDialogOpen(true);
    });
    await waitFor(() => {
      expect(screen.queryByText("clip.mp4")).not.toBeInTheDocument();
    });
  });
});
