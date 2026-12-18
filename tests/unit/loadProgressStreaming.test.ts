/**
 * Streaming-path counterpart to loadProgress.test.ts.
 *
 * The range-reader route (`readSlpStreaming`, for files over 64 MB) must
 * forward `onProgress` into the loading overlay just like the eager path. The
 * real streaming reader spawns a Worker + h5wasm (can't run under the bun test
 * runner), so it's stubbed here to emit staged progress and return a minimal
 * Labels; `fileSize` is forced above the threshold to select the streaming
 * branch.
 *
 * loadProject's ONLY runtime deps on sleap-io.js are the three mocked below
 * (loadSlp / readSlpStreaming / setImageBytesReader) — everything else it (and
 * appStore) import from the library is type-only and erased — so a minimal
 * mock is safe and needs no real-module passthrough.
 */

import { describe, it, expect, beforeEach, vi } from "../bun-test";

// Quiet toasts (precedent: loadProgress.test.tsx).
vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

// resolveExternalVideos awaits a real video backend that never settles under
// bun; stub it — this file covers parse-progress wiring, not video resolution.
vi.mock("@/lib/resolveVideos", () => ({
  resolveExternalVideos: vi.fn(async () => {}),
}));

// Force selection of the streaming branch regardless of real file size.
let fakeFileSize = 2_000_000_000;
vi.mock("@/lib/nativeRange", () => ({
  fileSize: vi.fn(async () => fakeFileSize),
  readRange: vi.fn(async () => new Uint8Array()),
}));

// Stub the streaming reader: capture the options it receives, emit staged
// progress through the onProgress we pass it, and return a minimal Labels the
// store can accept (setLabels only reads videos/skeletons/labeledFrames).
let streamingOptions: {
  onProgress?: (current: number, total: number, message?: string) => void;
  deferPoints?: unknown;
} | null = null;
let streamingSource: { size?: number; readRange?: unknown } | null = null;

const readSlpStreamingMock = vi.fn(async (source: unknown, options: any) => {
  streamingSource = source as { size?: number; readRange?: unknown };
  streamingOptions = options;
  options.onProgress?.(0, 4, "Reading metadata");
  options.onProgress?.(2, 4, "Reading frames");
  options.onProgress?.(4, 4, "Finalizing");
  return { videos: [], skeletons: [], labeledFrames: [] };
});

vi.mock("@talmolab/sleap-io.js", () => ({
  loadSlp: vi.fn(), // never reached on the streaming branch
  readSlpStreaming: readSlpStreamingMock,
  setImageBytesReader: vi.fn(),
}));

import { loadProjectFromPath } from "@/lib/loadProject";
import { useAppStore } from "@/stores/appStore";

function resetStore() {
  useAppStore.setState(useAppStore.getInitialState());
}

describe("loadProjectFromPath streaming (range-reader) progress", () => {
  beforeEach(() => {
    resetStore();
    streamingOptions = null;
    streamingSource = null;
    fakeFileSize = 2_000_000_000;
    readSlpStreamingMock.mockClear();
  });

  it("opens a file just over 64 MB through the range reader, poses deferred", async () => {
    // The whole file used to be read first below 1 GB: over a network drive
    // that was most of the time a mid-size predictions file took to open.
    fakeFileSize = 65_000_000;
    const ok = await loadProjectFromPath("/nas/preds.slp", async () => {
      throw new Error("the whole file must not be read");
    });
    expect(ok).toBe(true);
    expect(readSlpStreamingMock).toHaveBeenCalledTimes(1);
    // A range source over the file, not its bytes.
    expect(streamingSource?.size).toBe(65_000_000);
    expect(typeof streamingSource?.readRange).toBe("function");
    // Opened from the small tables; the poses are read in the background.
    expect(streamingOptions?.deferPoints).toBe(true);
  });

  it("keeps a package under 1 GB on the whole-file read it has always had", async () => {
    // Opening a package by range changes how it is saved afterwards; only
    // large ones have taken that path.
    const { rangeReaderThreshold } = await import("@/lib/loadProject");
    expect(rangeReaderThreshold("/nas/labels.v001.pkg.slp")).toBe(1_000_000_000);
    expect(rangeReaderThreshold("C:\\data\\Labels.PKG.SLP")).toBe(1_000_000_000);
    expect(rangeReaderThreshold("/nas/preds.slp")).toBe(64_000_000);
    expect(rangeReaderThreshold("/nas/pkg.slp.predictions.slp")).toBe(64_000_000);
  });

  it("routes large files to readSlpStreaming and forwards onProgress to the overlay", async () => {
    const messages: string[] = [];
    const unsubscribe = useAppStore.subscribe((state, prev) => {
      if (
        state.loadingMessage &&
        state.loadingMessage !== prev.loadingMessage
      ) {
        messages.push(state.loadingMessage);
      }
    });

    try {
      const ok = await loadProjectFromPath(
        "/huge/project.slp",
        async () => new Uint8Array()
      );
      expect(ok).toBe(true);
    } finally {
      unsubscribe();
    }

    // The large-file branch went through the streaming reader, not eager parse.
    expect(readSlpStreamingMock).toHaveBeenCalledTimes(1);
    expect(messages.some((m) => m.startsWith("Opening project.slp"))).toBe(
      true
    );

    // The streaming reader was actually handed an onProgress callback — the wire.
    expect(typeof streamingOptions?.onProgress).toBe("function");

    // Its staged emissions reached the overlay as "<stage>... (NN%)", ending 100%.
    const staged = messages.filter((m) => /\.\.\. \(\d+%\)$/.test(m));
    expect(staged).toContain("Reading frames... (50%)");
    expect(staged[staged.length - 1]).toMatch(/\(100%\)$/);

    // Overlay dismissed once the load settles.
    expect(useAppStore.getState().isLoading).toBe(false);
  });
});
