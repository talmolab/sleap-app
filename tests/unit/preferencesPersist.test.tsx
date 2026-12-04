/**
 * Settings that used to reset on every reload are now saved with the other
 * preferences: color by, the placement method, playback speed and frame
 * rate, the side panel's width and section sizes, the Skeleton panel's
 * new-node choice, the Frames panel's columns and the log viewer's toggles.
 * Each one round-trips through the saved copy, falls back to its default when
 * the saved value is unusable, and is put back by Reset Preferences.
 */

import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { useAppStore, PERSISTED_KEYS, PREFERENCES_STORAGE_KEY, type AppState } from "@/stores/appStore";
import { preferenceKeysToReset, resetPreferencesToDefaults } from "@/lib/preferences";
import {
  FALLBACK_PLAYBACK_FPS,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  playbackFrameRate,
} from "@/lib/persistedUiState";
import { getSetting } from "@/lib/settings/registry";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { visibleColumnKeys } from "@/components/panels/FramesPanel";
import { LogTerminalDialog } from "@/components/monitors/LogTerminalDialog";
import { CommandContext } from "@/commands/CommandContext";
import { AddInstance } from "@/commands/editCommands";
import { Instance, Labels, LabeledFrame, Skeleton, Video } from "@talmolab/sleap-io.js";

const NEW_KEYS = [
  "distinctlyColor",
  "instanceInitMethod",
  "playbackSpeed",
  "playbackFps",
  "sidebarPanelWidth",
  "sidebarSectionWeights",
  "newNodeState",
  "framesPanelColumns",
  "logViewerErrorsOnly",
  "logViewerWrap",
  "logViewerFollow",
] as const satisfies readonly (keyof AppState)[];

/** A changed value for each new key. */
const CHANGED: Pick<AppState, (typeof NEW_KEYS)[number]> = {
  distinctlyColor: "edge",
  instanceInitMethod: "prior_frame",
  playbackSpeed: 4,
  playbackFps: "30",
  sidebarPanelWidth: 450,
  sidebarSectionWeights: { skeleton: 2, instances: 0.5 },
  newNodeState: "unlabeled",
  framesPanelColumns: { neg: true, score: false },
  logViewerErrorsOnly: true,
  logViewerWrap: false,
  logViewerFollow: false,
};

function saved(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY) as string).state;
}

const merge = (p: unknown) =>
  useAppStore.persist.getOptions().merge!(p, useAppStore.getInitialState()) as AppState;

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ history: [], toast: null, flash: null, saveError: null, pendingRestart: [] });
});
afterEach(() => cleanup());

describe("saved with the preferences", () => {
  it("persists every setting that used to reset on reload", () => {
    for (const k of NEW_KEYS) expect(PERSISTED_KEYS).toContain(k);
  });

  it("writes each change to storage and reads it back after a reload", () => {
    useAppStore.setState(CHANGED);
    const stored = saved();
    for (const k of NEW_KEYS) expect({ k, v: stored[k] }).toEqual({ k, v: CHANGED[k] });
    // A reload merges the saved copy over a fresh store.
    const reloaded = merge(stored);
    for (const k of NEW_KEYS) expect({ k, v: reloaded[k] }).toEqual({ k, v: CHANGED[k] });
  });

  it("keeps the defaults for a saved copy from before these were saved", () => {
    const fresh = useAppStore.getInitialState();
    const reloaded = merge({ palette: "alphabet" });
    for (const k of NEW_KEYS) expect({ k, v: reloaded[k] }).toEqual({ k, v: fresh[k] });
  });

  it("falls back to the default for unusable saved values", () => {
    const fresh = useAppStore.getInitialState();
    const reloaded = merge({
      distinctlyColor: "rainbow",
      instanceInitMethod: 3,
      playbackSpeed: 3,
      playbackFps: 60,
      sidebarPanelWidth: "wide",
      sidebarSectionWeights: { skeleton: -1, instances: "x", videos: 1.5 },
      newNodeState: "maybe",
      framesPanelColumns: { neg: "yes", user: false },
      logViewerErrorsOnly: "true",
      logViewerWrap: null,
      logViewerFollow: 0,
    });
    for (const k of [
      "distinctlyColor",
      "instanceInitMethod",
      "playbackSpeed",
      "playbackFps",
      "sidebarPanelWidth",
      "newNodeState",
      "logViewerErrorsOnly",
      "logViewerWrap",
      "logViewerFollow",
    ] as const) {
      expect({ k, v: reloaded[k] }).toEqual({ k, v: fresh[k] });
    }
    // Only the well-formed entries survive.
    expect(reloaded.sidebarSectionWeights).toEqual({ videos: 1.5 });
    expect(reloaded.framesPanelColumns).toEqual({ user: false });
  });

  it("clamps a saved panel width to the resize handle's range", () => {
    expect(merge({ sidebarPanelWidth: 5000 }).sidebarPanelWidth).toBe(SIDEBAR_WIDTH_MAX);
  });
});

