/**
 * TIFF stacks as a first-class media kind (`.tif`/`.tiff` → `TiffVideoBackend`):
 * extension routing, the browser File route, the desktop by-path route (a lazy
 * byte-range `RangeSource`, never a whole-file read), the unsupported-TIFF
 * toast, and reopening a saved `.slp` that references a stack.
 *
 * The pure-JS TIFF reader runs under bun, so these use the real small fixtures
 * in `tests/fixtures/tiff/` (copied from sleap-io.js's own test data).
 */

import { describe, it, expect, beforeEach, vi } from "../bun-test";
import path from "node:path";
import fs from "node:fs";
import {
  Labels,
  Skeleton,
  TiffVideoBackend,
  Video,
  loadSlp,
  saveSlpToBytes,
} from "@talmolab/sleap-io.js";

const TIFF_DIR = path.join(import.meta.dir, "..", "fixtures", "tiff");
const fixture = (name: string) => path.join(TIFF_DIR, name);
const fileOf = (name: string) => new File([fs.readFileSync(fixture(name))], name);

// The desktop byte-range reader (`read_range` / `file_size` over Tauri IPC),
// served from the real file system. Every read is recorded so a test can tell
// that a stack was read in ranges rather than whole.
const rangeReads: { path: string; offset: number; length: number }[] = [];
vi.mock("@/lib/nativeRange", () => ({
  fileSize: async (p: string) => fs.statSync(p).size,
  readRange: async (p: string, offset: number, length: number) => {
    rangeReads.push({ path: p, offset, length });
    const fd = fs.openSync(p, "r");
    try {
      const buf = Buffer.alloc(length);
      const n = fs.readSync(fd, buf, 0, length, offset);
      return new Uint8Array(buf.buffer, buf.byteOffset, n);
    } finally {
      fs.closeSync(fd);
    }
  },
}));

const toastFns = { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() };
const mockToast = Object.assign(vi.fn(), toastFns);
vi.mock("@/lib/notify", () => ({ toast: mockToast }));

// Imported after the mocks (bun's mock.module is not hoisted).
const rv = await import("@/lib/resolveVideos");
const { classifyOpenTarget } = await import("@/lib/openMedia");

beforeEach(() => {
  rangeReads.length = 0;
  mockToast.mockReset();
  for (const fn of Object.values(toastFns)) fn.mockReset();
});

describe("tiff kind routing", () => {
  it("routes .tif/.tiff to the tiff backend kind, case-insensitively", () => {
    expect(rv.backendKindForFilename("stack.tif")).toBe("tiff");
    expect(rv.backendKindForFilename("C:\\scope\\STACK.TIFF")).toBe("tiff");
    expect(rv.SUPPORTED_VIDEO_EXTS).toContain("tif");
    expect(rv.SUPPORTED_VIDEO_EXTS).toContain("tiff");
  });

  it("accepts TIFF everywhere media is accepted (pickers, drops, open routing)", () => {
    expect(rv.isImportableMediaName("/data/stack.tif")).toBe(true);
    expect(rv.pickedFromFiles([fileOf("multipage.tif")])).toHaveLength(1);
    expect(rv.pickedFromPaths(["C:\\d\\stack.tiff"])).toHaveLength(1);
    expect(classifyOpenTarget("C:\\d\\stack.tiff")).toBe("media");
  });

  it("treats a single .tif filename as a stack, never a 1-image sequence", () => {
    const stack = new Video({ filename: "/data/stack.tif", openBackend: false });
    expect(rv.isImageSequenceVideo(stack)).toBe(false);
    const png = new Video({ filename: "/data/frame.png", openBackend: false });
    expect(rv.isImageSequenceVideo(png)).toBe(true);
    const list = new Video({ filename: ["/d/a.tif", "/d/b.tif"], openBackend: false });
    expect(rv.isImageSequenceVideo(list)).toBe(true);
  });

  it("does not offer still images as streamable video URLs", () => {
    expect(rv.isSupportedVideoUrl("https://x.org/stack.tif")).toBe(true);
    expect(rv.isSupportedVideoUrl("https://x.org/frame.png")).toBe(false);
  });
});

