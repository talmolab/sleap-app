/**
 * Opening bare media (a video with no `.slp`) as an untitled project
 * (`src/lib/openMedia.ts`): the extension routing every entry point uses, the
 * HDF5 quick-open plan, and `openMediaAsProject` itself — blank labels, video
 * added, frame 0, and a CLEAN project (no unsaved-changes prompt, no autosave
 * trigger) until the first real edit.
 *
 * The real-decode cases use a synthetic `.seq` (the one format that decodes
 * under bun — WebCodecs/Mp4Box can't, see resolveVideos.ts near
 * `backendKindForFilename`); the rest inject `addVideo` at the standalone-video
 * boundary.
 */

import { describe, it, expect, beforeEach, vi } from "../bun-test";
import path from "node:path";
import { Labels, Video, loadSlp, saveSlpToBytes } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useNewProjectSeedStore } from "@/stores/newProjectSeedStore";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { decideAutosaveWrite } from "@/lib/incrementalAutosave";
import { hasUnsavedWork } from "@/lib/unsavedGuard";
import type { PickedVideoFile } from "@/lib/resolveVideos";
import { buildSeqFile } from "./helpers/seqFixture";
import { openWithRealH5wasm } from "./helpers/h5wasmWorkerMirror";

const toastFns = {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
};
const mockToast = Object.assign(vi.fn(), toastFns);
vi.mock("@/lib/notify", () => ({ toast: mockToast }));

// Imported after the notify mock (bun's mock.module is not hoisted).
const {
  classifyOpenTarget,
  isMediaOpenTarget,
  inferHdf5InputFormat,
  planHdf5QuickOpen,
  toPickedMedia,
  openMediaAsProject,
  MEDIA_OPEN_EXTS,
} = await import("@/lib/openMedia");
const { findRawMovieDatasets } = await import("@/lib/hdf5VideoSource");

function resetAll() {
  useAppStore.setState(useAppStore.getInitialState());
  useNewProjectSeedStore.setState({ pendingVideos: [] });
  dirtyFrameTracker.clear();
  mockToast.mockReset();
  for (const fn of Object.values(toastFns)) fn.mockReset();
}

/** A stand-in for the standalone-video path: "opens" every name not in `fail`. */
function fakeAddVideo(fail: string[] = []) {
  const calls: { picked: PickedVideoFile; hdf5: unknown }[] = [];
  const addVideo = vi.fn(
    async (labels: Labels, picked: PickedVideoFile, _gray?: boolean | null, hdf5?: unknown) => {
      calls.push({ picked, hdf5 });
      const name = picked.absPath ?? picked.file.name;
      if (fail.some((f) => name.endsWith(f))) return null;
      const video = new Video({ filename: name, openBackend: false });
      video.shape = [10, 4, 6, 1];
      labels.addVideo(video);
      return video;
    },
  );
  return { addVideo: addVideo as never, calls };
}

describe("classifyOpenTarget (extension routing, nothing read)", () => {
  it("routes .slp and .pkg.slp to the project loader", () => {
    expect(classifyOpenTarget("labels.slp")).toBe("slp");
    expect(classifyOpenTarget("C:\\data\\train.pkg.slp")).toBe("slp");
    expect(classifyOpenTarget("/data/Labels.SLP")).toBe("slp");
  });

  it("routes every supported video format, m4v and raw HDF5 movies to media", () => {
    for (const name of [
      "clip.mp4",
      "clip.M4V",
      "C:\\Users\\me\\Videos\\clip.mkv",
      "/mnt/a b/clip.mov",
      "clip.webm",
      "clip.avi",
      "clip.wmv",
      "clip.mpg",
      "clip.ts",
      "rig.seq",
      "movie.h5",
      "movie.hdf5",
      // TIFF stacks and still images (several images open as one sequence).
      "stack.tif",
      "C:\\scope\\Stack.TIFF",
      "frame.png",
      "frame_001.JPG",
      "shot.jpeg",
      "old.bmp",
      // A folder target (trailing separator): its images, as one sequence.
      "C:\\scope\\frames\\",
      "/data/frames/",
    ]) {
      expect(classifyOpenTarget(name)).toBe("media");
      expect(isMediaOpenTarget(name)).toBe(true);
    }
  });

  it("calls everything else unsupported, including Analysis HDF5 exports", () => {
    for (const name of ["notes.txt", "noext", "predictions.analysis.h5", "data.nwb", "/"]) {
      expect(classifyOpenTarget(name)).toBe("unsupported");
    }
  });

  it("offers every video extension plus h5/hdf5 to the pickers", () => {
    expect(MEDIA_OPEN_EXTS).toContain("mp4");
    expect(MEDIA_OPEN_EXTS).toContain("m4v");
    expect(MEDIA_OPEN_EXTS).toContain("h5");
    expect(MEDIA_OPEN_EXTS).toContain("hdf5");
    expect(MEDIA_OPEN_EXTS).not.toContain("slp");
  });
});

