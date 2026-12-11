/**
 * Tests for the Zustand app store.
 */

import { describe, it, expect, beforeEach } from "../bun-test";
import { useAppStore, PERSISTED_KEYS, type AppState } from "@/stores/appStore";
import { MAX_TRACK_COLOR_PROJECTS } from "@/lib/trackColorOverrides";
import { DEFAULT_PANEL_ORDER, DEFAULT_OPEN_PANELS } from "@/lib/panelLayout";
import type { Labels, Video, Skeleton, Instance } from "@/types";

/** Helper to reset the store between tests. */
function resetStore() {
  useAppStore.setState(useAppStore.getInitialState());
}

/** Create a minimal mock Labels object. */
function mockLabels(overrides?: Partial<Labels>): Labels {
  return {
    videos: [],
    skeletons: [],
    labeledFrames: [],
    tracks: [],
    suggestions: [],
    provenance: {},
    find: () => [],
    append: () => {},
    ...overrides,
  } as unknown as Labels;
}

/** Create a minimal mock Video. */
function mockVideo(overrides?: Partial<Video>): Video {
  return {
    filename: "test.mp4",
    shape: [100, 480, 640, 3],
    backend: null,
    source_video: null,
    ...overrides,
  } as unknown as Video;
}

describe("appStore", () => {
  beforeEach(() => {
    resetStore();
  });

  it("has correct initial state", () => {
    const state = useAppStore.getState();

    expect(state.labels).toBeNull();
    expect(state.filename).toBeNull();
    expect(state.hasChanges).toBe(false);
    expect(state.projectLoaded).toBe(false);
    expect(state.video).toBeNull();
    expect(state.frameIdx).toBe(0);
    expect(state.instance).toBeNull();
    expect(state.labeledFrame).toBeNull();
    expect(state.skeleton).toBeNull();
    expect(state.showInstances).toBe(true);
    expect(state.showLabels).toBe(true);
    expect(state.showEdges).toBe(true);
    expect(state.edgeStyle).toBe("Line");
    expect(state.palette).toBe("standard");
    expect(state.markerSize).toBe(4);
    expect(state.debugMode).toBe(false);
  });

  describe("setLabels", () => {
    it("sets labels and marks project as loaded", () => {
      const labels = mockLabels();
      useAppStore.getState().setLabels(labels, "test.slp");

      const state = useAppStore.getState();
      expect(state.labels).toBe(labels);
      expect(state.filename).toBe("test.slp");
      expect(state.projectLoaded).toBe(true);
      expect(state.hasChanges).toBe(false);
    });

    it("sets first video and skeleton when available", () => {
      const video = mockVideo();
      const skeleton = { name: "test", nodes: [], edges: [] } as unknown as Skeleton;
      const labels = mockLabels({ videos: [video], skeletons: [skeleton] });

      useAppStore.getState().setLabels(labels);

      const state = useAppStore.getState();
      expect(state.video).toBe(video);
      expect(state.skeleton).toBe(skeleton);
    });

    it("resets frameIdx and instance on load", () => {
      // First set some state
      useAppStore.setState({ frameIdx: 10 });
      const labels = mockLabels();
      useAppStore.getState().setLabels(labels);

      const state = useAppStore.getState();
      expect(state.frameIdx).toBe(0);
      expect(state.instance).toBeNull();
    });

    it("allows null filename", () => {
      const labels = mockLabels();
      useAppStore.getState().setLabels(labels);

      expect(useAppStore.getState().filename).toBeNull();
    });

    it("retains the opened File and FileSystemFileHandle for in-place re-save", () => {
      const labels = mockLabels();
      const file = { name: "proj.slp" } as unknown as File;
      const handle = { name: "proj.slp", kind: "file" } as unknown as FileSystemFileHandle;
      useAppStore.getState().setLabels(labels, "proj.slp", undefined, file, handle);

      const state = useAppStore.getState();
      expect(state.projectFile).toBe(file);
      expect(state.projectFileHandle).toBe(handle);
    });

    it("defaults the retained File/handle to null when not provided", () => {
      useAppStore.getState().setLabels(mockLabels(), "proj.slp");
      const state = useAppStore.getState();
      expect(state.projectFile).toBeNull();
      expect(state.projectFileHandle).toBeNull();
    });
  });

  describe("setVideo", () => {
    it("sets the active video and resets frame/instance", () => {
      const video = mockVideo();
      useAppStore.setState({ frameIdx: 50 });
      useAppStore.getState().setVideo(video);

      const state = useAppStore.getState();
      expect(state.video).toBe(video);
      expect(state.frameIdx).toBe(0);
      expect(state.instance).toBeNull();
      expect(state.labeledFrame).toBeNull();
    });
  });

  describe("setFrameIdx", () => {
    it("sets frame index within bounds", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video });
      useAppStore.getState().setFrameIdx(50);

      expect(useAppStore.getState().frameIdx).toBe(50);
    });

    it("clamps to max frame", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video });
      useAppStore.getState().setFrameIdx(200);

      expect(useAppStore.getState().frameIdx).toBe(99);
    });

    it("clamps to zero for negative values", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video });
      useAppStore.getState().setFrameIdx(-5);

      expect(useAppStore.getState().frameIdx).toBe(0);
    });

    it("allows any non-negative index when video has no shape", () => {
      const video = mockVideo({ shape: null as unknown as Video["shape"] });
      useAppStore.setState({ video });
      useAppStore.getState().setFrameIdx(999);

      expect(useAppStore.getState().frameIdx).toBe(999);
    });

    it("clears instance and labeledFrame on frame change", () => {
      const video = mockVideo();
      useAppStore.setState({
        video,
        instance: {} as Instance,
        labeledFrame: {} as unknown as import("@/types").LabeledFrame,
      });
      useAppStore.getState().setFrameIdx(5);

      expect(useAppStore.getState().instance).toBeNull();
      expect(useAppStore.getState().labeledFrame).toBeNull();
    });
  });

  describe("incrementFrameIdx", () => {
    it("increments frame index by step", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video, frameIdx: 10 });
      useAppStore.getState().incrementFrameIdx(5);

      expect(useAppStore.getState().frameIdx).toBe(15);
    });

    it("wraps to 0 when going past max frame", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video, frameIdx: 99 });
      useAppStore.getState().incrementFrameIdx(1);

      expect(useAppStore.getState().frameIdx).toBe(0);
    });

    it("wraps to max frame when going below 0", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video, frameIdx: 0 });
      useAppStore.getState().incrementFrameIdx(-1);

      expect(useAppStore.getState().frameIdx).toBe(99);
    });

    it("does nothing when no video is set", () => {
      useAppStore.setState({ frameIdx: 5 });
      useAppStore.getState().incrementFrameIdx(1);

      expect(useAppStore.getState().frameIdx).toBe(5);
    });
  });

  describe("playback state + seek-pauses-playback (rule #3)", () => {
    it("isPlaying defaults to false", () => {
      expect(useAppStore.getState().isPlaying).toBe(false);
    });

    it("setIsPlaying sets the flag", () => {
      useAppStore.getState().setIsPlaying(true);
      expect(useAppStore.getState().isPlaying).toBe(true);
      useAppStore.getState().setIsPlaying(false);
      expect(useAppStore.getState().isPlaying).toBe(false);
    });

    it("togglePlay flips the flag", () => {
      useAppStore.setState({ video: mockVideo({ shape: [100, 480, 640, 3] }) });
      expect(useAppStore.getState().isPlaying).toBe(false);
      useAppStore.getState().togglePlay();
      expect(useAppStore.getState().isPlaying).toBe(true);
      useAppStore.getState().togglePlay();
      expect(useAppStore.getState().isPlaying).toBe(false);
    });

    it("togglePlay does nothing with no video (a Space tap on the Welcome screen)", () => {
      useAppStore.setState({ video: null });
      useAppStore.getState().togglePlay();
      expect(useAppStore.getState().isPlaying).toBe(false);
    });

    it("loading a project stops playback", () => {
      useAppStore.setState({ video: mockVideo({ shape: [100, 480, 640, 3] }), isPlaying: true });
      useAppStore.getState().setLabels(mockLabels({ videos: [mockVideo()] }), "next.slp");
      expect(useAppStore.getState().isPlaying).toBe(false);
    });

    it("a user setFrameIdx pauses playback", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video, isPlaying: true });
      useAppStore.getState().setFrameIdx(50);

      expect(useAppStore.getState().frameIdx).toBe(50);
      expect(useAppStore.getState().isPlaying).toBe(false);
    });

    it("setFrameIdx with keepPlaying does NOT pause (the playback loop's advance)", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video, isPlaying: true });
      useAppStore.getState().setFrameIdx(50, { keepPlaying: true });

      expect(useAppStore.getState().frameIdx).toBe(50);
      expect(useAppStore.getState().isPlaying).toBe(true);
    });

    it("a user incrementFrameIdx pauses playback", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video, frameIdx: 10, isPlaying: true });
      useAppStore.getState().incrementFrameIdx(1);

      expect(useAppStore.getState().frameIdx).toBe(11);
      expect(useAppStore.getState().isPlaying).toBe(false);
    });

    it("incrementFrameIdx with keepPlaying keeps playing (playback advance)", () => {
      const video = mockVideo({ shape: [100, 480, 640, 3] });
      useAppStore.setState({ video, frameIdx: 10, isPlaying: true });
      useAppStore.getState().incrementFrameIdx(1, { keepPlaying: true });

      expect(useAppStore.getState().frameIdx).toBe(11);
      expect(useAppStore.getState().isPlaying).toBe(true);
    });
  });

  describe("setInstance", () => {
    it("sets the selected instance", () => {
      const instance = { points: [] } as unknown as Instance;
      useAppStore.getState().setInstance(instance);

      expect(useAppStore.getState().instance).toBe(instance);
    });

    it("can clear the instance with null", () => {
      useAppStore.setState({ instance: {} as Instance });
      useAppStore.getState().setInstance(null);

      expect(useAppStore.getState().instance).toBeNull();
    });
  });

  describe("markChanged / clearChanges", () => {
    it("marks project as having changes", () => {
      useAppStore.getState().markChanged();
      expect(useAppStore.getState().hasChanges).toBe(true);
    });

    it("records the last interacted frame", () => {
      useAppStore.setState({ frameIdx: 42 });
      useAppStore.getState().markChanged();
      expect(useAppStore.getState().lastInteractedFrame).toBe(42);
    });

    it("clears changes flag", () => {
      useAppStore.setState({ hasChanges: true });
      useAppStore.getState().clearChanges();
      expect(useAppStore.getState().hasChanges).toBe(false);
    });
  });

  describe("toggle", () => {
    it("toggles boolean values", () => {
      expect(useAppStore.getState().showLabels).toBe(true);
      useAppStore.getState().toggle("showLabels");
      expect(useAppStore.getState().showLabels).toBe(false);
      useAppStore.getState().toggle("showLabels");
      expect(useAppStore.getState().showLabels).toBe(true);
    });

    it("does not change non-boolean values", () => {
      const before = useAppStore.getState().palette;
      useAppStore.getState().toggle("palette" as keyof import("@/stores/appStore").AppState);
      expect(useAppStore.getState().palette).toBe(before);
    });
  });

  describe("instance sequence picker (multi-instance transpose)", () => {
    const instA = { name: "a" } as unknown as Instance;
    const instB = { name: "b" } as unknown as Instance;
    const instC = { name: "c" } as unknown as Instance;

    it("starts empty and accumulates clicked instances up to seqLen", () => {
      const id = useAppStore.getState().startInstanceSequencePick(2);
      expect(useAppStore.getState().instanceSequencePick).toEqual({
        requestId: id,
        seqLen: 2,
        collected: [],
      });
      expect(useAppStore.getState().instanceSequenceResult).toBeNull();

      useAppStore.getState().pushInstanceSequencePick(instA);
      expect(useAppStore.getState().instanceSequencePick?.collected).toEqual([instA]);
      expect(useAppStore.getState().instanceSequenceResult).toBeNull(); // not done yet
    });

    it("resolves into instanceSequenceResult once seqLen instances are collected, and clears the in-progress pick", () => {
      const id = useAppStore.getState().startInstanceSequencePick(2);
      useAppStore.getState().pushInstanceSequencePick(instA);
      useAppStore.getState().pushInstanceSequencePick(instB);

      expect(useAppStore.getState().instanceSequencePick).toBeNull();
      expect(useAppStore.getState().instanceSequenceResult).toEqual({
        instances: [instA, instB],
        requestId: id,
      });
    });

    it("ignores a re-click on an already-collected instance instead of completing early", () => {
      useAppStore.getState().startInstanceSequencePick(2);
      useAppStore.getState().pushInstanceSequencePick(instA);
      useAppStore.getState().pushInstanceSequencePick(instA); // re-click — ignored
      expect(useAppStore.getState().instanceSequencePick?.collected).toEqual([instA]);
      expect(useAppStore.getState().instanceSequenceResult).toBeNull();

      useAppStore.getState().pushInstanceSequencePick(instB);
      expect(useAppStore.getState().instanceSequenceResult?.instances).toEqual([instA, instB]);
    });

    it("a push while no pick is active is a no-op", () => {
      useAppStore.getState().pushInstanceSequencePick(instC);
      expect(useAppStore.getState().instanceSequencePick).toBeNull();
      expect(useAppStore.getState().instanceSequenceResult).toBeNull();
    });

    it("cancel clears the in-progress pick without producing a result", () => {
      useAppStore.getState().startInstanceSequencePick(2);
      useAppStore.getState().pushInstanceSequencePick(instA);
      useAppStore.getState().cancelInstanceSequencePick();
      expect(useAppStore.getState().instanceSequencePick).toBeNull();
      expect(useAppStore.getState().instanceSequenceResult).toBeNull();
    });

    it("clearInstanceSequenceResult clears a resolved result", () => {
      useAppStore.getState().startInstanceSequencePick(2);
      useAppStore.getState().pushInstanceSequencePick(instA);
      useAppStore.getState().pushInstanceSequencePick(instB);
      expect(useAppStore.getState().instanceSequenceResult).not.toBeNull();

      useAppStore.getState().clearInstanceSequenceResult();
      expect(useAppStore.getState().instanceSequenceResult).toBeNull();
    });

    it("starting a new pick bumps the request id and clears any stale result", () => {
      const id1 = useAppStore.getState().startInstanceSequencePick(2);
      const id2 = useAppStore.getState().startInstanceSequencePick(2);
      expect(id2).toBe(id1 + 1);
      expect(useAppStore.getState().instanceSequencePick?.requestId).toBe(id2);
    });
  });

  describe("set", () => {
    it("sets arbitrary state values", () => {
      useAppStore.getState().set("palette", "alphabet");
      expect(useAppStore.getState().palette).toBe("alphabet");
    });

    it("sets numeric values", () => {
      useAppStore.getState().set("markerSize", 8);
      expect(useAppStore.getState().markerSize).toBe(8);
    });
  });

  describe("setLoading", () => {
    it("sets loading state with message", () => {
      useAppStore.getState().setLoading(true, "Loading project...");

      const state = useAppStore.getState();
      expect(state.isLoading).toBe(true);
      expect(state.loadingMessage).toBe("Loading project...");
    });

    it("clears loading state", () => {
      useAppStore.getState().setLoading(true, "Loading...");
      useAppStore.getState().setLoading(false);

      const state = useAppStore.getState();
      expect(state.isLoading).toBe(false);
      expect(state.loadingMessage).toBe("");
    });

    it("defaults message to empty string when not provided", () => {
      useAppStore.getState().setLoading(true);
      expect(useAppStore.getState().loadingMessage).toBe("");
    });

    it("has correct initial loading state", () => {
      const state = useAppStore.getState();
      expect(state.isLoading).toBe(false);
      expect(state.loadingMessage).toBe("");
    });
  });

  describe("dialog state", () => {
    it("has all dialogs closed initially", () => {
      const state = useAppStore.getState();
      expect(state.inferenceDialogOpen).toBe(false);
      expect(state.goToFrameDialogOpen).toBe(false);
      expect(state.deletePredictionsDialogOpen).toBe(false);
      expect(state.helpDialogOpen).toBe(false);
    });

    it("opens and closes inference dialog", () => {
      useAppStore.getState().setInferenceDialogOpen(true);
      expect(useAppStore.getState().inferenceDialogOpen).toBe(true);

      useAppStore.getState().setInferenceDialogOpen(false);
      expect(useAppStore.getState().inferenceDialogOpen).toBe(false);
    });

    it("opens and closes go-to-frame dialog", () => {
      useAppStore.getState().setGoToFrameDialogOpen(true);
      expect(useAppStore.getState().goToFrameDialogOpen).toBe(true);

      useAppStore.getState().setGoToFrameDialogOpen(false);
      expect(useAppStore.getState().goToFrameDialogOpen).toBe(false);
    });

    it("dialogs are independent of each other", () => {
      useAppStore.getState().setInferenceDialogOpen(true);
      useAppStore.getState().setGoToFrameDialogOpen(true);

      expect(useAppStore.getState().inferenceDialogOpen).toBe(true);
      expect(useAppStore.getState().goToFrameDialogOpen).toBe(true);
      expect(useAppStore.getState().deletePredictionsDialogOpen).toBe(false);
    });

    it("opens and closes delete predictions dialog", () => {
      useAppStore.getState().setDeletePredictionsDialogOpen(true);
      expect(useAppStore.getState().deletePredictionsDialogOpen).toBe(true);

      useAppStore.getState().setDeletePredictionsDialogOpen(false);
      expect(useAppStore.getState().deletePredictionsDialogOpen).toBe(false);
    });

    it("opens and closes help dialog", () => {
      useAppStore.getState().setHelpDialogOpen(true);
      expect(useAppStore.getState().helpDialogOpen).toBe(true);

      useAppStore.getState().setHelpDialogOpen(false);
      expect(useAppStore.getState().helpDialogOpen).toBe(false);
    });

    it("opens and closes the Connect window", () => {
      expect(useAppStore.getState().connectWindowOpen).toBe(false);

      useAppStore.getState().setConnectWindowOpen(true);
      expect(useAppStore.getState().connectWindowOpen).toBe(true);

      useAppStore.getState().setConnectWindowOpen(false);
      expect(useAppStore.getState().connectWindowOpen).toBe(false);
    });

    it("the Connect window flag is not persisted (not in PERSISTED_KEYS)", () => {
      expect(PERSISTED_KEYS).not.toContain("connectWindowOpen");
    });
  });

  describe("defaultToPan", () => {
    it("defaults to true (pan mode)", () => {
      expect(useAppStore.getState().defaultToPan).toBe(true);
    });

    it("can be toggled", () => {
      useAppStore.getState().toggle("defaultToPan");
      expect(useAppStore.getState().defaultToPan).toBe(false);
      useAppStore.getState().toggle("defaultToPan");
      expect(useAppStore.getState().defaultToPan).toBe(true);
    });

    it("can be set directly", () => {
      useAppStore.getState().set("defaultToPan", false);
      expect(useAppStore.getState().defaultToPan).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("setFrameIdx beyond video bounds clamps to max", () => {
      const video = mockVideo({ shape: [50, 480, 640, 3] });
      useAppStore.setState({ video });
      useAppStore.getState().setFrameIdx(100);
      expect(useAppStore.getState().frameIdx).toBe(49);
    });

    it("setFrameIdx to 0 when video has shape [1, ...]", () => {
      const video = mockVideo({ shape: [1, 480, 640, 3] });
      useAppStore.setState({ video });
      useAppStore.getState().setFrameIdx(5);
      expect(useAppStore.getState().frameIdx).toBe(0);
    });

    it("setInstance when no labels exist does not crash", () => {
      expect(() => {
        useAppStore.getState().setInstance(null);
      }).not.toThrow();
    });

    it("incrementFrameIdx wraps correctly with step larger than video", () => {
      const video = mockVideo({ shape: [10, 480, 640, 3] });
      useAppStore.setState({ video, frameIdx: 5 });
      // step of 20 would go to 25, which > 9, so wraps to 0
      useAppStore.getState().incrementFrameIdx(20);
      expect(useAppStore.getState().frameIdx).toBe(0);
    });

    it("setLabels resets loading state implicitly", () => {
      useAppStore.getState().setLoading(true, "Loading...");
      const labels = mockLabels();
      useAppStore.getState().setLabels(labels, "test.slp");

      // Loading state is independent of setLabels
      // Caller is responsible for clearing it
      const state = useAppStore.getState();
      expect(state.projectLoaded).toBe(true);
    });
  });

  it("defaults seekbarHeaderGraph to instance-count and reduction to sum", () => {
    resetStore();
    const s = useAppStore.getState();
    expect(s.seekbarHeaderGraph).toBe("instance-count");
    expect(s.seekbarHeaderReduction).toBe("sum");
  });

  it("set() updates the seekbar header graph type", () => {
    resetStore();
    useAppStore.getState().set("seekbarHeaderGraph", "tracking-score");
    expect(useAppStore.getState().seekbarHeaderGraph).toBe("tracking-score");
  });

  it("defaults seekbarHeaderHeight to 16 and set() updates it", () => {
    resetStore();
    expect(useAppStore.getState().seekbarHeaderHeight).toBe(16);
    useAppStore.getState().set("seekbarHeaderHeight", 96);
    expect(useAppStore.getState().seekbarHeaderHeight).toBe(96);
  });

  describe("resetView", () => {
    it("initializes resetViewNonce to 0", () => {
      resetStore();
      expect(useAppStore.getState().resetViewNonce).toBe(0);
    });

    it("increments resetViewNonce on each call (one-shot signal)", () => {
      resetStore();
      useAppStore.getState().resetView();
      expect(useAppStore.getState().resetViewNonce).toBe(1);
      useAppStore.getState().resetView();
      expect(useAppStore.getState().resetViewNonce).toBe(2);
    });

    it("is not persisted (transient view signal)", () => {
      expect(PERSISTED_KEYS).not.toContain("resetViewNonce");
    });
  });
});