describe("a frame that can't be read", () => {
  it("gives the TIFF reader's reason when the file is cut short", async () => {
    // Page 0 is whole, the last page's pixels are missing.
    const whole = fs.readFileSync(fixture("multipage.tif"));
    const backend = await rv.createBackendForFile(
      new File([whole.subarray(0, whole.length - 64)], "cut.tif")
    ).catch((err: unknown) => err as Error);
    // Whether opening or reading reports it, the user sees why.
    const err =
      backend instanceof Error
        ? backend
        : await backend.getFrame(7).then(() => null, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    const { title, detail } = rv.frameReadFailure(err);
    expect(title).toBe("This frame can't be read");
    expect(detail).toBe(err!.message);
  });

  it("still reads as a missing image for an image sequence", () => {
    expect(rv.frameReadFailure(new Error("ENOENT")).title).toBe("Frame image not found");
  });
});

describe("browser File route", () => {
  it("opens a multi-page TIFF File as an 8-frame TiffVideoBackend", async () => {
    const backend = await rv.createBackendForFile(fileOf("multipage.tif"));
    expect(backend).toBeInstanceOf(TiffVideoBackend);
    expect(backend.shape).toEqual([8, 128, 128, 1]);
  });

  it("buildStandaloneVideo probes a TIFF and keeps the bare name as filename", async () => {
    const video = await rv.buildStandaloneVideo(fileOf("multipage.tif"));
    expect(video).not.toBeNull();
    expect(video!.filename).toBe("multipage.tif");
    expect(video!.shape).toEqual([8, 128, 128, 1]);
    expect(video!.dtype).toBe("uint8");
  });

  it("keeps a 16-bit stack's native dtype", async () => {
    const video = await rv.buildStandaloneVideo(fileOf("codec_lzw_u16_pred2.tif"));
    expect(video!.dtype).toBe("uint16");
    const raw = await video!.getRawFrame(0);
    expect(raw!.dtype).toBe("uint16");
    expect(raw!.max).toBeGreaterThan(255);
  });

  it("opens a single-page TIFF as a 1-frame video", async () => {
    const video = await rv.buildStandaloneVideo(fileOf("single_page.tif"));
    expect(video!.shape![0]).toBe(1);
  });
});

describe("desktop by-path route (RangeSource)", () => {
  it("opens a TIFF path through byte-range reads with the path as filename", async () => {
    const p = fixture("multipage.tif");
    const video = new Video({ filename: p, openBackend: false });
    expect(await rv.assignVideoBackendFromPath(video, p)).toBe(true);
    expect(video.backend).toBeInstanceOf(TiffVideoBackend);
    expect((video.backend as TiffVideoBackend).filename).toBe(p);
    expect(video.shape).toEqual([8, 128, 128, 1]);
    // Ranges, not one whole-file read.
    expect(rangeReads.length).toBeGreaterThan(0);
    const size = fs.statSync(p).size;
    expect(rangeReads.every((r) => r.path === p && r.length < size)).toBe(true);
  });

  it("createPlainBackendForPath (frame checks) builds the same backend", async () => {
    const backend = await rv.createPlainBackendForPath(fixture("multipage.tif"));
    expect(backend).toBeInstanceOf(TiffVideoBackend);
  });

  it("buildStandaloneVideo with absPath records the absolute path", async () => {
    const p = fixture("multipage.tif");
    const video = await rv.buildStandaloneVideo(new File([], "multipage.tif"), p);
    expect(video!.filename).toBe(p);
  });
});

describe("unsupported TIFF", () => {
  it("toasts the library's message under an 'unsupported TIFF' title", async () => {
    const video = await rv.buildStandaloneVideo(fileOf("codec_jpeg_rgb.tif"));
    expect(video).toBeNull();
    expect(toastFns.error).toHaveBeenCalledTimes(1);
    const [title, opts] = toastFns.error.mock.calls[0] as unknown as [string, { description: string }];
    expect(title).toBe("Can't open codec_jpeg_rgb.tif: unsupported TIFF");
    expect(opts.description).toContain("JPEG");
    expect(opts.description).toContain("Re-save");
  });

  it("classifies UnsupportedTiffError as an unsupported format", () => {
    const err = Object.assign(new Error("Unsupported TIFF compression JPEG (7)"), {
      name: "UnsupportedTiffError",
    });
    expect(rv.classifyVideoError(err).kind).toBe("unsupported-format");
    expect(rv.probeFailureTitle(err, "a.tif")).toBe("Can't open a.tif: unsupported TIFF");
    expect(rv.probeFailureTitle(new Error("x"), "a.mp4")).toBe("Failed to load video: a.mp4");
  });
});

describe("reopening a .slp that references a TIFF stack", () => {
  function labelsWith(video: Video): Labels {
    const labels = new Labels({ skeletons: [new Skeleton({ nodes: ["a"], name: "s" })] });
    labels.addVideo(video);
    return labels;
  }

  it("saves a TiffVideo entry Python sleap-io reopens as a TiffVideo", async () => {
    const p = fixture("multipage.tif");
    const video = new Video({ filename: p, openBackend: false });
    await rv.assignVideoBackendFromPath(video, p);
    const bytes = await saveSlpToBytes(labelsWith(video));
    const reopened = await loadSlp(new Uint8Array(bytes as Uint8Array), { openVideos: false });
    const meta = reopened.videos[0]!.backendMetadata as Record<string, unknown>;
    expect(meta.type).toBe("TiffVideo");
    expect(meta.format).toBe("multi_page");
    expect(reopened.videos[0]!.filename).toBe(p);
  });

  it("desktop: auto-resolution reopens the stack by path through the RangeSource route", async () => {
    const p = fixture("multipage.tif");
    // As the WebView loader leaves it: no backend (no path byte source there).
    const video = new Video({ filename: p, openBackend: false });
    video.backendError = {
      kind: "decode",
      message: `Reading "${p}" from a path requires the Node entry point.`,
    };
    const labels = labelsWith(video);
    await rv.resolveExternalVideos(labels, {
      projectPath: path.join(TIFF_DIR, "project.slp"),
      exists: async (q) => fs.existsSync(q),
      readFile: async () => {
        throw new Error("whole-file reads are not used for TIFF");
      },
    });
    expect(video.backend).toBeInstanceOf(TiffVideoBackend);
    expect(video.shape).toEqual([8, 128, 128, 1]);
    expect(rangeReads.some((r) => r.path === p)).toBe(true);
  });

  it("browser: an unopened stack reads as missing (locate it), not as an unsupported codec", async () => {
    const video = new Video({ filename: "C:\\elsewhere\\stack.tif", openBackend: false });
    video.backendError = {
      kind: "decode",
      message:
        'Reading "C:\\elsewhere\\stack.tif" from a path requires the Node entry point ' +
        "(`@talmolab/sleap-io.js`) or a registered byte source.",
    };
    expect(rv.videoIssue(video)).toBe("unsupported-codec");
    expect(rv.markUnopenedTiffAsMissing(video)).toBe(true);
    expect(rv.videoIssue(video)).toBe("missing");
    // The locate dialog offers .tif first.
    expect(rv.locateVideoFilters(video.filename)[0]!.extensions).toEqual(["tif"]);
    // Relinking it to the picked File opens the stack.
    expect(await rv.assignVideoBackend(video, fileOf("multipage.tif"))).toBe(true);
    expect(video.backend).toBeInstanceOf(TiffVideoBackend);
  });

  it("keeps a real decode failure of a found TIFF", () => {
    const video = new Video({ filename: "/d/stack.tif", openBackend: false });
    video.backendError = { kind: "unsupported-format", message: "Unsupported TIFF compression" };
    expect(rv.markUnopenedTiffAsMissing(video)).toBe(false);
    expect(rv.videoIssue(video)).toBe("unsupported-codec");
  });
});
