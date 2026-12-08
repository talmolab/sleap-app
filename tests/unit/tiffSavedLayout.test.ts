/**
 * A TIFF stack reopened from a `.slp` (desktop path) or relinked to a picked
 * File uses the frame layout the file saved (Python `TiffVideo.format`)
 * instead of re-detecting it. Before, a Python-written entry could reopen with
 * a different frame count than its labels were made on.
 *
 * `codec_lzw_u16_pred2.tif` holds a [5, 32, 48] array. Detection reads it as
 * `THW` (5 frames of 32x48). Python sleap-io used to read it as `HWT`, so a
 * project it saved was labeled on 48 frames of 5x32. The tests save `HWT`: with
 * the detected layout they would pass even if the saved one were ignored.
 */
import { describe, it, expect, vi } from "../bun-test";
import path from "node:path";
import fs from "node:fs";
import {
  GrayscaleVideoBackend,
  Labels,
  Skeleton,
  TiffVideoBackend,
  Video,
  loadSlp,
  saveSlpStructureToBytes,
  saveSlpToBytes,
} from "@talmolab/sleap-io.js";

const TIFF_DIR = path.join(import.meta.dir, "..", "fixtures", "tiff");
const fixture = (name: string) => path.join(TIFF_DIR, name);
const fileOf = (name: string) => new File([fs.readFileSync(fixture(name))], name);