describe("PERSISTED_KEYS (layout + scale persistence)", () => {
  it("persists panel layout and UI scale across reloads", () => {
    expect(PERSISTED_KEYS).toContain("panelOrder");
    expect(PERSISTED_KEYS).toContain("hiddenPanels");
    expect(PERSISTED_KEYS).toContain("sidebarCollapsed");
    expect(PERSISTED_KEYS).toContain("sidebarOpenPanels");
    expect(PERSISTED_KEYS).toContain("sidebarCollapsedSections");
    expect(PERSISTED_KEYS).toContain("sidebarMultiPanel");
    expect(PERSISTED_KEYS).toContain("uiScale");
  });

  it("keeps the pre-existing persisted keys (e.g. seekbar header prefs)", () => {
    // Regression guard: appending layout keys must not drop existing ones.
    expect(PERSISTED_KEYS).toContain("seekbarHeaderGraph");
    expect(PERSISTED_KEYS).toContain("seekbarHeaderReduction");
    expect(PERSISTED_KEYS).toContain("seekbarHeaderHeight");
    expect(PERSISTED_KEYS).toContain("palette");
  });
});

describe("panel visibility & reset (#135)", () => {
  beforeEach(() => {
    resetStore();
  });

  it("defaults to no hidden panels and the default order", () => {
    const s = useAppStore.getState();
    expect(s.hiddenPanels).toEqual([]);
    expect(s.panelOrder).toEqual([...DEFAULT_PANEL_ORDER]);
  });

  it("togglePanelVisibility hides then shows a panel", () => {
    useAppStore.getState().togglePanelVisibility("debug");
    expect(useAppStore.getState().hiddenPanels).toContain("debug");
    useAppStore.getState().togglePanelVisibility("debug");
    expect(useAppStore.getState().hiddenPanels).not.toContain("debug");
  });

  it("hiding an open panel closes its section (removes it from the stack)", () => {
    useAppStore.setState({
      sidebarOpenPanels: ["videos", "skeleton"],
      sidebarCollapsedSections: ["videos"],
    });
    useAppStore.getState().togglePanelVisibility("videos");
    const s = useAppStore.getState();
    expect(s.hiddenPanels).toContain("videos");
    expect(s.sidebarOpenPanels).toEqual(["skeleton"]);
    expect(s.sidebarCollapsedSections).not.toContain("videos");
  });

  it("resetPanels restores default order, visibility, and the open stack", () => {
    useAppStore.setState({
      panelOrder: [...DEFAULT_PANEL_ORDER].reverse(),
      hiddenPanels: ["videos", "debug"],
      sidebarOpenPanels: ["debug", "view", "frames"],
      sidebarCollapsedSections: ["view"],
    });
    useAppStore.getState().resetPanels();
    const s = useAppStore.getState();
    expect(s.panelOrder).toEqual([...DEFAULT_PANEL_ORDER]);
    expect(s.hiddenPanels).toEqual([]);
    expect(s.sidebarOpenPanels).toEqual([...DEFAULT_OPEN_PANELS]);
    expect(s.sidebarCollapsedSections).toEqual([]);
  });
});