describe("resetting", () => {
  it("Reset Preferences puts every one of them back", () => {
    for (const k of NEW_KEYS) expect(preferenceKeysToReset()).toContain(k);
    useAppStore.setState(CHANGED);
    resetPreferencesToDefaults();
    const fresh = useAppStore.getInitialState();
    for (const k of NEW_KEYS) expect({ k, v: useAppStore.getState()[k] }).toEqual({ k, v: fresh[k] });
  });

  it("View ▸ Panels ▸ Reset to Defaults restores the panel width and section sizes", () => {
    useAppStore.setState({ sidebarPanelWidth: 500, sidebarSectionWeights: { skeleton: 3 } });
    useAppStore.getState().resetPanels();
    expect(useAppStore.getState().sidebarPanelWidth).toBe(SIDEBAR_WIDTH_DEFAULT);
    expect(useAppStore.getState().sidebarSectionWeights).toEqual({});
  });
});

describe("Preferences rows", () => {
  it("adds Color by to Display, set from the View panel's choices", async () => {
    const err = await usePreferencesStore.getState().applySetting("display.colorBy", "track");
    expect(err).toBeNull();
    expect(useAppStore.getState().distinctlyColor).toBe("track");
    expect(saved().distinctlyColor).toBe("track");
    expect(usePreferencesStore.getState().toast?.text).toBe("Color by: Auto (Node / Track) → Track");
  });

  it("adds the placement method to Labeling", async () => {
    await usePreferencesStore.getState().applySetting("labeling.placementMethod", "prediction");
    expect(useAppStore.getState().instanceInitMethod).toBe("prediction");
    expect(usePreferencesStore.getState().toast?.text).toBe("Placement method: Best → Copy Predictions");
  });

  it("adds playback speed (a number in the store) and frame rate to Navigation", async () => {
    const st = usePreferencesStore.getState();
    expect(getSetting("navigation.playbackSpeed")!.get!()).toBe("1");
    await st.applySetting("navigation.playbackSpeed", "0.5");
    expect(useAppStore.getState().playbackSpeed).toBe(0.5);
    expect(saved().playbackSpeed).toBe(0.5);
    await usePreferencesStore.getState().applySetting("navigation.playbackFps", "30");
    expect(useAppStore.getState().playbackFps).toBe("30");
  });

  it("adds the new-node state to Labeling", async () => {
    await usePreferencesStore.getState().applySetting("labeling.newNodeState", "absent");
    expect(useAppStore.getState().newNodeState).toBe("absent");
    expect(usePreferencesStore.getState().toast?.text).toBe(
      "New nodes on existing instances: Match the project's format → Absent (SLP 2.x)",
    );
  });
});

