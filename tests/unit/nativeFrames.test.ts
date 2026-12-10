/**
 * Native frames for the intensity window (`src/lib/nativeFrames.ts`): those of an
 * image sequence are kept up to a number of bytes, not decoded on every visit.
 */
import { describe, it, expect } from "../bun-test";
import { GrayscaleVideoBackend, ImageVideoBackend, TiffVideoBackend, Video } from "@talmolab/sleap-io.js";
import { NativeFrameReader } from "@/lib/nativeFrames";
import { tinyTiff } from "./helpers/tinyTiff";

const FRAME_BYTES = 8 * 6 * 2;
const tiff = (i: number) =>
  new File([tinyTiff({ width: 8, height: 6, data: new Uint16Array(48).fill(i * 100) })], `f_${i}.tif`);

/** A 4-frame sequence, with a count of the native frames it was asked for. */
async function sequence() {
  const backend = await ImageVideoBackend.create({ files: [0, 1, 2, 3].map(tiff) });
  const reads: number[] = [];
  const getRawFrame = backend.getRawFrame.bind(backend);
  backend.getRawFrame = (i, opts) => {
    reads.push(i);
    return getRawFrame(i, opts);
  };
  const video = new Video({ filename: backend.filename, openBackend: false });
  video.backend = backend;
  return { video, reads };
}

describe("NativeFrameReader", () => {
  it("decodes a sequence's frame once, and each frame its own", async () => {
    const { video, reads } = await sequence();
    const reader = new NativeFrameReader();
    for (const i of [0, 1, 0, 1, 3]) {
      const frame = (await reader.read(video, i))!;
      expect(frame.raw.data[0]).toBe(i * 100);
    }
    expect(reads).toEqual([0, 1, 3]);
    expect(await reader.read(video, 4)).toBeNull();
  });

  it("keeps the most recently shown frames that fit", async () => {
    const { video, reads } = await sequence();
    const reader = new NativeFrameReader(2 * FRAME_BYTES);
    for (const i of [0, 1, 0, 2]) await reader.read(video, i); // 1 goes
    reads.length = 0;
    for (const i of [0, 2, 1]) await reader.read(video, i);
    expect(reads).toEqual([1]);
  });

  it("keeps no frame that doesn't fit, and none aborted", async () => {
    const { video, reads } = await sequence();
    const small = new NativeFrameReader(FRAME_BYTES - 1);
    await small.read(video, 0);
    await small.read(video, 0);
    expect(reads).toEqual([0, 0]);
    const aborted = new AbortController();
    aborted.abort();
    const reader = new NativeFrameReader();
    expect(await reader.read(video, 0, { signal: aborted.signal })).toBeNull();
    expect(await reader.read(video, 0)).not.toBeNull();
  });

  it("reads again after a switch of video, reader or grayscale, and when cleared", async () => {
    const a = await sequence();
    const b = await sequence();
    const reader = new NativeFrameReader();
    await reader.read(a.video, 1);
    await reader.read(b.video, 1);
    await reader.read(a.video, 1);
    expect(a.reads).toEqual([1, 1]);
    a.video.backend = GrayscaleVideoBackend.wrap({ inner: a.video.backend!, grayscale: true });
    await reader.read(a.video, 1);
    await reader.read(a.video, 1);
    expect(a.reads).toEqual([1, 1, 1]);
    reader.clear();
    await reader.read(a.video, 1);
    expect(a.reads).toEqual([1, 1, 1, 1]);
  });

  it("leaves a TIFF stack, which keeps its own frames, to itself", async () => {
    const backend = await TiffVideoBackend.create(tiff(2));
    const video = new Video({ filename: "s.tif", openBackend: false });
    video.backend = backend;
    const reader = new NativeFrameReader();
    const first = (await reader.read(video, 0))!;
    first.raw.data.fill(0);
    expect((await reader.read(video, 0))!.raw.data[0]).toBe(200);
  });
});