describe("HDF5 quick-open plan", () => {
  it("infers the channel layout only when one end holds a channel count", () => {
    expect(inferHdf5InputFormat([2, 64, 96, 3])).toBe("channels_last");
    expect(inferHdf5InputFormat([2, 64, 96, 1])).toBe("channels_last");
    expect(inferHdf5InputFormat([2, 3, 64, 96])).toBe("channels_first");
    expect(inferHdf5InputFormat([9, 3, 64, 3])).toBeNull(); // both ends plausible
    expect(inferHdf5InputFormat([9, 64, 96, 48])).toBeNull(); // neither
    expect(inferHdf5InputFormat([9, 64, 96])).toBeNull(); // not rank 4
  });

  it("auto-picks exactly one rank-4 dataset with a clear layout", () => {
    expect(planHdf5QuickOpen([{ dataset: "/box", shape: [2, 64, 96, 3] }])).toEqual({
      kind: "auto",
      options: { dataset: "/box", inputFormat: "channels_last" },
    });
    expect(planHdf5QuickOpen([{ dataset: "/m", shape: [5, 1, 32, 48] }])).toEqual({
      kind: "auto",
      options: { dataset: "/m", inputFormat: "channels_first" },
    });
  });

  it("asks (never guesses) for several datasets or an unclear layout", () => {
    expect(
      planHdf5QuickOpen([
        { dataset: "/a", shape: [2, 64, 96, 3] },
        { dataset: "/b", shape: [2, 64, 96, 3] },
      ]),
    ).toEqual({ kind: "choose", reason: "several-datasets" });
    expect(planHdf5QuickOpen([{ dataset: "/a", shape: [2, 3, 64, 3] }])).toEqual({
      kind: "choose",
      reason: "unclear-layout",
    });
  });

  it("leaves a file with no raw movie to the package auto-detect", () => {
    expect(planHdf5QuickOpen([])).toEqual({ kind: "auto" });
  });

  it("reads datasets + stored shapes from a real file (two movies → chooser)", async () => {
    const movie = path.join(import.meta.dir, "..", "fixtures", "raw_movie.h5");
    const h5 = await openWithRealH5wasm(movie);
    try {
      const datasets = await findRawMovieDatasets(h5);
      expect(datasets).toEqual([
        { dataset: "/box", shape: [2, 64, 96, 3] },
        { dataset: "/g/first", shape: [2, 3, 64, 96] },
      ]);
      expect(planHdf5QuickOpen(datasets).kind).toBe("choose");
      // Each one on its own would auto-open with the right layout.
      expect(planHdf5QuickOpen([datasets[1]!])).toEqual({
        kind: "auto",
        options: { dataset: "/g/first", inputFormat: "channels_first" },
      });
    } finally {
      await h5.close();
    }
  });
});

describe("toPickedMedia", () => {
  it("turns paths into by-path entries and Files into browser entries", () => {
    const file = new File(["x"], "a.mp4");
    const picked: PickedVideoFile = { file: new File([], "b.mp4"), absPath: "/b.mp4" };
    const out = toPickedMedia(["C:\\v\\clip.mp4", file, picked]);
    expect(out[0]!.absPath).toBe("C:\\v\\clip.mp4");
    expect(out[0]!.file.name).toBe("clip.mp4");
    expect(out[0]!.file.size).toBe(0); // no bytes read for a path
    expect(out[1]).toEqual({ file, absPath: null });
    expect(out[2]).toBe(picked);
  });
});

