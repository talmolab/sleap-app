/**
 * Unit tests for the `>1 GB` disk-range-backed `.pkg.slp` reopen-after-rewrite
 * guard (`rangeReadGuard.ts`, `loadProject.ts`, `saveProject.ts`).
 *
 * Verifies:
 *  (a) Full atomic rewrite (both in-memory and streaming) of a range-read
 *      `.pkg.slp` triggers a clean reload from disk, retires/closes the old
 *      range reader, preserves view state (video/frame/skeleton), and makes
 *      subsequent frame reads & saves use the NEW file's offsets.
 *  (b) Fast in-place label save (`saveLabelsInPlace` returning `{ ok: true }`)
 *      does NOT unnecessarily reload or retire the live range reader.
 *  (c) Save As to a different path behaves safely (reloads to bind to the new
 *      active path; if reload fails, leaves `projectPath` on the untouched
 *      original file with valid handles; `saveSlpCopy` to a different path does
 *      not reload, while `saveSlpCopy` targeting the open file is refused).
 *  (d) Reload failure after overwriting the open source file immediately
 *      retires/closes stale range handles, marks the `Labels` invalidated,
 *      surfaces a blocking error (no green success toast), and blocks every
 *      subsequent save / Save As / copy / streaming / in-place / payload write.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import * as realSio from "@talmolab/sleap-io.js";
import type { Labels } from "@talmolab/sleap-io.js";
import {
  StaleRangeBackendError,
  assertRangeBackendsValid,
  hasDiskRangeBackedVideos,
  isRangeBackendsInvalidated,
  isSameDiskPath,
  markDiskRangeBackedLabels,
  normalizeDiskPath,
} from "@/lib/rangeReadGuard";

// --- simulated disk + range reader state (reset per test) --------------------
type InPlaceResult = { ok: true } | { ok: false; reason: string };

let inPlaceResult: InPlaceResult = { ok: false, reason: "python enum points" };
let saveDialogPath: string | null = "/data/other.pkg.slp";
let reloadShouldFail = false;
let reloadErrorMessage = "simulated I/O read failure";
let reloadCalls: Array<{ path: string; frameIdx?: number; videoIdx?: number }> = [];

/** Simulated on-disk file table: path -> { size, tag (identifies written generation) }. */
const diskFiles = new Map<string, { size: number; tag: string }>();
const createdReaders: FakeH5Reader[] = [];

const RANGE_THRESHOLD = 1_000_000_000;
const STREAMING_THRESHOLD = 3 * 1024 * 1024 * 1024;

class FakeH5Reader {
  path: string;
  generationTag: string;
  closed = false;

  constructor(path: string, generationTag: string) {
    this.path = path;
    this.generationTag = generationTag;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async getKeys(_p: string): Promise<string[]> {
    return ["video", "frame_numbers"];
  }

  async getDatasetMeta(_p: string): Promise<{ shape: number[] }> {
    return { shape: [10] };
  }

  async getDatasetValue(_p: string): Promise<{ value: Uint8Array }> {
    return { value: new TextEncoder().encode(this.generationTag) };
  }

  keys(): string[] {
    return ["video0"];
  }
}

class FakeLeafBackend {
  filename: string;
  datasetPath = "video0/video";
  h5file: FakeH5Reader;
  metaCache: { cachedOffset: number } | null = { cachedOffset: 123 };
  legacy: { whole: Uint8Array | null; offsets: number[] | null } = {
    whole: new Uint8Array([1, 2]),
    offsets: [0],
  };
  ensureLoaded = vi.fn(async () => {});

  constructor(path: string, reader: FakeH5Reader) {
    this.filename = path;
    this.h5file = reader;
  }

  async getFrame(frameIdx: number): Promise<Uint8Array> {
    const res = await this.h5file.getDatasetValue(`video0/video/${frameIdx}`);
    return res.value;
  }
}

class FakeWrapperBackend {
  inner: FakeLeafBackend;

  constructor(inner: FakeLeafBackend) {
    this.inner = inner;
  }

