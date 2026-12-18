import { describe, it, expect, beforeEach } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadSlp,
  saveSlpToBytes,
  Video,
  type Format3Summary,
  type Labels,
  type SlpSourceFormat,
} from "@talmolab/sleap-io.js";
import { markVideoRelinked, resolveExternalVideos, setVideoPath } from "@/lib/resolveVideos";
import { useAppStore } from "@/stores/appStore";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";

// A video found at a new location must be saved with that location. sleap-io.js
// writes `backendMetadata.filename` (set in every SLEAP-written file) instead of
// `video.filename` when it exists, so relinking has to update both; sleap-nn
// reads the saved file, not the app's memory.

const FIXTURE = join(import.meta.dir, "../fixtures/minimal_instance.slp");

async function loadFixture(): Promise<Labels> {
  return loadSlp(new Uint8Array(readFileSync(FIXTURE)), { openVideos: false });
}

async function savedVideoPath(labels: Labels): Promise<string> {
  const bytes = await saveSlpToBytes(labels);
  const reopened = await loadSlp(bytes, { openVideos: false });
  return reopened.videos[0].filename as string;
}

describe("relinked video paths are saved", () => {
  it("the fixture stores its path in backendMetadata.filename (the case that broke)", async () => {
    const labels = await loadFixture();
    expect(typeof labels.videos[0].backendMetadata.filename).toBe("string");
  });

  it("setVideoPath changes the saved path, not just the in-memory one", async () => {
    const labels = await loadFixture();
    setVideoPath(labels.videos[0], "/new/place/clip.mp4");
    expect(labels.videos[0].filename).toBe("/new/place/clip.mp4");
    expect(await savedVideoPath(labels)).toBe("/new/place/clip.mp4");
  });

  it("a video found automatically on open is saved at its new path", async () => {
    const labels = await loadFixture();
    const moved = "/new/proj/centered_pair_low_quality.mp4";
    await resolveExternalVideos(labels, {
      projectPath: "/new/proj/labels.slp",
      exists: async (p: string) => p === moved,
      readFile: async () => new Uint8Array(),
      lazy: true,
    });
    expect(labels.videos[0].filename).toBe(moved);
    expect(await savedVideoPath(labels)).toBe(moved);
  });

  it("doesn't add backendMetadata.filename to a video that has none", () => {
    const video = new Video({ filename: "/a.mp4", backendMetadata: { shape: [1, 8, 8, 1] }, openBackend: false });
    setVideoPath(video, "/b.mp4");
    expect(video.filename).toBe("/b.mp4");
    expect("filename" in video.backendMetadata).toBe(false);
  });
});

const SUMMARY: Format3Summary = {
  formatId: 3,
  unlabeledPoints: 0,
  unlabeledUserPoints: 0,
  unlabeledPredictedPoints: 0,
  metadataKeys: { instances: [], frames: [], bboxes: [], points: [], pred_points: [] },
  unknownColumns: [],
  unreadTables: [],
  lossless: false,
};

describe("markVideoRelinked View-only guard", () => {
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    dirtyFrameTracker.clear();
  });

  it("does not dirty the project when opened View-only", async () => {
    const labels = await loadFixture();
    const sf: SlpSourceFormat = Object.freeze({
      formatId: 3,
      access: "view",
      summary: SUMMARY,
      labelsPath: "/data/x.slp",
    });
    labels.sourceFormat = sf;
    useAppStore.getState().setLabels(labels, "x.slp", "/data/x.slp");
    expect(useAppStore.getState().hasChanges).toBe(false);

    markVideoRelinked();

    expect(useAppStore.getState().hasChanges).toBe(false);
    expect(useAppStore.getState().editSeq).toBe(0);
    expect(dirtyFrameTracker.needsFullSnapshot).toBe(false);
  });

  it("marks the project changed and structural when editable", async () => {
    const labels = await loadFixture();
    useAppStore.getState().setLabels(labels, "x.slp", "/data/x.slp");
    expect(useAppStore.getState().hasChanges).toBe(false);

    markVideoRelinked();

    expect(useAppStore.getState().hasChanges).toBe(true);
    expect(useAppStore.getState().editSeq).toBe(1);
    expect(dirtyFrameTracker.needsFullSnapshot).toBe(true);
  });
});
