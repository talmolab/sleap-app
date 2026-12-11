/**
 * Batch frame reads (clip export, Extract Clip and Labels, image-feature
 * suggestions) must survive the viewer reading other frames at the same time.
 *
 * The mp4/AVI backends keep only the newest unpinned read: a new unpinned read
 * drops the queued ones, which resolve null. Playback keeps the viewer reading
 * behind the export dialog and beside the Suggestions panel, so an unpinned
 * batch read turned into a black export frame or a frame missing from the
 * clustering sample. Batch reads are pinned; the interactive clip preview is not.
 */

import { describe, it, expect, beforeEach, afterEach } from "../bun-test";
import { Video, type VideoBackend } from "@talmolab/sleap-io.js";
import { decodeExportFrame } from "@/lib/videoExportPipeline";
import { decodeFrameToBuffer } from "@/lib/imageFeatures";

/**
 * A backend with the mp4 decoder's latest-wins rule: reads queue until
 * `flush()`, and an unpinned read drops every still-queued unpinned read
 * (resolving it null). A pinned read neither drops nor is dropped.
 */
function latestWinsBackend() {
  const queue: { idx: number; pinned: boolean; resolve: (f: unknown) => void }[] = [];
  const backend = {
    filename: "clip.mp4",
    shape: [10, 4, 4, 3] as [number, number, number, number],
    fps: 30,
    dataset: null,
    getFrame(idx: number, opts?: { pinned?: boolean }) {
      const pinned = opts?.pinned === true;
      if (!pinned) {
        for (let i = queue.length - 1; i >= 0; i--) {
          if (!queue[i].pinned) queue.splice(i, 1)[0].resolve(null);
        }
      }
      return new Promise((resolve) => queue.push({ idx, pinned, resolve }));
    },
    close() {},
  };
  return {
    backend: backend as unknown as VideoBackend,
    queued: () => queue.length,
    flush: () => {
      for (const r of queue.splice(0)) r.resolve(new FakeBitmap(r.idx));
    },
  };
}

// The test DOM has no ImageBitmap/OffscreenCanvas; stand in just enough of
// them for the frame → canvas conversion both decode paths do.
class FakeBitmap {
  width = 4;
  height = 4;
  constructor(public idx: number) {}
}
class FakeOffscreenCanvas {
  constructor(
    public width: number,
    public height: number
  ) {}
  getContext() {
    return {
      drawImage() {},
      putImageData() {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      }),
    };
  }
}

const g = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
beforeEach(() => {
  for (const k of ["ImageBitmap", "OffscreenCanvas"]) saved[k] = g[k];
  g.ImageBitmap = FakeBitmap;
  g.OffscreenCanvas = FakeOffscreenCanvas;
});
afterEach(() => {
  for (const k of Object.keys(saved)) g[k] = saved[k];
});

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await Promise.resolve();
  expect(cond()).toBe(true);
}

function videoOn(backend: VideoBackend): Video {
  return new Video({ filename: "clip.mp4", backend, openBackend: false });
}

describe("batch frame reads vs a concurrent viewer read", () => {
  it("an export frame read survives a viewer read during playback", async () => {
    const fake = latestWinsBackend();
    const video = videoOn(fake.backend);
    const exportRead = decodeExportFrame(video, 5);
    await until(() => fake.queued() === 1);
    // Playback: the viewer reads the next frame, unpinned.
    const viewerRead = video.getFrame(7);
    fake.flush();

    const canvas = await exportRead;
    expect(canvas).not.toBeNull();
    expect((await viewerRead) as unknown).toEqual(new FakeBitmap(7));
  });

  it("an Extract Clip frame read survives a viewer read", async () => {
    const fake = latestWinsBackend();
    const video = videoOn(fake.backend);
    const exportRead = decodeExportFrame(video, 5, { required: true });
    await until(() => fake.queued() === 1);
    void video.getFrame(7);
    fake.flush();
    expect(await exportRead).not.toBeNull();
  });

  it("an Extract Clip frame that won't decode fails instead of going black", async () => {
    const video = videoOn({
      ...latestWinsBackend().backend,
      getFrame: async () => null,
    } as unknown as VideoBackend);
    await expect(decodeExportFrame(video, 5, { required: true })).rejects.toThrow(
      "Couldn't decode frame 5"
    );
    // Export Clips keeps drawing the background for an undecodable frame.
    expect(await decodeExportFrame(video, 5)).toBeNull();
  });

  it("a suggestion frame read survives a viewer read", async () => {
    const fake = latestWinsBackend();
    const video = videoOn(fake.backend);
    const read = decodeFrameToBuffer(video, 5, null, 64);
    await until(() => fake.queued() === 1);
    void video.getFrame(7);
    fake.flush();

    const buf = await read;
    expect(buf).not.toBeNull();
    expect(buf!.frameIdx).toBe(5);
  });

  it("the clip preview's unpinned read is still dropped (control)", async () => {
    const fake = latestWinsBackend();
    const video = videoOn(fake.backend);
    const previewRead = decodeExportFrame(video, 5, { pinned: false });
    await until(() => fake.queued() === 1);
    void video.getFrame(7);
    fake.flush();
    expect(await previewRead).toBeNull();
  });
});