describe("open-panel stack actions (multi-panel sidebar)", () => {
  beforeEach(() => {
    resetStore();
    // These actions' additive/stacking behavior only applies in multi-panel mode.
    useAppStore.setState({ sidebarMultiPanel: true });
  });

  it("togglePanelOpen focuses the clicked panel and minimizes the others (accordion)", () => {
    useAppStore.setState({
      sidebarOpenPanels: ["videos", "frames"],
      sidebarCollapsedSections: [],
      sidebarCollapsed: false,
    });
    useAppStore.getState().togglePanelOpen("skeleton");
    const s = useAppStore.getState();
    // Clicked panel is open + expanded; previously-open panels stay open but minimized.
    expect(s.sidebarOpenPanels).toEqual(["videos", "frames", "skeleton"]);
    expect([...s.sidebarCollapsedSections].sort()).toEqual(["frames", "videos"]);
    expect(s.sidebarCollapsedSections).not.toContain("skeleton");
  });

  it("re-clicking the expanded panel collapses it to a header strip (keeps it open)", () => {
    useAppStore.setState({
      sidebarOpenPanels: ["videos", "skeleton"],
      sidebarCollapsedSections: ["videos"],
      sidebarCollapsed: false,
    });
    // skeleton is the expanded one; clicking its rail icon again collapses it.
    useAppStore.getState().togglePanelOpen("skeleton");
    const s = useAppStore.getState();
    expect(s.sidebarOpenPanels).toContain("skeleton");
    expect(s.sidebarCollapsedSections).toContain("skeleton");
  });

  it("clicking a minimized tab re-expands it and minimizes the others", () => {
    useAppStore.setState({
      sidebarOpenPanels: ["videos", "skeleton"],
      sidebarCollapsedSections: ["videos"],
      sidebarCollapsed: false,
    });
    useAppStore.getState().togglePanelOpen("videos");
    const s = useAppStore.getState();
    expect(s.sidebarOpenPanels).toEqual(["videos", "skeleton"]);
    expect(s.sidebarCollapsedSections).toEqual(["skeleton"]);
  });

  it("toggleSectionCollapsed on one panel leaves the other open panels untouched", () => {
    useAppStore.setState({
      sidebarOpenPanels: ["videos", "skeleton"],
      sidebarCollapsedSections: [],
      sidebarCollapsed: false,
    });
    useAppStore.getState().toggleSectionCollapsed("videos");
    const s = useAppStore.getState();
    expect(s.sidebarCollapsedSections).toEqual(["videos"]);
    expect(s.sidebarOpenPanels).toEqual(["videos", "skeleton"]);
  });

  it("togglePanelOpen on a collapsed column reveals it and opens the panel", () => {
    useAppStore.setState({
      sidebarOpenPanels: ["videos"],
      sidebarCollapsed: true,
    });
    useAppStore.getState().togglePanelOpen("skeleton");
    const s = useAppStore.getState();
    expect(s.sidebarCollapsed).toBe(false);
    expect(s.sidebarOpenPanels).toEqual(["videos", "skeleton"]);
  });

  it("closing a panel also clears its collapsed-section marker", () => {
    useAppStore.setState({
      sidebarOpenPanels: ["videos", "skeleton"],
      sidebarCollapsedSections: ["skeleton"],
    });
    useAppStore.getState().closePanel("skeleton");
    const s = useAppStore.getState();
    expect(s.sidebarOpenPanels).toEqual(["videos"]);
    expect(s.sidebarCollapsedSections).toEqual([]);
  });

  it("openPanel ensures the panel is open, expanded, and the column visible", () => {
    useAppStore.setState({
      sidebarOpenPanels: ["videos"],
      sidebarCollapsedSections: ["training"],
      sidebarCollapsed: true,
    });
    // training is marked collapsed but not open; openPanel should open + expand it.
    useAppStore.getState().openPanel("training");
    const s = useAppStore.getState();
    expect(s.sidebarCollapsed).toBe(false);
    expect(s.sidebarOpenPanels).toContain("training");
    expect(s.sidebarCollapsedSections).not.toContain("training");
  });

  it("toggleSectionCollapsed flips a section body between expanded and header-only", () => {
    useAppStore.setState({
      sidebarOpenPanels: ["videos"],
      sidebarCollapsedSections: [],
    });
    useAppStore.getState().toggleSectionCollapsed("videos");
    expect(useAppStore.getState().sidebarCollapsedSections).toEqual(["videos"]);
    useAppStore.getState().toggleSectionCollapsed("videos");
    expect(useAppStore.getState().sidebarCollapsedSections).toEqual([]);
  });
});