describe("openMediaAsProject — real .seq decode", () => {
  beforeEach(resetAll);

  it("lands in a blank, untitled, CLEAN project showing the video at frame 0", async () => {
    const file = buildSeqFile({ name: "rig.seq", width: 6, height: 4, frames: 5, fps: 25 });
    const editSeqChanges: number[] = [];
    const unsub = useAppStore.subscribe((s) => s.editSeq, (v) => editSeqChanges.push(v));

    const result = await openMediaAsProject([file]);
    unsub();

    expect(result.outcome).toBe("opened");
    expect(result.opened).toEqual(["rig.seq"]);
    const s = useAppStore.getState();
    expect(s.projectLoaded).toBe(true);
    expect(s.labels).not.toBeNull();
    // Blank project: one empty skeleton, the one video, no labels.
    expect(s.labels!.skeletons).toHaveLength(1);
    expect(s.labels!.skeletons[0]!.nodes).toHaveLength(0);
    expect(s.labels!.videos).toHaveLength(1);
    expect(s.labels!.labeledFrames).toHaveLength(0);
    const video = s.labels!.videos[0]!;
    expect(video.filename).toBe("rig.seq");
    expect(video.shape).toEqual([5, 4, 6, 1]); // probed: 5 frames of 4x6 gray
    expect(video.fps).toBe(25);
    expect(s.video).toBe(video);
    expect(s.frameIdx).toBe(0);
    // Untitled: no project file or name, but the media identity for the title.
    expect(s.filename).toBeNull();
    expect(s.projectPath).toBeNull();
    expect(s.quickOpenMedia).toEqual({ name: "rig.seq", count: 1, path: null });
    // Clean: nothing to prompt about, nothing for autosave (keyed on editSeq).
    expect(s.hasChanges).toBe(false);
    expect(hasUnsavedWork(s)).toBe(false);
    expect(editSeqChanges).toEqual([]);
    expect(s.labelsDraftPath).toBeNull();
    expect(dirtyFrameTracker.hasPending()).toBe(false);
    expect(s.isLoading).toBe(false);
  });

  it("dirties on the first real edit, and that edit's autosave writes a full base", async () => {
    await openMediaAsProject([buildSeqFile({ name: "a.seq", width: 4, height: 3, frames: 2 })]);
    const editSeq = useAppStore.getState().editSeq;

    // What every label edit does (commands add precise scope on top).
    useAppStore.getState().markChanged();

    const s = useAppStore.getState();
    expect(s.hasChanges).toBe(true);
    expect(s.editSeq).toBe(editSeq + 1);
    expect(dirtyFrameTracker.hasPending()).toBe(true);
    // No markStructural at open time is needed: a new project has no draft
    // base yet, so the first autosave tick always writes a full snapshot.
    const drained = dirtyFrameTracker.drain();
    expect(drained.needsFullSnapshot).toBe(false);
    expect(
      decideAutosaveWrite({
        hasBase: false,
        needsFullSnapshot: drained.needsFullSnapshot,
        dirtyFrameCount: drained.frames.length,
        journalBytes: 0,
        journalMaxBytes: 1 << 20,
      }),
    ).toBe("full");
  });

  it("a later Save As writes the video into the .slp", async () => {
    await openMediaAsProject([buildSeqFile({ name: "b.seq", width: 4, height: 3, frames: 3 })]);
    const labels = useAppStore.getState().labels!;
    const bytes = await saveSlpToBytes(labels);
    const reopened = await loadSlp(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      { openVideos: false },
    );
    expect(reopened.videos).toHaveLength(1);
    expect(reopened.videos[0]!.filename).toBe("b.seq");
    expect(reopened.skeletons).toHaveLength(1);
  });
});

