/**
 * `openMediaAsProject` with TIFF stacks, image sequences and folders: the same
 * clean, untitled project as for a video (no unsaved-changes prompt, no
 * autosave trigger), with several still images becoming ONE video.
 */

import { describe, it, expect, beforeEach, vi } from "../bun-test";
import path from "node:path";
import fs from "node:fs";
import { ImageVideoBackend, TiffVideoBackend } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { hasUnsavedWork } from "@/lib/unsavedGuard";

const toastFns = { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() };
const mockToast = Object.assign(vi.fn(), toastFns);
vi.mock("@/lib/notify", () => ({ toast: mockToast }));

const { openMediaAsProject } = await import("@/lib/openMedia");

const TIFF_DIR = path.join(import.meta.dir, "..", "fixtures", "tiff");
const fileOf = (name: string) => new File([fs.readFileSync(path.join(TIFF_DIR, name))], name);
const FRAMES = Array.from({ length: 8 }, (_, i) => `frame_00${i}.tif`);
const confirmDiscard = async () => true;

function expectCleanUntitled() {
  const st = useAppStore.getState();
  expect(st.projectLoaded).toBe(true);
  expect(st.hasChanges).toBe(false);
  expect(st.projectPath).toBeNull();
  expect(st.frameIdx).toBe(0);
  expect(hasUnsavedWork(st)).toBe(false);
  expect(dirtyFrameTracker.hasPending()).toBe(false);
  expect(st.isLoading).toBe(false);
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  dirtyFrameTracker.clear();
  mockToast.mockReset();
  for (const fn of Object.values(toastFns)) fn.mockReset();
});

describe("openMediaAsProject: TIFF stacks", () => {
  it("opens a dropped multi-page TIFF as one 8-frame video, clean", async () => {
    const res = await openMediaAsProject([fileOf("multipage.tif")], { confirmDiscard });
    expect(res.outcome).toBe("opened");
    const st = useAppStore.getState();
    expect(st.labels!.videos).toHaveLength(1);
    expect(st.video!.backend).toBeInstanceOf(TiffVideoBackend);
    expect(st.video!.shape).toEqual([8, 128, 128, 1]);
    expect(st.quickOpenMedia).toEqual({ name: "multipage.tif", count: 1, path: null });
    expectCleanUntitled();
  });

  it("explains an unsupported TIFF and leaves the Welcome screen as it was", async () => {
    const res = await openMediaAsProject([fileOf("codec_jpeg_rgb.tif")], { confirmDiscard });
    expect(res.outcome).toBe("failed");
    expect(useAppStore.getState().projectLoaded).toBe(false);
    expect(String((toastFns.error.mock.calls[0] as unknown[])[0])).toContain("unsupported TIFF");
  });
});

describe("openMediaAsProject: image sequences", () => {
  it("opens the 8 frame files dropped together as ONE 8-frame video in order", async () => {
    const shuffled = [3, 7, 0, 5, 1, 6, 2, 4].map((i) => fileOf(FRAMES[i]!));
    const res = await openMediaAsProject(shuffled, { confirmDiscard });
    expect(res.outcome).toBe("opened");
    expect(res.opened).toEqual(["frame_000.tif + 7 images"]);
    const st = useAppStore.getState();
    expect(st.labels!.videos).toHaveLength(1);
    expect(st.video!.backend).toBeInstanceOf(ImageVideoBackend);
    expect(st.video!.filename).toEqual(FRAMES);
    expect(st.video!.shape![0]).toBe(8);
    expect(st.quickOpenMedia).toMatchObject({ name: "frame_000.tif + 7 images", count: 1 });
    expectCleanUntitled();
  });

  it("opens a mixed selection: the stack alone, the stills as one sequence", async () => {
    const res = await openMediaAsProject(
      [fileOf("multipage.tif"), fileOf(FRAMES[1]!), fileOf(FRAMES[0]!)],
      { confirmDiscard }
    );
    expect(res.opened).toEqual(["multipage.tif", "frame_000.tif + 1 image"]);
    const videos = useAppStore.getState().labels!.videos;
    expect(videos.map((v) => v.shape![0])).toEqual([8, 2]);
    expectCleanUntitled();
  });

  it("opens a folder target as its images (desktop listing injected)", async () => {
    let listed = 0;
    const listFolder = async () => {
      listed++;
      return FRAMES.map((n) => path.join(TIFF_DIR, n));
    };
    const res = await openMediaAsProject([TIFF_DIR + path.sep], { confirmDiscard, listFolder });
    expect(res.outcome).toBe("opened");
    expect(listed).toBe(1);
    const st = useAppStore.getState();
    expect(st.video!.shape![0]).toBe(8);
    // The window registers the folder, so dropping it again focuses this window.
    expect(st.quickOpenMedia!.path).toBe(TIFF_DIR);
    expectCleanUntitled();
  });

  it("names an empty folder instead of opening nothing silently", async () => {
    const res = await openMediaAsProject(["/no/images/"], {
      confirmDiscard,
      listFolder: async () => [],
    });
    expect(res.outcome).toBe("nothing");
    expect(res.skipped).toEqual(["images (no images)"]);
    expect(toastFns.error).toHaveBeenCalled();
  });
});