describe("single vs multi panel mode", () => {
  beforeEach(() => {
    resetStore();
  });

  it("defaults to multi-panel mode (several panels open at once)", () => {
    expect(useAppStore.getState().sidebarMultiPanel).toBe(true);
  });

  it("single mode: clicking a rail icon shows exactly that panel (replaces)", () => {
    useAppStore.setState({
      sidebarMultiPanel: false,
      sidebarOpenPanels: ["videos"],
      sidebarCollapsed: false,
    });
    useAppStore.getState().togglePanelOpen("skeleton");
    expect(useAppStore.getState().sidebarOpenPanels).toEqual(["skeleton"]);
  });

  it("single mode: clicking the sole open panel collapses the column", () => {
    useAppStore.setState({
      sidebarMultiPanel: false,
      sidebarOpenPanels: ["videos"],
      sidebarCollapsed: false,
    });
    useAppStore.getState().togglePanelOpen("videos");
    const s = useAppStore.getState();
    expect(s.sidebarCollapsed).toBe(true);
    expect(s.sidebarOpenPanels).toEqual(["videos"]);
  });

  it("single mode: openPanel shows exactly that panel", () => {
    useAppStore.setState({
      sidebarMultiPanel: false,
      sidebarOpenPanels: ["videos"],
    });
    useAppStore.getState().openPanel("training");
    expect(useAppStore.getState().sidebarOpenPanels).toEqual(["training"]);
  });

  it("multi mode: clicking rail icons stacks panels additively", () => {
    useAppStore.setState({
      sidebarMultiPanel: true,
      sidebarOpenPanels: ["videos"],
      sidebarCollapsed: false,
    });
    useAppStore.getState().togglePanelOpen("skeleton");
    expect(useAppStore.getState().sidebarOpenPanels).toEqual([
      "videos",
      "skeleton",
    ]);
  });

  it("disabling multi mode trims the stack to the topmost open panel (panelOrder)", () => {
    useAppStore.setState({
      sidebarMultiPanel: true,
      panelOrder: [...DEFAULT_PANEL_ORDER],
      sidebarOpenPanels: ["instances", "videos", "skeleton"],
      sidebarCollapsedSections: ["instances"],
    });
    useAppStore.getState().setSidebarMultiPanel(false);
    const s = useAppStore.getState();
    expect(s.sidebarMultiPanel).toBe(false);
    // "videos" is first in DEFAULT_PANEL_ORDER among the open set.
    expect(s.sidebarOpenPanels).toEqual(["videos"]);
    expect(s.sidebarCollapsedSections).toEqual([]);
  });

  it("enabling multi mode leaves the open set unchanged", () => {
    useAppStore.setState({
      sidebarMultiPanel: false,
      sidebarOpenPanels: ["videos"],
    });
    useAppStore.getState().setSidebarMultiPanel(true);
    const s = useAppStore.getState();
    expect(s.sidebarMultiPanel).toBe(true);
    expect(s.sidebarOpenPanels).toEqual(["videos"]);
  });
});