describe("one-off placement method (canvas context menu)", () => {
  // The context menu's "Add Instance ▸ <method>" passes the method to the
  // command; the saved method must never change, not even for a moment.
  it("places with the method given and never touches the saved one", async () => {
    const skeleton = new Skeleton({ nodes: ["head", "tail"] });
    const video = new Video({ filename: "v.mp4", backendMetadata: { shape: [10, 64, 64, 1] }, openBackend: false });
    const prior = new Instance({
      skeleton,
      points: [
        { xy: [11, 12], visible: true, complete: true },
        { xy: [21, 22], visible: true, complete: true },
      ],
    });
    const labels = new Labels({
      videos: [video],
      skeletons: [skeleton],
      labeledFrames: [new LabeledFrame({ video, frameIdx: 0, instances: [prior] })],
    });
    useAppStore.getState().setLabels(labels, "p.slp");
    useAppStore.getState().setFrameIdx(1);
    const seen: string[] = [];
    const unsub = useAppStore.subscribe((s) => s.instanceInitMethod, (m) => seen.push(m));

    await new CommandContext().execute(AddInstance, { method: "prior_frame" });
    unsub();

    const added = labels.find({ video, frameIdx: 1 })[0].instances[0];
    expect(added.points.map((p) => p.xy)).toEqual([
      [11, 12],
      [21, 22],
    ]);
    expect(seen).toEqual([]);
    expect(useAppStore.getState().instanceInitMethod).toBe("best");
  });
});

describe("playback frame rate", () => {
  it("uses the video's own frame rate when known, else 30 fps", () => {
    expect(playbackFrameRate("video", 60)).toBe(60);
    expect(playbackFrameRate("video", 29.97)).toBe(29.97);
    expect(playbackFrameRate("video", undefined)).toBe(FALLBACK_PLAYBACK_FPS);
    expect(playbackFrameRate("video", 0)).toBe(FALLBACK_PLAYBACK_FPS);
    expect(playbackFrameRate("video", Number.NaN)).toBe(FALLBACK_PLAYBACK_FPS);
    expect(playbackFrameRate("30", 60)).toBe(30);
  });

  it("defaults to the video's own frame rate", () => {
    expect(useAppStore.getInitialState().playbackFps).toBe("video");
    expect(useAppStore.getInitialState().playbackSpeed).toBe(1);
  });
});

describe("Frames panel columns", () => {
  it("shows the default columns until the user picks", () => {
    expect([...visibleColumnKeys({}, false)].sort()).toEqual(["frame", "pred", "score", "user", "video"]);
  });

  it("applies saved choices on top of the defaults", () => {
    const shown = visibleColumnKeys({ neg: true, score: false }, false);
    expect(shown.has("neg")).toBe(true);
    expect(shown.has("score")).toBe(false);
    expect(shown.has("frame")).toBe(true);
  });

  it("reveals Meta when frames have metadata, unless the user chose otherwise", () => {
    expect(visibleColumnKeys({}, true).has("meta")).toBe(true);
    expect(visibleColumnKeys({ meta: false }, true).has("meta")).toBe(false);
    expect(visibleColumnKeys({ meta: true }, false).has("meta")).toBe(true);
  });

  it("never shows an empty table", () => {
    const allOff = Object.fromEntries(
      ["video", "frame", "neg", "total", "user", "pred", "used", "low", "score", "recent", "meta"].map((k) => [k, false]),
    );
    expect([...visibleColumnKeys(allOff, true)]).toEqual(["frame"]);
  });
});

describe("log viewer toggles", () => {
  it("saves Errors only, Wrap and Follow, and opens with them next time", () => {
    const log = ["epoch 1", "Traceback (most recent call last):", "epoch 2"];
    const { unmount } = render(<LogTerminalDialog open onOpenChange={() => {}} log={log} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Errors only" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Wrap" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Follow" }));
    expect(saved()).toMatchObject({ logViewerErrorsOnly: true, logViewerWrap: false, logViewerFollow: false });
    unmount();

    render(<LogTerminalDialog open onOpenChange={() => {}} log={log} />);
    expect(screen.getByRole("checkbox", { name: "Errors only" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Wrap" })).not.toBeChecked();
    expect(screen.getByText(/1\s*\/\s*3\s*lines/)).toBeInTheDocument();
  });
});
