/**
 * "Skip frames without images": while a .pkg.slp video can only show its
 * embedded frames (source video not loaded), navigation in the "all" scope
 * moves only between those frames. Covers the pure helpers in
 * src/lib/navigableFrames.ts and every store path that changes the frame.
 */

import { describe, it, expect, beforeEach } from "../bun-test";
import {
  effectiveNavigationDomain,
  embeddedSnapActive,
  snapSeekTarget,
  sparseEmbeddedFrameIndices,
} from "@/lib/navigableFrames";
import { useAppStore } from "@/stores/appStore";
import { commandContext } from "@/commands/CommandContext";
import { GoToStartFrame, GoToEndFrame, GoToFrame, GoNextLabeledFrame } from "@/commands/navCommands";
import {
  Labels,
  Instance,
  LabeledFrame,
  Skeleton,
  Video,
  type VideoBackend,
} from "@talmolab/sleap-io.js";

/** A backend that reads like an embedded pkg.slp one: only `frameNumbers` matters. */
function embeddedBackend(frameNumbers: number[]): VideoBackend {
  return {
    filename: "test.pkg.slp",
    frameNumbers,
    getFrame: async () => null,
    close: () => {},
  } as unknown as VideoBackend;
}

/** A 100-frame video. `embedded` = its stored frame numbers, `null` = a normal video. */
function makeProject(embedded: number[] | null, labeled: number[] = [], total = 100) {
  const skeleton = new Skeleton({ nodes: ["a", "b"], name: "test" });
  const video = new Video({
    filename: "test.pkg.slp",
    backend: embedded === null ? null : embeddedBackend(embedded),
    backendMetadata: { shape: [total, 48, 64, 1] },
    embedded: embedded !== null,
  });
  const labels = new Labels({ videos: [video], skeletons: [skeleton] });
  for (const f of labeled) {
    const lf = new LabeledFrame({ video, frameIdx: f });
    lf.instances.push(Instance.empty({ skeleton }));
    labels.labeledFrames.push(lf);
  }
  return { labels, video };
}

const state = () => useAppStore.getState();

describe("sparseEmbeddedFrameIndices", () => {
  it("returns the sorted embedded frames of a sparse package video", () => {
    const { video } = makeProject([40, 10, 10, 25]);
    expect(sparseEmbeddedFrameIndices(video)).toEqual([10, 25, 40]);
  });

  it("is null for a normal video, a null video, or no stored frames", () => {
    expect(sparseEmbeddedFrameIndices(makeProject(null).video)).toBeNull();
    expect(sparseEmbeddedFrameIndices(null)).toBeNull();
    expect(sparseEmbeddedFrameIndices(makeProject([]).video)).toBeNull();
  });

  it("is null when every frame is embedded (nothing to skip)", () => {
    const all = Array.from({ length: 10 }, (_, i) => i);
    expect(sparseEmbeddedFrameIndices(makeProject(all, [], 10).video)).toBeNull();
    // Missing just one frame: still sparse.
    expect(sparseEmbeddedFrameIndices(makeProject(all.slice(1), [], 10).video)).toEqual(all.slice(1));
  });

  it("turns off as soon as the backend is swapped for a full video (relink)", () => {
    const { video } = makeProject([10, 20]);
    expect(sparseEmbeddedFrameIndices(video)).toEqual([10, 20]);
    video.backend = { filename: "source.mp4", getFrame: async () => null, close: () => {} } as unknown as VideoBackend;
    expect(sparseEmbeddedFrameIndices(video)).toBeNull();
  });
});

describe("embeddedSnapActive / effectiveNavigationDomain / snapSeekTarget", () => {
  const { video } = makeProject([10, 20, 30]);
  const normal = makeProject(null).video;

  it("applies in the 'all' and 'imaged' scopes only, and only with the preference on", () => {
    expect(embeddedSnapActive(video, "all", true)).toBe(true);
    expect(embeddedSnapActive(video, "imaged", true)).toBe(true);
    expect(embeddedSnapActive(video, "labeled", true)).toBe(false);
    expect(embeddedSnapActive(video, "suggested", true)).toBe(false);
    expect(embeddedSnapActive(video, "all", false)).toBe(false);
    expect(embeddedSnapActive(normal, "all", true)).toBe(false);
  });

  it("turns 'all' into 'imaged' only while it applies", () => {
    expect(effectiveNavigationDomain(video, "all", true)).toBe("imaged");
    expect(effectiveNavigationDomain(video, "all", false)).toBe("all");
    expect(effectiveNavigationDomain(normal, "all", true)).toBe("all");
    expect(effectiveNavigationDomain(video, "labeled", true)).toBe("labeled");
  });

  it("snaps a free seek to the nearest embedded frame (ties to the earlier)", () => {
    expect(snapSeekTarget(video, "all", true, 0)).toBe(10);
    expect(snapSeekTarget(video, "all", true, 99)).toBe(30);
    expect(snapSeekTarget(video, "all", true, 24)).toBe(20);
    expect(snapSeekTarget(video, "all", true, 26)).toBe(30);
    expect(snapSeekTarget(video, "all", true, 25)).toBe(20);
    expect(snapSeekTarget(video, "all", true, 20)).toBe(20);
  });

  it("leaves the target alone when it doesn't apply", () => {
    expect(snapSeekTarget(video, "all", false, 24)).toBe(24);
    expect(snapSeekTarget(normal, "all", true, 24)).toBe(24);
    expect(snapSeekTarget(video, "labeled", true, 24)).toBe(24);
  });
});