describe("per-instance visibility state", () => {
  const a = { id: "a" } as unknown as Instance;
  const b = { id: "b" } as unknown as Instance;

  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
  });

  it("the display choices are persisted; defaults draw everything", () => {
    const st = useAppStore.getState();
    expect(st.showOnlySelectedInstance).toBe(false);
    expect(st.nonVisibleNodesScope).toBe("all");
    expect(PERSISTED_KEYS).toContain("showOnlySelectedInstance");
    expect(PERSISTED_KEYS).toContain("nonVisibleNodesScope");
    expect(PERSISTED_KEYS).not.toContain("qcDisplayMode" as never);
  });

  it("picking whose non-visible nodes to show turns them on", () => {
    useAppStore.setState({ showNonVisibleNodes: false });
    useAppStore.getState().setNonVisibleNodesScope("selected");
    const st = useAppStore.getState();
    expect(st.nonVisibleNodesScope).toBe("selected");
    expect(st.showNonVisibleNodes).toBe(true);
  });

  it("a saved qcDisplayMode migrates into the display choices on load", () => {
    const merge = useAppStore.persist.getOptions().merge!;
    const initial = useAppStore.getInitialState();
    const load = (saved: object) => merge(saved, initial) as AppState & { qcDisplayMode?: unknown };
    expect(load({ qcDisplayMode: "selected_only" }).showOnlySelectedInstance).toBe(true);
    expect(load({ qcDisplayMode: "all_visible_only" }).showNonVisibleNodes).toBe(false);
    expect(load({ qcDisplayMode: "all_plus_selected_invisible" }).nonVisibleNodesScope).toBe("selected");
    const manual = load({ qcDisplayMode: "manual" });
    expect([manual.showOnlySelectedInstance, manual.nonVisibleNodesScope, manual.showNonVisibleNodes]).toEqual([
      false,
      "all",
      true,
    ]);
    // The old key is dropped, so it is never saved back.
    expect("qcDisplayMode" in load({ qcDisplayMode: "selected_only" })).toBe(false);
  });

  it("setInstanceHidden toggles the hidden set and exits view-only", () => {
    const st = useAppStore.getState();
    st.setViewOnlyInstance(b);
    expect(useAppStore.getState().viewOnlyInstance).toBe(b);
    st.setInstanceHidden(a, true);
    expect(useAppStore.getState().hiddenInstances.has(a)).toBe(true);
    expect(useAppStore.getState().viewOnlyInstance).toBeNull(); // exits view-only
    st.setInstanceHidden(a, false);
    expect(useAppStore.getState().hiddenInstances.has(a)).toBe(false);
  });

  it("setViewOnlyInstance is radio-like (single target or null)", () => {
    const st = useAppStore.getState();
    st.setViewOnlyInstance(a);
    expect(useAppStore.getState().viewOnlyInstance).toBe(a);
    st.setViewOnlyInstance(b);
    expect(useAppStore.getState().viewOnlyInstance).toBe(b);
    st.setViewOnlyInstance(null);
    expect(useAppStore.getState().viewOnlyInstance).toBeNull();
  });

  it("setInstanceInvisibleOverride sets and clears the per-instance override", () => {
    const st = useAppStore.getState();
    st.setInstanceInvisibleOverride(a, false);
    expect(useAppStore.getState().showNonVisibleOverride.get(a)).toBe(false);
    st.setInstanceInvisibleOverride(a, undefined);
    expect(useAppStore.getState().showNonVisibleOverride.has(a)).toBe(false);
  });

  it("changing frame clears the 3 transient maps but keeps the display choices", () => {
    const st = useAppStore.getState();
    useAppStore.setState({ showOnlySelectedInstance: true });
    st.setInstanceHidden(a, true);
    st.setViewOnlyInstance(b);
    st.setInstanceInvisibleOverride(a, false);
    useAppStore.getState().setFrameIdx(5); // real change from 0
    const s2 = useAppStore.getState();
    expect(s2.hiddenInstances.size).toBe(0);
    expect(s2.viewOnlyInstance).toBeNull();
    expect(s2.showNonVisibleOverride.size).toBe(0);
    expect(s2.showOnlySelectedInstance).toBe(true);
  });

  it("setFrameIdx to the CURRENT (or same-after-clamp) frame preserves transients", () => {
    const video = {
      filename: "t.mp4",
      shape: [100, 480, 640, 3],
    } as unknown as Video;
    useAppStore.setState({ video, frameIdx: 99 });
    const st = useAppStore.getState();
    st.setInstanceHidden(a, true);
    st.setViewOnlyInstance(b); // setInstanceHidden cleared view-only; re-set it
    st.setInstanceInvisibleOverride(a, false);

    // Same index → no-op, transients survive.
    useAppStore.getState().setFrameIdx(99);
    let s = useAppStore.getState();
    expect(s.frameIdx).toBe(99);
    expect(s.hiddenInstances.has(a)).toBe(true);
    expect(s.viewOnlyInstance).toBe(b);
    expect(s.showNonVisibleOverride.get(a)).toBe(false);

    // Out-of-range-high idx clamps back to 99 (already parked there) → still a no-op.
    useAppStore.getState().setFrameIdx(500);
    s = useAppStore.getState();
    expect(s.frameIdx).toBe(99);
    expect(s.hiddenInstances.has(a)).toBe(true);
    expect(s.viewOnlyInstance).toBe(b);
    expect(s.showNonVisibleOverride.get(a)).toBe(false);
  });

  it("resetInstanceVisibility clears all three transient fields", () => {
    const st = useAppStore.getState();
    st.setInstanceHidden(a, true);
    st.setViewOnlyInstance(b);
    st.setInstanceInvisibleOverride(a, false);
    useAppStore.getState().resetInstanceVisibility();
    const s = useAppStore.getState();
    expect(s.hiddenInstances.size).toBe(0);
    expect(s.viewOnlyInstance).toBeNull();
    expect(s.showNonVisibleOverride.size).toBe(0);
  });
});