describe("openMediaAsProject — routing and failures", () => {
  beforeEach(resetAll);

  it("opens several files as one project and remembers the first for the title", async () => {
    const { addVideo } = fakeAddVideo();
    const result = await openMediaAsProject(["C:\\v\\one.mp4", "C:\\v\\two.avi"], { addVideo });
    expect(result.outcome).toBe("opened");
    const s = useAppStore.getState();
    expect(s.labels!.videos.map((v) => v.filename)).toEqual(["C:\\v\\one.mp4", "C:\\v\\two.avi"]);
    expect(s.quickOpenMedia).toEqual({ name: "one.mp4", count: 2, path: "C:\\v\\one.mp4" });
    expect(s.hasChanges).toBe(false);
  });

  it("partial failure opens what worked and names what didn't", async () => {
    const { addVideo } = fakeAddVideo(["bad.mp4"]);
    const result = await openMediaAsProject(["/v/good.mp4", "/v/bad.mp4"], { addVideo });
    expect(result.outcome).toBe("opened");
    expect(result.failed).toEqual(["bad.mp4"]);
    expect(useAppStore.getState().labels!.videos).toHaveLength(1);
    expect(toastFns.warning).toHaveBeenCalledTimes(1);
    expect(String(toastFns.warning.mock.calls[0]![0])).toContain("1 of 2");
  });

  it("total failure leaves Welcome as it was", async () => {
    const { addVideo } = fakeAddVideo(["a.mp4", "b.mp4"]);
    const result = await openMediaAsProject(["/v/a.mp4", "/v/b.mp4"], { addVideo });
    expect(result.outcome).toBe("failed");
    expect(useAppStore.getState().projectLoaded).toBe(false);
    expect(useAppStore.getState().labels).toBeNull();
    expect(toastFns.error).toHaveBeenCalledTimes(1);
  });

  it("an unsupported file is refused without opening anything", async () => {
    const { addVideo } = fakeAddVideo();
    const result = await openMediaAsProject(["/v/notes.txt"], { addVideo });
    expect(result.outcome).toBe("nothing");
    expect(addVideo).not.toHaveBeenCalled();
    expect(useAppStore.getState().projectLoaded).toBe(false);
    expect(toastFns.error).toHaveBeenCalledTimes(1);
  });

  it("keeps the current project when the user won't discard unsaved work", async () => {
    const current = new Labels();
    useAppStore.getState().setLabels(current, "mine.slp", "/p/mine.slp");
    useAppStore.getState().markChanged();
    const { addVideo } = fakeAddVideo();
    const result = await openMediaAsProject(["/v/clip.mp4"], {
      addVideo,
      confirmDiscard: async () => false,
    });
    expect(result.outcome).toBe("cancelled");
    expect(addVideo).not.toHaveBeenCalled();
    expect(useAppStore.getState().labels).toBe(current);
    expect(useAppStore.getState().hasChanges).toBe(true);
  });

  it("auto-opens an unambiguous HDF5 movie with its dataset + layout", async () => {
    const { addVideo, calls } = fakeAddVideo();
    const inspectHdf5 = vi.fn(async () => [{ dataset: "/box", shape: [2, 64, 96, 3] }]);
    const result = await openMediaAsProject(["/v/movie.h5"], {
      addVideo,
      inspectHdf5: inspectHdf5 as never,
    });
    expect(result.outcome).toBe("opened");
    expect(calls[0]!.hdf5).toEqual({ dataset: "/box", inputFormat: "channels_last" });
  });

  it("hands an ambiguous HDF5 movie (and its batch) to the New Project chooser", async () => {
    const { addVideo } = fakeAddVideo();
    const inspectHdf5 = vi.fn(async () => [
      { dataset: "/box", shape: [2, 64, 96, 3] },
      { dataset: "/g/first", shape: [2, 3, 64, 96] },
    ]);
    const result = await openMediaAsProject(["/v/clip.mp4", "/v/raw_movie.h5"], {
      addVideo,
      inspectHdf5: inspectHdf5 as never,
    });
    expect(result.outcome).toBe("chooser");
    expect(addVideo).not.toHaveBeenCalled();
    expect(useAppStore.getState().newProjectDialogOpen).toBe(true);
    expect(useNewProjectSeedStore.getState().pendingVideos.map((p) => p.absPath)).toEqual([
      "/v/clip.mp4",
      "/v/raw_movie.h5",
    ]);
    expect(useAppStore.getState().projectLoaded).toBe(false);
  });
});