describe("store navigation on a package video without its source", () => {
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
  });

  it("is on by default", () => {
    expect(state().snapToEmbeddedFrames).toBe(true);
  });

  it("steps (single and multi-frame) between embedded frames, keeping real frame numbers", () => {
    const { labels } = makeProject([10, 20, 30, 40, 50]);
    state().setLabels(labels, "test.pkg.slp");
    state().setFrameIdx(10);

    state().incrementFrameIdx(1);
    expect(state().frameIdx).toBe(20);
    state().incrementFrameIdx(-1);
    expect(state().frameIdx).toBe(10);
    // A step of 2 moves two embedded frames.
    state().incrementFrameIdx(2);
    expect(state().frameIdx).toBe(30);
    // From between two embedded frames, a step lands on the next one.
    state().setFrameIdx(33);
    state().incrementFrameIdx(1);
    expect(state().frameIdx).toBe(40);
    state().setFrameIdx(33);
    state().incrementFrameIdx(-1);
    expect(state().frameIdx).toBe(30);
  });

  it("plays through embedded frames only, wrapping at the end", () => {
    const { labels } = makeProject([10, 20, 30]);
    state().setLabels(labels, "test.pkg.slp");
    state().setFrameIdx(20);
    state().setIsPlaying(true);
    // Playback's tick is incrementFrameIdx(1, { keepPlaying: true }).
    state().incrementFrameIdx(1, { keepPlaying: true });
    expect(state().frameIdx).toBe(30);
    state().incrementFrameIdx(1, { keepPlaying: true });
    expect(state().frameIdx).toBe(10);
    expect(state().isPlaying).toBe(true);
  });

  it("snaps go-to-frame and first/last frame, but not exact jumps", () => {
    const { labels } = makeProject([10, 20, 30], [15]);
    state().setLabels(labels, "test.pkg.slp");

    commandContext.execute(GoToStartFrame);
    expect(state().frameIdx).toBe(10);
    commandContext.execute(GoToEndFrame);
    expect(state().frameIdx).toBe(30);
    commandContext.execute(GoToFrame, { frameIdx: 24 });
    expect(state().frameIdx).toBe(20);

    // A plain setFrameIdx (Frames panel row, labeled-frame jump) is exact.
    state().setFrameIdx(17);
    expect(state().frameIdx).toBe(17);
    state().setFrameIdx(0);
    commandContext.execute(GoNextLabeledFrame);
    expect(state().frameIdx).toBe(15);
  });

  it("opens a video on an embedded frame", () => {
    // Last labeled frame 15 has no image; 10 is the nearest embedded one.
    const { labels, video } = makeProject([10, 30], [15]);
    state().setLabels(labels, "test.pkg.slp");
    state().setVideo(video);
    expect(state().frameIdx).toBe(10);
  });

  it("behaves exactly as before with the preference off", () => {
    const { labels, video } = makeProject([10, 20, 30], [15]);
    useAppStore.setState({ snapToEmbeddedFrames: false });
    state().setLabels(labels, "test.pkg.slp");
    state().setVideo(video);
    expect(state().frameIdx).toBe(15);
    state().incrementFrameIdx(1);
    expect(state().frameIdx).toBe(16);
    commandContext.execute(GoToStartFrame);
    expect(state().frameIdx).toBe(0);
    commandContext.execute(GoToFrame, { frameIdx: 24 });
    expect(state().frameIdx).toBe(24);
  });

  it("returns to dense stepping once the source video is linked", () => {
    const { labels, video } = makeProject([10, 20, 30]);
    state().setLabels(labels, "test.pkg.slp");
    state().setFrameIdx(10);
    state().incrementFrameIdx(1);
    expect(state().frameIdx).toBe(20);

    video.backend = { filename: "source.mp4", getFrame: async () => null, close: () => {} } as unknown as VideoBackend;
    state().incrementFrameIdx(1);
    expect(state().frameIdx).toBe(21);
  });

  it("leaves an explicit 'labeled' scope alone", () => {
    const { labels } = makeProject([10, 20, 30], [15, 25]);
    state().setLabels(labels, "test.pkg.slp");
    state().setNavigationDomain("labeled");
    state().setFrameIdx(15);
    state().incrementFrameIdx(1);
    expect(state().frameIdx).toBe(25);
  });

  it("skips the redundant 'imaged' step when cycling the scope button", () => {
    const { labels } = makeProject([10, 20, 30]);
    state().setLabels(labels, "test.pkg.slp");
    state().cycleNavigationDomain(); // labeled
    state().cycleNavigationDomain(); // suggested
    state().cycleNavigationDomain(); // imaged would match "all" here -> all
    expect(state().navigationDomain).toBe("all");

    useAppStore.setState({ snapToEmbeddedFrames: false });
    state().cycleNavigationDomain();
    state().cycleNavigationDomain();
    state().cycleNavigationDomain();
    expect(state().navigationDomain).toBe("imaged");
  });

  it("persists the preference", async () => {
    const { PERSISTED_KEYS } = await import("@/stores/appStore");
    expect(PERSISTED_KEYS).toContain("snapToEmbeddedFrames");
  });
});

describe("opening a package without its source", () => {
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
  });

  it("starts on the first embedded frame instead of a blank frame 0", () => {
    const { labels } = makeProject([10, 20, 30]);
    state().setLabels(labels, "test.pkg.slp");
    expect(state().frameIdx).toBe(10);
  });

  it("starts on frame 0 with the preference off or for a normal video", () => {
    useAppStore.setState({ snapToEmbeddedFrames: false });
    state().setLabels(makeProject([10, 20, 30]).labels, "test.pkg.slp");
    expect(state().frameIdx).toBe(0);
    useAppStore.setState({ snapToEmbeddedFrames: true });
    state().setLabels(makeProject(null).labels, "test.slp");
    expect(state().frameIdx).toBe(0);
  });
});