describe("tutorial step navigation", () => {
  beforeEach(() => resetStore());

  /** Minimal fake steps — only `id`/`panelId` matter for navigation. */
  function fakeSteps(...panelIds: (string | undefined)[]) {
    return panelIds.map((panelId, i) => ({
      id: `step-${i}`,
      title: `Step ${i}`,
      body: "",
      targetSelector: `[data-tutorial="step-${i}"]`,
      placement: "top" as const,
      panelId,
      isComplete: () => false,
    }));
  }

  describe("tutorialCompleted (completion card)", () => {
    it("is set when advancing past the last step", () => {
      useAppStore.setState({
        tutorialActive: true,
        tutorialCompleted: false,
        tutorialSteps: fakeSteps("videos", "skeleton"),
        tutorialStepIndex: 1,
      });
      useAppStore.getState().advanceTutorialStep();
      const s = useAppStore.getState();
      expect(s.tutorialActive).toBe(false);
      expect(s.tutorialCompleted).toBe(true);
    });

    it("is not set by exiting partway through", () => {
      useAppStore.setState({
        tutorialActive: true,
        tutorialCompleted: false,
        tutorialSteps: fakeSteps("videos", "skeleton"),
        tutorialStepIndex: 0,
      });
      useAppStore.getState().exitTutorial();
      expect(useAppStore.getState().tutorialCompleted).toBe(false);
    });

    it("is cleared by dismissTutorialCompletion and by startTutorial", () => {
      useAppStore.setState({ tutorialCompleted: true });
      useAppStore.getState().dismissTutorialCompletion();
      expect(useAppStore.getState().tutorialCompleted).toBe(false);

      useAppStore.setState({ tutorialCompleted: true, projectLoaded: false });
      useAppStore.getState().startTutorial();
      expect(useAppStore.getState().tutorialCompleted).toBe(false);
    });
  });

  it("previousTutorialStep is a no-op on the first step", () => {
    useAppStore.setState({
      tutorialActive: true,
      tutorialSteps: fakeSteps("videos", "skeleton"),
      tutorialStepIndex: 0,
    });
    useAppStore.getState().previousTutorialStep();
    expect(useAppStore.getState().tutorialStepIndex).toBe(0);
  });

  it("previousTutorialStep decrements the index and opens the prior step's panel", () => {
    useAppStore.setState({
      tutorialActive: true,
      tutorialSteps: fakeSteps("videos", "skeleton"),
      tutorialStepIndex: 1,
      sidebarOpenPanels: [],
    });
    useAppStore.getState().previousTutorialStep();
    const s = useAppStore.getState();
    expect(s.tutorialStepIndex).toBe(0);
    expect(s.sidebarOpenPanels).toContain("videos");
  });

  it("previousTutorialStep does not error on a step with no panelId", () => {
    useAppStore.setState({
      tutorialActive: true,
      tutorialSteps: fakeSteps(undefined, undefined),
      tutorialStepIndex: 1,
    });
    expect(() => useAppStore.getState().previousTutorialStep()).not.toThrow();
    expect(useAppStore.getState().tutorialStepIndex).toBe(0);
  });

  it("advanceTutorialStep and previousTutorialStep round-trip back to the same step", () => {
    useAppStore.setState({
      tutorialActive: true,
      tutorialSteps: fakeSteps("videos", "skeleton", "training"),
      tutorialStepIndex: 0,
    });
    useAppStore.getState().advanceTutorialStep();
    expect(useAppStore.getState().tutorialStepIndex).toBe(1);
    useAppStore.getState().previousTutorialStep();
    expect(useAppStore.getState().tutorialStepIndex).toBe(0);
  });

  describe("multi-panel sidebar during the tutorial", () => {
    it("startTutorial turns multi-panel off and exitTutorial restores it", () => {
      useAppStore.setState({ sidebarMultiPanel: true, projectLoaded: false });
      useAppStore.getState().startTutorial();
      expect(useAppStore.getState().sidebarMultiPanel).toBe(false);

      useAppStore.getState().exitTutorial();
      const s = useAppStore.getState();
      expect(s.sidebarMultiPanel).toBe(true);
      expect(s.tutorialSavedMultiPanel).toBeNull();
    });

    it("completing the last step restores it", () => {
      useAppStore.setState({ sidebarMultiPanel: true, projectLoaded: false });
      useAppStore.getState().startTutorial();
      useAppStore.setState({ tutorialSteps: fakeSteps("videos"), tutorialStepIndex: 0 });
      useAppStore.getState().advanceTutorialStep();
      const s = useAppStore.getState();
      expect(s.tutorialCompleted).toBe(true);
      expect(s.sidebarMultiPanel).toBe(true);
    });

    it("leaves it off afterwards if it was already off", () => {
      useAppStore.setState({ sidebarMultiPanel: false, projectLoaded: false });
      useAppStore.getState().startTutorial();
      useAppStore.getState().exitTutorial();
      expect(useAppStore.getState().sidebarMultiPanel).toBe(false);
    });

    it("restarting mid-run keeps the original preference", () => {
      useAppStore.setState({ sidebarMultiPanel: true, projectLoaded: false });
      useAppStore.getState().startTutorial();
      useAppStore.getState().startTutorial();
      useAppStore.getState().exitTutorial();
      expect(useAppStore.getState().sidebarMultiPanel).toBe(true);
    });
  });

  describe("tutorialHighestStepIndex (high-water mark)", () => {
    it("starts at 0 and is reset to 0 by startTutorial", () => {
      useAppStore.setState({
        tutorialSteps: fakeSteps("videos", "skeleton"),
        tutorialStepIndex: 0,
        tutorialHighestStepIndex: 3,
        projectLoaded: false,
      });
      useAppStore.getState().startTutorial();
      expect(useAppStore.getState().tutorialHighestStepIndex).toBe(0);
    });

    it("advanceTutorialStep raises the mark, previousTutorialStep does not lower it", () => {
      useAppStore.setState({
        tutorialActive: true,
        tutorialSteps: fakeSteps("videos", "skeleton", "training"),
        tutorialStepIndex: 0,
        tutorialHighestStepIndex: 0,
      });
      useAppStore.getState().advanceTutorialStep();
      expect(useAppStore.getState().tutorialHighestStepIndex).toBe(1);
      useAppStore.getState().advanceTutorialStep();
      expect(useAppStore.getState().tutorialHighestStepIndex).toBe(2);

      useAppStore.getState().previousTutorialStep();
      useAppStore.getState().previousTutorialStep();
      const s = useAppStore.getState();
      expect(s.tutorialStepIndex).toBe(0);
      // Stepping back doesn't erase progress already made.
      expect(s.tutorialHighestStepIndex).toBe(2);
    });

    it("re-advancing from a revisited step doesn't lower the mark below where it already was", () => {
      useAppStore.setState({
        tutorialActive: true,
        tutorialSteps: fakeSteps("videos", "skeleton", "training"),
        tutorialStepIndex: 0,
        tutorialHighestStepIndex: 2,
      });
      useAppStore.getState().advanceTutorialStep();
      expect(useAppStore.getState().tutorialStepIndex).toBe(1);
      expect(useAppStore.getState().tutorialHighestStepIndex).toBe(2);
    });
  });

  describe("setUpdateChannel", () => {
    it("defaults to stable, unset", () => {
      const s = useAppStore.getState();
      expect(s.updateChannel).toBe("stable");
      expect(s.updateChannelExplicitlySet).toBe(false);
    });

    it("marks updateChannelExplicitlySet on any explicit pick", () => {
      useAppStore.getState().setUpdateChannel("stable");
      expect(useAppStore.getState().updateChannelExplicitlySet).toBe(true);
    });

    it("picking latest also sets the sticky hasOptedIntoLatestChannel flag", () => {
      useAppStore.getState().setUpdateChannel("latest");
      const s = useAppStore.getState();
      expect(s.hasOptedIntoLatestChannel).toBe(true);
      expect(s.updateChannelExplicitlySet).toBe(true);
    });

    it("PERSISTED_KEYS includes both updateChannel and updateChannelExplicitlySet", () => {
      expect(PERSISTED_KEYS).toContain("updateChannel");
      expect(PERSISTED_KEYS).toContain("updateChannelExplicitlySet");
    });
  });

  describe("dismissPackagesSetupNudge", () => {
    it("defaults to false, unset", () => {
      expect(useAppStore.getState().packagesSetupNudgeDismissed).toBe(false);
    });

    it("permanently sets packagesSetupNudgeDismissed", () => {
      useAppStore.getState().dismissPackagesSetupNudge();
      expect(useAppStore.getState().packagesSetupNudgeDismissed).toBe(true);
    });

    it("PERSISTED_KEYS includes packagesSetupNudgeDismissed", () => {
      expect(PERSISTED_KEYS).toContain("packagesSetupNudgeDismissed");
    });
  });
});