// The desktop byte-range reader, served from the real file system.
vi.mock("@/lib/nativeRange", () => ({
  fileSize: async (p: string) => fs.statSync(p).size,
  readRange: async (p: string, offset: number, length: number) => {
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
vi.mock("@/lib/notify", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));

const rv = await import("@/lib/resolveVideos");
const { tiffBackendOf } = await import("@/lib/videoPixelInfo");

/** A TIFF stack entry as a loaded `.slp` leaves it (backend not open yet). */
function savedVideo(filename: string, backend: Record<string, unknown>): Video {
  return new Video({ filename, openBackend: false, backendMetadata: { type: "TiffVideo", ...backend } });
}

describe("saved TIFF layout", () => {
  const STACK = "codec_lzw_u16_pred2.tif";

  it("desktop reopen by path uses the saved layout, not the detected one", async () => {
    const p = fixture(STACK);
    const video = savedVideo(p, { format: "HWT", shape: [48, 5, 32, 1] });
    expect(await rv.assignVideoBackendFromPath(video, p)).toBe(true);
    expect((video.backend as TiffVideoBackend).format).toBe("HWT");
    expect(video.shape).toEqual([48, 5, 32, 1]);
  });

  it("a stack opened from a URL uses the saved layout too", async () => {
    const bytes = fs.readFileSync(fixture(STACK));
    const realFetch = globalThis.fetch;
    // A server without range support: the whole file, once.
    globalThis.fetch = (async () => new Response(bytes)) as unknown as typeof fetch;
    try {
      const url = `https://example.org/${STACK}?sig=1`;
      const video = savedVideo(url, { format: "HWT", shape: [48, 5, 32, 1] });
      expect(await rv.assignVideoBackendFromUrl(video, url)).toBe(true);
      expect((video.backend as TiffVideoBackend).format).toBe("HWT");
      expect(video.shape).toEqual([48, 5, 32, 1]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("in a folder with # in its name too", () => {
    expect(rv.isTiffStackFilename("/data/run #2/stack.tif")).toBe(true);
    expect(rv.isTiffStackFilename("https://example.org/stack.tif?sig=1#x")).toBe(true);
  });

  it("with a saved multi_page layout and shape too", async () => {
    const p = fixture(STACK);
    const video = savedVideo(p, { format: "multi_page", shape: [5, 32, 48, 1] });
    expect(await rv.assignVideoBackendFromPath(video, p)).toBe(true);
    expect((video.backend as TiffVideoBackend).format).toBe("multi_page");
    expect(video.shape).toEqual([5, 32, 48, 1]);
  });

  it("relinking to a picked File uses it too", async () => {
    const video = savedVideo(`C:\\elsewhere\\${STACK}`, { format: "HWT" });
    expect(await rv.assignVideoBackend(video, fileOf(STACK))).toBe(true);
    expect((video.backend as TiffVideoBackend).format).toBe("HWT");
    expect(video.shape![0]).toBe(48);
  });

  it("ignores a value that isn't a TIFF layout (e.g. an embedded image format)", async () => {
    const p = fixture(STACK);
    const video = savedVideo(p, { format: "png", shape: [5, 32, 48, 1] });
    expect(await rv.assignVideoBackendFromPath(video, p)).toBe(true);
    // Detected, as with no saved entry.
    expect((video.backend as TiffVideoBackend).format).toBe("THW");
    expect(video.shape![0]).toBe(5);
  });

  describe("through saving and reopening a .slp", () => {
    const LAYOUTS = [
      { format: "HWT", shape: [48, 5, 32, 1] },
      { format: "THW", shape: [5, 32, 48, 1] },
    ];
    const savers = { project: saveSlpToBytes, draft: saveSlpStructureToBytes };

    /** Save `video`, load the file as the app does, and open the stack again. */
    async function reopen(video: Video, save: (labels: Labels) => unknown): Promise<Video> {
      const labels = new Labels({ skeletons: [new Skeleton({ nodes: ["a"], name: "s" })] });
      labels.addVideo(video);
      const bytes = (await save(labels)) as Uint8Array;
      const loaded = (await loadSlp(new Uint8Array(bytes), { openVideos: false })).videos[0]!;
      expect(await rv.assignVideoBackendFromPath(loaded, fixture(STACK))).toBe(true);
      return loaded;
    }

    for (const [kind, saver] of Object.entries(savers)) {
      const save = (labels: Labels) => saver(labels as never);
      for (const { format, shape } of LAYOUTS) {
        it(`keeps ${format} in a ${kind}, with the stack open`, async () => {
          const video = savedVideo(fixture(STACK), { format, shape });
          await rv.assignVideoBackendFromPath(video, fixture(STACK));
          const again = await reopen(video, save);
          expect(tiffBackendOf(again.backend)!.format).toBe(format as never);
          expect(again.shape).toEqual(shape as never);
        });

        it(`keeps ${format} in a ${kind}, with a grayscale setting`, async () => {
          const video = savedVideo(fixture(STACK), { format, shape, grayscale: true });
          await rv.assignVideoBackendFromPath(video, fixture(STACK));
          expect(video.backend).toBeInstanceOf(GrayscaleVideoBackend);
          const again = await reopen(video, save);
          expect(tiffBackendOf(again.backend)!.format).toBe(format as never);
          expect(again.shape).toEqual(shape as never);
        });

        it(`keeps ${format} in a ${kind}, with the stack never opened`, async () => {
          // As the streaming reader leaves it: the layout, but no backend type.
          const video = new Video({
            filename: fixture(STACK),
            openBackend: false,
            backendMetadata: { format, shape },
          });
          const again = await reopen(video, save);
          expect(tiffBackendOf(again.backend)!.format).toBe(format as never);
          expect(again.shape).toEqual(shape as never);
        });
      }
    }

    it("saves the detected layout of a stack opened on its own", async () => {
      const video = new Video({ filename: fixture(STACK), openBackend: false });
      await rv.assignVideoBackendFromPath(video, fixture(STACK));
      const again = await reopen(video, (labels) => saveSlpToBytes(labels as never));
      expect((again.backendMetadata as Record<string, unknown>).format).toBe("THW");
      expect(again.shape).toEqual([5, 32, 48, 1]);
    });
  });

  it("passes the saved shape along with the layout, only when it is valid", () => {
    const v = (backend: Record<string, unknown>) => rv.tiffHintsForVideo(savedVideo("/a.tif", backend));
    expect(v({ format: "multi_page", shape: [8, 128, 128, 1] })).toEqual({
      format: "multi_page",
      shape: [8, 128, 128, 1],
    });
    expect(v({ format: "multi_page", shape: [8, 128, 128] })).toEqual({ format: "multi_page" });
    expect(v({ format: "multi_page", shape: [0, 128, 128, 1] })).toEqual({ format: "multi_page" });
    expect(v({ format: "HWT", shape: [48, 5, 32, 1] })).toEqual({ format: "HWT", shape: [48, 5, 32, 1] });
    expect(v({ format: "jpg" })).toEqual({});
    expect(v({})).toEqual({});
  });
});