  async getFrame(frameIdx: number): Promise<Uint8Array> {
    return this.inner.getFrame(frameIdx);
  }
}

function makeFakeReader(path: string, generationTag: string): FakeH5Reader {
  const reader = new FakeH5Reader(path, generationTag);
  createdReaders.push(reader);
  return reader;
}

function makeRangeBackedLabels(
  path: string,
  generationTag: string,
  opts: { wrapped?: boolean; numFrames?: number } = {},
): { labels: Labels; reader: FakeH5Reader } {
  const reader = makeFakeReader(path, generationTag);
  const leafBackend = new FakeLeafBackend(path, reader);
  const backend = opts.wrapped ? new FakeWrapperBackend(leafBackend) : leafBackend;
  const video = new realSio.Video({
    filename: path,
    backend: backend as unknown as realSio.VideoBackend,
    backendMetadata: { shape: [opts.numFrames ?? 50, 64, 64, 1], hasEmbeddedImages: true },
    openBackend: false,
  });
  Object.defineProperty(video, "hasEmbeddedImages", { value: true, configurable: true });
  const skeleton = new realSio.Skeleton({ name: "mouse", nodes: ["nose"] });
  const labels = new realSio.Labels({
    videos: [video],
    skeletons: [skeleton],
    tracks: [],
    labeledFrames: [],
  });
  markDiskRangeBackedLabels(labels, path);
  return { labels, reader };
}

// --- mocks -------------------------------------------------------------------
const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();
const toastWarningMock = vi.fn();
const toastInfoMock = vi.fn();

const saveLabelsInPlaceMock = vi.fn(async (labels: Labels) => {
  assertRangeBackendsValid(labels);
  return inPlaceResult;
});

let writeSeq = 0;
const saveEmbeddedPkgStreamingMock = vi.fn(
  async (labels: Labels, destPath: string, _sourcePath: string | null) => {
    assertRangeBackendsValid(labels);
    writeSeq += 1;
    const prevSize = diskFiles.get(destPath)?.size ?? STREAMING_THRESHOLD + 100;
    diskFiles.set(destPath, {
      size: prevSize,
      tag: `STREAM_GEN_${writeSeq}`,
    });
  },
);

const saveSlpToBytesMock = vi.fn(async () => {
  writeSeq += 1;
  return new TextEncoder().encode(`MEM_GEN_${writeSeq}`);
});

const tempWrites = new Map<string, Uint8Array>();
const writeFileMock = vi.fn(async (path: string, bytes: Uint8Array) => {
  tempWrites.set(path, new Uint8Array(bytes));
  if (!path.includes(".sleap-tmp")) {
    diskFiles.set(path, {
      size: diskFiles.get(path)?.size ?? RANGE_THRESHOLD + 500,
      tag: new TextDecoder().decode(bytes),
    });
  }
});

const renameFileMock = vi.fn(async (from: string, to: string) => {
  const bytes = tempWrites.get(from);
  tempWrites.delete(from);
  const tag = bytes ? new TextDecoder().decode(bytes) : `RENAME_GEN_${++writeSeq}`;
  const prevSize = diskFiles.get(to)?.size ?? RANGE_THRESHOLD + 500;
  diskFiles.set(to, { size: prevSize, tag });
});

const removeFileMock = vi.fn(async (path: string) => {
  tempWrites.delete(path);
});

const fileSizeMock = vi.fn(async (path: string) => {
  const entry = diskFiles.get(path);
  if (!entry) throw new Error(`ENOENT: ${path}`);
  return entry.size;
});

const showSaveDialogMock = vi.fn(async () => saveDialogPath);

const reloadProjectFromPathMock = vi.fn(
  async (
    path: string,
    opts?: { preserveView?: { videoIdx: number; frameIdx: number; skeletonIdx: number } },
  ) => {
    reloadCalls.push({
      path,
      frameIdx: opts?.preserveView?.frameIdx,
      videoIdx: opts?.preserveView?.videoIdx,
    });
    if (reloadShouldFail) {
      throw new Error(reloadErrorMessage);
    }
    const entry = diskFiles.get(path);
    if (!entry) throw new Error(`File missing on reload: ${path}`);
    const { labels: reloaded } = makeRangeBackedLabels(path, entry.tag);
    const store = useAppStore.getState();
    const basename = path.split(/[\\/]/).pop() ?? path;
    store.setLabels(reloaded, basename, path);
    if (opts?.preserveView) {
      const targetVideo = reloaded.videos[opts.preserveView.videoIdx] ?? reloaded.videos[0];
      if (targetVideo) {
        store.setVideo(targetVideo);
        store.setFrameIdx(opts.preserveView.frameIdx);
      }
    }
    store.bumpBackendSwapNonce();
    return reloaded;
  },
);

vi.mock("@talmolab/sleap-io.js", () => ({
  ...realSio,
  saveSlpToBytes: saveSlpToBytesMock,
}));
vi.mock("@/lib/saveLabelsInPlace", () => ({
  saveLabelsInPlace: saveLabelsInPlaceMock,
}));
vi.mock("@/lib/saveEmbeddedPkgStreaming", () => ({
  saveEmbeddedPkgStreaming: saveEmbeddedPkgStreamingMock,
  tempPathFor: (p: string) => `${p}.sleap-tmp`,
}));
vi.mock("@/lib/loadProject", () => ({
  reloadProjectFromPath: reloadProjectFromPathMock,
}));
vi.mock("@/lib/nativeRange", () => ({
  fileSize: fileSizeMock,
  readRange: vi.fn(),
}));
vi.mock("@/lib/nativeWrite", () => ({
  renameFile: renameFileMock,
  removeFile: removeFileMock,
  withNativeWriteHandle: <T,>(work: () => Promise<T>) => work(),
}));
vi.mock("@/platform/index", () => ({
  isTauri: true,
  getPlatform: async () => ({
    isTauri: true,
    writeFile: writeFileMock,
    readFile: vi.fn(async () => new Uint8Array()),
    exists: vi.fn(async () => true),
    showSaveDialog: showSaveDialogMock,
  }),
}));
vi.mock("@/lib/notify", () => ({
  toast: {
    success: toastSuccessMock,
    error: toastErrorMock,
    warning: toastWarningMock,
    info: toastInfoMock,
  },
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

const { useAppStore } = await import("@/stores/appStore");
const { saveProjectAsSlp, saveSlpCopy } = await import("@/lib/saveProject");
const { buildRemoteLabelsPayload } = await import("@/lib/remoteLabelsPayload");

function resetAll() {
  useAppStore.setState(useAppStore.getInitialState());
  diskFiles.clear();
  tempWrites.clear();
  createdReaders.length = 0;
  reloadCalls = [];
  writeSeq = 0;
  inPlaceResult = { ok: false, reason: "python enum points" };
  saveDialogPath = "/data/other.pkg.slp";
  reloadShouldFail = false;
  reloadErrorMessage = "simulated I/O read failure";
  for (const m of [
    toastSuccessMock,
    toastErrorMock,
    toastWarningMock,
    toastInfoMock,
    saveLabelsInPlaceMock,
    saveEmbeddedPkgStreamingMock,
    saveSlpToBytesMock,
    writeFileMock,
    renameFileMock,
    removeFileMock,
    fileSizeMock,
    showSaveDialogMock,
    reloadProjectFromPathMock,
  ]) {
    m.mockClear();
  }
}

describe("rangeReadGuard path normalization & detection", () => {
  it("normalizes slashes and Windows drive letter case for same-file checks", () => {
    expect(normalizeDiskPath("C:\\Data\\Proj\\big.pkg.slp")).toBe("c:/Data/Proj/big.pkg.slp");
    expect(isSameDiskPath("C:\\Data\\big.pkg.slp", "c:/Data//big.pkg.slp")).toBe(true);
    expect(isSameDiskPath("/data/a.pkg.slp", "/data/b.pkg.slp")).toBe(false);
  });

  it("detects wrapped streaming backends (crop/grayscale inner wrapper)", () => {
    const { labels } = makeRangeBackedLabels("/data/wrapped.pkg.slp", "GEN_0", { wrapped: true });
    expect(hasDiskRangeBackedVideos(labels, "/data/wrapped.pkg.slp")).toBe(true);
    expect(hasDiskRangeBackedVideos(labels, "/data/other.pkg.slp")).toBe(false);
    expect(hasDiskRangeBackedVideos(labels)).toBe(true);
  });
});

describe("saveProjectAsSlp — >1 GB range-read reopen-after-rewrite guard", () => {
  beforeEach(resetAll);

  it("(a) reloads after in-memory atomic full rewrite, retires old reader, preserves frameIdx, and subsequent reads/saves use new offsets", async () => {
    const path = "/data/big_2gb.pkg.slp";
    diskFiles.set(path, { size: RANGE_THRESHOLD + 500_000_000, tag: "GEN_OLD" });
    const { labels: oldLabels, reader: oldReader } = makeRangeBackedLabels(path, "GEN_OLD", {
      wrapped: true,
    });

    useAppStore.getState().setLabels(oldLabels, "big_2gb.pkg.slp", path);
    useAppStore.getState().setVideo(oldLabels.videos[0]);
    useAppStore.getState().setFrameIdx(17);
    const swapBefore = useAppStore.getState().backendSwapNonce;

    await saveProjectAsSlp(oldLabels, "big_2gb.pkg.slp");

    // In-place refused -> atomic in-memory rewrite ran -> reload ran.
    expect(saveLabelsInPlaceMock).toHaveBeenCalledTimes(1);
    expect(renameFileMock).toHaveBeenCalledTimes(1);
    expect(reloadCalls).toEqual([{ path, frameIdx: 17, videoIdx: 0 }]);

    // Old reader was closed and poisoned so stale offsets can never be read.
    expect(oldReader.closed).toBe(true);
    await expect(oldReader.getDatasetValue("video0/video")).rejects.toThrow(
      StaleRangeBackendError,
    );

    // Store now holds the freshly reloaded Labels at the preserved frame index.
    const state = useAppStore.getState();
    expect(state.labels).not.toBe(oldLabels);
    expect(state.frameIdx).toBe(17);
    expect(state.projectPath).toBe(path);
    expect(state.backendSwapNonce).toBeGreaterThan(swapBefore);
    expect(toastSuccessMock).toHaveBeenCalledTimes(1);

    // Subsequent frame read uses the NEW file's offsets/data.
    const newVideoBackend = state.labels!.videos[0].backend as unknown as {
      getFrame: (i: number) => Promise<Uint8Array>;
    };
    const frameBytes = await newVideoBackend.getFrame(17);
    expect(new TextDecoder().decode(frameBytes)).toBe("MEM_GEN_1");

    // Subsequent full save on the reloaded project succeeds cleanly and reloads GEN_2.
    await saveProjectAsSlp(state.labels!, "big_2gb.pkg.slp");
    expect(reloadCalls).toHaveLength(2);
    const state2 = useAppStore.getState();
    const frameBytes2 = await (
      state2.labels!.videos[0].backend as unknown as {
        getFrame: (i: number) => Promise<Uint8Array>;
      }
    ).getFrame(17);
    expect(new TextDecoder().decode(frameBytes2)).toBe("MEM_GEN_2");
  });

  it("(a2) reloads after streaming (>3 GB) full rewrite overwriting the open source file", async () => {
    const path = "/data/huge_4gb.pkg.slp";
    diskFiles.set(path, { size: STREAMING_THRESHOLD + 1_000, tag: "GEN_OLD" });
    const { labels: oldLabels, reader: oldReader } = makeRangeBackedLabels(path, "GEN_OLD");

    useAppStore.getState().setLabels(oldLabels, "huge_4gb.pkg.slp", path);
    useAppStore.getState().setVideo(oldLabels.videos[0]);
    useAppStore.getState().setFrameIdx(9);

    await saveProjectAsSlp(oldLabels, "huge_4gb.pkg.slp");

    expect(saveEmbeddedPkgStreamingMock).toHaveBeenCalledTimes(1);
    expect(reloadCalls).toEqual([{ path, frameIdx: 9, videoIdx: 0 }]);
    expect(oldReader.closed).toBe(true);
    const newFrame = await (
      useAppStore.getState().labels!.videos[0].backend as unknown as {
        getFrame: (i: number) => Promise<Uint8Array>;
      }
    ).getFrame(9);
    expect(new TextDecoder().decode(newFrame)).toBe("STREAM_GEN_1");
  });

  it("(b) does NOT reload or retire range readers on a fast in-place save", async () => {
    const path = "/data/big_inplace.pkg.slp";
    diskFiles.set(path, { size: RANGE_THRESHOLD + 500_000_000, tag: "GEN_ORIG" });
    const { labels, reader } = makeRangeBackedLabels(path, "GEN_ORIG");
    inPlaceResult = { ok: true };

    useAppStore.getState().setLabels(labels, "big_inplace.pkg.slp", path);
    useAppStore.getState().setVideo(labels.videos[0]);
    useAppStore.getState().setFrameIdx(5);

    await saveProjectAsSlp(labels, "big_inplace.pkg.slp");

    expect(saveLabelsInPlaceMock).toHaveBeenCalledTimes(1);
    expect(reloadCalls).toHaveLength(0);
    expect(reader.closed).toBe(false);
    expect(useAppStore.getState().labels).toBe(labels);
    expect(isRangeBackendsInvalidated(labels)).toBe(false);
    const frame = await reader.getDatasetValue("video0/video");
    expect(new TextDecoder().decode(frame.value)).toBe("GEN_ORIG");
  });

  it("(c) Save As to a DIFFERENT path reloads cleanly to bind the active project to the new file", async () => {
    const origPath = "/data/source.pkg.slp";
    const destPath = "/data/copy.pkg.slp";
    diskFiles.set(origPath, { size: RANGE_THRESHOLD + 100, tag: "GEN_ORIG" });
    saveDialogPath = destPath;
    const { labels: origLabels, reader: origReader } = makeRangeBackedLabels(origPath, "GEN_ORIG");

    useAppStore.getState().setLabels(origLabels, "source.pkg.slp", origPath);
    useAppStore.getState().setVideo(origLabels.videos[0]);
    useAppStore.getState().setFrameIdx(12);

    await saveProjectAsSlp(origLabels, "source.pkg.slp", /* forceDialog */ true);

    expect(reloadCalls).toEqual([{ path: destPath, frameIdx: 12, videoIdx: 0 }]);
    expect(origReader.closed).toBe(true);
    expect(useAppStore.getState().projectPath).toBe(destPath);
    expect(useAppStore.getState().filename).toBe("copy.pkg.slp");
    expect(useAppStore.getState().frameIdx).toBe(12);
    expect(toastSuccessMock).toHaveBeenCalledTimes(1);
  });

  it("(c2) Save As to a DIFFERENT path keeps original projectPath and live handles valid if reloading the copy fails", async () => {
    const origPath = "/data/source.pkg.slp";
    const destPath = "/data/unreadable_copy.pkg.slp";
    diskFiles.set(origPath, { size: RANGE_THRESHOLD + 100, tag: "GEN_ORIG" });
    saveDialogPath = destPath;
    reloadShouldFail = true;
    const { labels: origLabels, reader: origReader } = makeRangeBackedLabels(origPath, "GEN_ORIG");

    useAppStore.getState().setLabels(origLabels, "source.pkg.slp", origPath);
    useAppStore.getState().setVideo(origLabels.videos[0]);
    useAppStore.getState().setFrameIdx(4);

    await saveProjectAsSlp(origLabels, "source.pkg.slp", /* forceDialog */ true);

    // Original file wasn't overwritten: keep projectPath and keep original reader live!
    expect(useAppStore.getState().projectPath).toBe(origPath);
    expect(useAppStore.getState().labels).toBe(origLabels);
    expect(origReader.closed).toBe(false);
    expect(isRangeBackendsInvalidated(origLabels)).toBe(false);
    expect(toastWarningMock).toHaveBeenCalledTimes(1);
    expect(toastSuccessMock).not.toHaveBeenCalled();
    const frame = await origReader.getDatasetValue("video0/video");
    expect(new TextDecoder().decode(frame.value)).toBe("GEN_ORIG");
  });

  it("(c3) saveSlpCopy to a different path does NOT reload and leaves range handles intact; targeting the open file is refused", async () => {
    const origPath = "/data/source.pkg.slp";
    diskFiles.set(origPath, { size: RANGE_THRESHOLD + 100, tag: "GEN_ORIG" });
    const { labels, reader } = makeRangeBackedLabels(origPath, "GEN_ORIG");
    useAppStore.getState().setLabels(labels, "source.pkg.slp", origPath);

    // Different destination: succeeds cleanly without reloading or retiring handles.
    saveDialogPath = "/data/source.v2.slp";
    const exported = await saveSlpCopy(labels, "source.pkg.slp", { slpVersion: "v2" });
    expect(exported).toBe("/data/source.v2.slp");
    expect(reloadCalls).toHaveLength(0);
    expect(reader.closed).toBe(false);
    expect(useAppStore.getState().projectPath).toBe(origPath);

    // Same destination as open range-backed file: refused before writing.
    saveDialogPath = origPath;
    await expect(
      saveSlpCopy(labels, "source.pkg.slp", { slpVersion: "v2" }),
    ).rejects.toThrow(/Choose a different filename/);
    expect(reader.closed).toBe(false);
  });

  it("(d) reload failure after overwriting the open file retires stale handles and blocks all subsequent reads & saves", async () => {
    const path = "/data/corrupt_reload.pkg.slp";
    diskFiles.set(path, { size: RANGE_THRESHOLD + 200, tag: "GEN_OLD" });
    const { labels, reader } = makeRangeBackedLabels(path, "GEN_OLD");
    reloadShouldFail = true;
    reloadErrorMessage = "HDF5 superblock unreadable";

    useAppStore.getState().setLabels(labels, "corrupt_reload.pkg.slp", path);
    useAppStore.getState().setVideo(labels.videos[0]);
    const swapBefore = useAppStore.getState().backendSwapNonce;

    await saveProjectAsSlp(labels, "corrupt_reload.pkg.slp");

    // Old reader immediately closed + poisoned; Labels marked invalidated; error toast shown (no success).
    expect(reader.closed).toBe(true);
    expect(isRangeBackendsInvalidated(labels)).toBe(true);
    expect(useAppStore.getState().backendSwapNonce).toBeGreaterThan(swapBefore);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastSuccessMock).not.toHaveBeenCalled();

    // Direct reads on the stale reader fail loudly instead of returning old offsets.
    await expect(reader.getDatasetValue("video0/video")).rejects.toThrow(
      StaleRangeBackendError,
    );
    await expect(reader.getDatasetMeta("video0/video")).rejects.toThrow(
      StaleRangeBackendError,
    );
    expect(() => reader.keys()).toThrow(StaleRangeBackendError);

    // Subsequent Save is blocked BEFORE touching disk.
    saveSlpToBytesMock.mockClear();
    renameFileMock.mockClear();
    toastErrorMock.mockClear();
    await saveProjectAsSlp(labels, "corrupt_reload.pkg.slp");
    expect(saveSlpToBytesMock).not.toHaveBeenCalled();
    expect(renameFileMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledTimes(1);

    // Subsequent Save As, saveSlpCopy, saveLabelsInPlace, streaming save, and remote payload all refuse.
    await expect(
      saveSlpCopy(labels, "corrupt_reload.pkg.slp", { slpVersion: "v2" }),
    ).rejects.toThrow(StaleRangeBackendError);
    await expect(
      (saveLabelsInPlaceMock as unknown as (l: Labels) => Promise<unknown>)(labels),
    ).rejects.toThrow(StaleRangeBackendError);
    await expect(
      (
        saveEmbeddedPkgStreamingMock as unknown as (
          l: Labels,
          dest: string,
          src: string | null,
        ) => Promise<unknown>
      )(labels, "/data/out.pkg.slp", path),
    ).rejects.toThrow(StaleRangeBackendError);
    await expect(
      buildRemoteLabelsPayload(labels, [], { embedFramesToPredict: false }),
    ).rejects.toThrow(StaleRangeBackendError);
  });

  it("does NOT reload eager (non-range-backed) projects on full rewrite", async () => {
    const path = "/data/small_eager.pkg.slp";
    diskFiles.set(path, { size: 500_000, tag: "EAGER_0" });
    // Plain Labels NOT marked via markDiskRangeBackedLabels (eager in-memory load).
    const eagerLabels = {
      videos: [{ filename: path, hasEmbeddedImages: true, shape: [10, 32, 32, 1], backend: null }],
      skeletons: [],
      tracks: [],
      labeledFrames: [],
    } as unknown as Labels;

    useAppStore.getState().setLabels(eagerLabels, "small_eager.pkg.slp", path);
    await saveProjectAsSlp(eagerLabels, "small_eager.pkg.slp");

    expect(renameFileMock).toHaveBeenCalledTimes(1);
    expect(reloadCalls).toHaveLength(0);
    expect(useAppStore.getState().labels).toBe(eagerLabels);
    expect(toastSuccessMock).toHaveBeenCalledTimes(1);
  });
});
