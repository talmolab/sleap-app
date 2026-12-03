/**
 * Unit tests for `reloadProjectFromPath` in `src/lib/loadProject.ts`, verifying
 * the actual reload implementation used after full rewrites of `>1 GB`
 * disk-range-backed `.pkg.slp` files:
 *  - Uses `readSlpStreaming` with `format3: "keep"` for `>1 GB` files and marks
 *    the reloaded `Labels` via `markDiskRangeBackedLabels`.
 *  - Preserves video index, frame index (after `ensureLoaded`), and skeleton
 *    index without emitting a duplicate "Loaded" toast.
 *  - Falls back cleanly to eager `loadSlp` if the rewritten file is `<= 1 GB`.
 *  - Propagates errors loudly so `saveProjectAsSlp` can retire & invalidate
 *    stale range handles.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import { Labels, Skeleton, Video, type VideoBackend } from "@talmolab/sleap-io.js";
import * as realResolveVideos from "@/lib/resolveVideos";
import { hasDiskRangeBackedVideos } from "@/lib/rangeReadGuard";
import { inPlaceSaveBlocker } from "@/lib/inPlaceSaveGuard";

let mockFileSize = 1_500_000_000;
let streamingError: Error | null = null;
let lastStreamingOpts: Record<string, unknown> | null = null;
let lastEagerOpts: Record<string, unknown> | null = null;
let loadedEnsureCount = 0;

class FakeReader {
  async close() {}
}

function makeFakeLabels(path: string, numVideos = 2): Labels {
  const reader = new FakeReader();
  const videos = Array.from({ length: numVideos }, (_, i) => {
    const backend = {
      h5file: reader,
      datasetPath: `video${i}/video`,
      ensureLoaded: async () => {
        loadedEnsureCount += 1;
      },
    };
    const v = new Video({
      filename: path,
      backend: backend as unknown as VideoBackend,
      backendMetadata: { shape: [100, 64, 64, 1], hasEmbeddedImages: true },
      openBackend: false,
    });
    Object.defineProperty(v, "hasEmbeddedImages", { value: true, configurable: true });
    return v;
  });
  const skeletons = [
    new Skeleton({ name: "skelA", nodes: ["a"] }),
    new Skeleton({ name: "skelB", nodes: ["b"] }),
  ];
  return new Labels({ videos, skeletons, labeledFrames: [] });
}

const toastSuccessMock = vi.fn();
const readSlpStreamingMock = vi.fn(
  async (_source: unknown, opts?: Record<string, unknown>) => {
    lastStreamingOpts = opts ?? null;
    if (streamingError) throw streamingError;
    return makeFakeLabels(String(opts?.fileName ?? "/data/reloaded.pkg.slp"));
  },
);
const loadSlpMock = vi.fn(
  async (_bytes: unknown, opts?: Record<string, unknown>) => {
    lastEagerOpts = opts ?? null;
    return makeFakeLabels(String(opts?.fileName ?? "/data/reloaded.pkg.slp"), 1);
  },
);

vi.mock("@/lib/slpRead", () => ({
  readSlpStreaming: readSlpStreamingMock,
  loadSlp: loadSlpMock,
}));
vi.mock("@/lib/nativeRange", () => ({
  fileSize: vi.fn(async () => mockFileSize),
  readRange: vi.fn(async () => new Uint8Array([1, 2, 3])),
}));
vi.mock("@/lib/resolveVideos", () => ({
  ...realResolveVideos,
  resolveExternalVideos: vi.fn(async () => {}),
}));
vi.mock("@/lib/notify", () => ({
  toast: {
    success: toastSuccessMock,
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

const { useAppStore } = await import("@/stores/appStore");
const { reloadProjectFromPath } = await import("@/lib/loadProject");

describe("reloadProjectFromPath", () => {
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    mockFileSize = 1_500_000_000;
    streamingError = null;
    lastStreamingOpts = null;
    lastEagerOpts = null;
    loadedEnsureCount = 0;
    toastSuccessMock.mockClear();
    readSlpStreamingMock.mockClear();
    loadSlpMock.mockClear();
  });

  it("reloads >1 GB file via readSlpStreaming(format3: keep), marks disk range backed, and preserves video/frame/skeleton", async () => {
    const path = "/data/large.pkg.slp";
    const swapBefore = useAppStore.getState().backendSwapNonce;

    const reloaded = await reloadProjectFromPath(path, {
      preserveView: { videoIdx: 1, frameIdx: 42, skeletonIdx: 1 },
    });

    expect(readSlpStreamingMock).toHaveBeenCalledTimes(1);
    expect(loadSlpMock).not.toHaveBeenCalled();
    expect(lastStreamingOpts?.format3).toBe("keep");
    expect(lastStreamingOpts?.refusal).toBe("throw");
    expect(hasDiskRangeBackedVideos(reloaded, path)).toBe(true);
    expect(inPlaceSaveBlocker(reloaded, path)).toBeNull();
    expect(loadedEnsureCount).toBe(1);

    const state = useAppStore.getState();
    expect(state.labels).toBe(reloaded);
    expect(state.projectPath).toBe(path);
    expect(state.filename).toBe("large.pkg.slp");
    expect(state.video).toBe(reloaded.videos[1]);
    expect(state.frameIdx).toBe(42);
    expect(state.skeleton).toBe(reloaded.skeletons[1]);
    expect(state.backendSwapNonce).toBeGreaterThan(swapBefore);
    // Quiet internal reload: no duplicate "Loaded ..." toast.
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  it("loads eagerly when a rewritten file shrinks <= 1 GB", async () => {
    mockFileSize = 500_000;
    let readFileCalls = 0;
    const readFile = async (_path: string) => {
      readFileCalls += 1;
      return new Uint8Array([9, 8, 7]);
    };
    const reloaded = await reloadProjectFromPath("/data/smaller.pkg.slp", {
      preserveView: { videoIdx: 5, frameIdx: 10, skeletonIdx: 0 },
      readFile,
    });

    expect(readSlpStreamingMock).not.toHaveBeenCalled();
    expect(loadSlpMock).toHaveBeenCalledTimes(1);
    expect(readFileCalls).toBe(1);
    expect(lastEagerOpts?.format3).toBe("keep");
    expect(hasDiskRangeBackedVideos(reloaded)).toBe(false);
    expect(inPlaceSaveBlocker(reloaded, "/data/smaller.pkg.slp")).toBeNull();
    // Out-of-range videoIdx falls back safely to video 0.
    expect(useAppStore.getState().video).toBe(reloaded.videos[0]);
    expect(useAppStore.getState().frameIdx).toBe(10);
  });

  it("propagates read errors loudly instead of swallowing them", async () => {
    streamingError = new Error("truncated HDF5");
    await expect(reloadProjectFromPath("/data/broken.pkg.slp")).rejects.toThrow(
      "truncated HDF5",
    );
  });
});
