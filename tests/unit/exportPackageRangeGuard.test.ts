/**
 * Regression tests for the disk-range overwrite guard in `exportLabelsPackage`
 * (`src/commands/exportPackageCommands.ts`), specifically the desktop streaming
 * export branch where `exportLabels` contains only non-embedded videos (e.g. a
 * mixed `>1 GB` `.pkg.slp` project whose user-labeled frames live on an
 * external `.mp4`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import * as realSio from "@talmolab/sleap-io.js";
import type { Labels } from "@talmolab/sleap-io.js";
import { markDiskRangeBackedLabels } from "@/lib/rangeReadGuard";

let saveDialogPath: string | null = "/data/big.pkg.slp";
const saveEmbeddedPkgStreamingMock = vi.fn(async () => {});
const toastErrors: Array<{ title: string; description?: string }> = [];
const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn((title: string, opts?: { description?: string }) => {
  toastErrors.push({ title, description: opts?.description });
});
const toastWarningMock = vi.fn();
const toastInfoMock = vi.fn();

vi.mock("@/lib/saveEmbeddedPkgStreaming", () => ({
  saveEmbeddedPkgStreaming: saveEmbeddedPkgStreamingMock,
}));

vi.mock("@/lib/saveEmbeddedPkgOpfs", () => ({
  isOpfsSaveSupported: () => false,
  pickSlpSaveDestination: vi.fn(),
  exportNewPkgOpfs: vi.fn(),
}));

vi.mock("@/lib/transcode/extractFrames", () => ({
  createTauriExtractFramesDeps: () => ({}),
  createFfmpegFrameReader: async () => null,
}));

vi.mock("@/platform/index", () => ({
  isTauri: true,
  getPlatform: async () => ({
    isTauri: true,
    showSaveDialog: async () => saveDialogPath,
    writeFile: vi.fn(async () => {}),
  }),
}));

vi.mock("@/commands/fileCommands", () => ({
  saveBytesFile: vi.fn(async () => null),
}));

vi.mock("@/lib/resolveVideos", () => ({
  prepareVideosForFrameReads: async () => () => {},
}));

vi.mock("@/lib/notify", () => ({
  toast: {
    success: toastSuccessMock,
    error: toastErrorMock,
    warning: toastWarningMock,
    info: toastInfoMock,
  },
}));

const { exportLabelsPackage } = await import("@/commands/exportPackageCommands");

/**
 * Build a mixed project opened lazily from `openPath`:
 *  - Video 0: embedded range-backed video inside `openPath` (no user frames)
 *  - Video 1: external `.mp4` video (has a user-labeled frame)
 *
 * Exporting `"user"` level subsets to Video 1 only, so `exportLabels.videos`
 * has `!some(v => v.hasEmbeddedImages)` and enters the streaming export branch.
 */
function makeMixedRangeBackedProject(openPath: string): Labels {
  const skeleton = new realSio.Skeleton({ name: "mouse", nodes: ["nose"] });
  const fakeReader = {
    close: async () => {},
    getDatasetValue: async () => ({ value: new Uint8Array([1]) }),
  };
  const embeddedVideo = new realSio.Video({
    filename: openPath,
    backend: { filename: openPath, h5file: fakeReader } as unknown as realSio.VideoBackend,
    backendMetadata: { shape: [10, 64, 64, 1], hasEmbeddedImages: true },
    openBackend: false,
  });
  Object.defineProperty(embeddedVideo, "hasEmbeddedImages", {
    value: true,
    configurable: true,
  });

  const externalVideo = new realSio.Video({
    filename: "/data/external.mp4",
    backend: {} as unknown as realSio.VideoBackend,
    backendMetadata: { shape: [10, 64, 64, 1], hasEmbeddedImages: false },
    openBackend: false,
  });
  Object.defineProperty(externalVideo, "hasEmbeddedImages", {
    value: false,
    configurable: true,
  });

  const inst = realSio.Instance.empty({ skeleton });
  inst.points[0].xy = [5, 5];
  inst.points[0].visible = true;

  const labels = new realSio.Labels({
    videos: [embeddedVideo, externalVideo],
    skeletons: [skeleton],
    tracks: [],
    labeledFrames: [
      new realSio.LabeledFrame({
        video: externalVideo,
        frameIdx: 0,
        instances: [inst],
      }),
    ],
  });
  markDiskRangeBackedLabels(labels, openPath);
  return labels;
}

beforeEach(() => {
  saveDialogPath = "/data/big.pkg.slp";
  toastErrors.length = 0;
  saveEmbeddedPkgStreamingMock.mockClear();
  toastSuccessMock.mockClear();
  toastErrorMock.mockClear();
  toastWarningMock.mockClear();
  toastInfoMock.mockClear();
  (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated = true;
});

afterEach(() => {
  delete (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
});

describe("exportLabelsPackage streaming branch — disk range overwrite guard", () => {
  it("refuses overwriting the open range-backed .pkg.slp when exporting user frames from an external video", async () => {
    const openPath = "/data/big.pkg.slp";
    const labels = makeMixedRangeBackedProject(openPath);
    saveDialogPath = openPath;

    const result = await exportLabelsPackage(labels, "big.pkg.slp", "user");

    expect(result).toBeNull();
    expect(saveEmbeddedPkgStreamingMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastErrors[0]?.description).toContain(
      "Choose a different filename so the currently open project file is not overwritten.",
    );
  });

  it("refuses overwriting on Windows when the save dialog returns a different path casing", async () => {
    const openPath = "C:\\Users\\Lab\\Project\\Big.pkg.slp";
    const labels = makeMixedRangeBackedProject(openPath);
    saveDialogPath = "c:\\users\\lab\\project\\BIG.PKG.SLP";

    const result = await exportLabelsPackage(labels, "Big.pkg.slp", "user");

    expect(result).toBeNull();
    expect(saveEmbeddedPkgStreamingMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastErrors[0]?.description).toContain(
      "Choose a different filename so the currently open project file is not overwritten.",
    );
  });

  it("allows streaming export to a different destination filename", async () => {
    const openPath = "/data/big.pkg.slp";
    const destPath = "/data/big_user_subset.pkg.slp";
    const labels = makeMixedRangeBackedProject(openPath);
    saveDialogPath = destPath;

    const result = await exportLabelsPackage(labels, "big.pkg.slp", "user");

    expect(result).toBe(destPath);
    expect(saveEmbeddedPkgStreamingMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).toHaveBeenCalledTimes(1);
  });
});