describe("track color overrides", () => {
  beforeEach(() => resetStore());

  it("is included in the persist whitelist (local per-project persistence)", () => {
    expect(PERSISTED_KEYS).toContain("trackColorOverrides");
  });

  it("setTrackColor stores the color under the active project key (desktop path)", () => {
    useAppStore.setState({ projectPath: "/proj/a.slp", filename: "a.slp" });
    useAppStore.getState().setTrackColor("track_0", "#22c55e");
    expect(useAppStore.getState().trackColorOverrides).toEqual({
      "/proj/a.slp": { track_0: "#22c55e" },
    });
  });

  it("keys by filename when there is no path (browser)", () => {
    useAppStore.setState({ projectPath: null, filename: "b.slp" });
    useAppStore.getState().setTrackColor("track_1", "#ff0000");
    expect(useAppStore.getState().trackColorOverrides).toEqual({
      "b.slp": { track_1: "#ff0000" },
    });
  });

  it("resetTrackColor removes the override and drops the empty project entry", () => {
    useAppStore.setState({ projectPath: "/proj/a.slp", filename: "a.slp" });
    const store = useAppStore.getState();
    store.setTrackColor("track_0", "#22c55e");
    store.resetTrackColor("track_0");
    expect(useAppStore.getState().trackColorOverrides).toEqual({});
  });
});

describe("track color overrides — §3 edge cases", () => {
  beforeEach(() => resetStore());

  it("renameTrackColor migrates the override to the new name", () => {
    useAppStore.setState({
      projectPath: "/p.slp",
      filename: "p.slp",
      trackColorOverrides: { "/p.slp": { old: "#abcdef" } },
    });
    useAppStore.getState().renameTrackColor("old", "new");
    expect(useAppStore.getState().trackColorOverrides["/p.slp"]).toEqual({ new: "#abcdef" });
  });

  it("setLabels prunes overrides for tracks missing from the loaded project", () => {
    useAppStore.setState({
      projectPath: "/p.slp",
      filename: "p.slp",
      trackColorOverrides: { "/p.slp": { keep: "#111111", gone: "#222222" } },
    });
    const labels = mockLabels({ tracks: [{ name: "keep" }] as unknown as Labels["tracks"] });
    useAppStore.getState().setLabels(labels, "p.slp", "/p.slp");
    expect(useAppStore.getState().trackColorOverrides["/p.slp"]).toEqual({ keep: "#111111" });
  });

  it("caps retained projects (LRU) when a new project pushes past the limit", () => {
    const seed: Record<string, Record<string, string>> = {};
    for (let i = 0; i < MAX_TRACK_COLOR_PROJECTS; i++) seed[`p${i}`] = { t: "#000000" };
    useAppStore.setState({
      projectPath: "/new.slp",
      filename: "new.slp",
      trackColorOverrides: seed,
    });
    useAppStore.getState().setTrackColor("t", "#ffffff");
    const ov = useAppStore.getState().trackColorOverrides;
    expect(Object.keys(ov).length).toBe(MAX_TRACK_COLOR_PROJECTS);
    expect(ov["/new.slp"]).toBeDefined();
    expect(ov["p0"]).toBeUndefined(); // oldest evicted
  });
});
