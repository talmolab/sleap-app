/**
 * A TIFF stack that turns out shorter than its metadata says
 * (`src/lib/tiffFrameCount.ts`).
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import { GrayscaleVideoBackend, TiffVideoBackend, Video } from "@talmolab/sleap-io.js";
import { tinyTiff } from "./helpers/tinyTiff";

const warning = vi.fn((_title: string, _opts: { description: string }) => {});
vi.mock("@/lib/notify", () => ({ toast: { warning } }));

const { useAppStore } = await import("@/stores/appStore");
const { followTiffFrameCount } = await import("@/lib/tiffFrameCount");

/** A stack of 3 frames, wrapped as a grayscale video or not. */
async function stack(wrapped: boolean) {
  const data = new Uint16Array(8 * 6 * 3);
  const description = "ImageJ=1.53t\nimages=3\n";
  const tiff = await TiffVideoBackend.create(
    new File([tinyTiff({ width: 8, height: 6, data, description })], "stack.tif")
  );
  const video = new Video({ filename: "C:\\data\\stack.tif", openBackend: false });
  video.backend = wrapped ? GrayscaleVideoBackend.wrap({ inner: tiff, grayscale: true }) : tiff;
  video.shape = video.backend.shape!;
  useAppStore.setState({ video, frameIdx: 0, isPlaying: false });
  return { video, tiff };
}

const frameIdx = () => useAppStore.getState().frameIdx;

beforeEach(() => warning.mockClear());

describe("followTiffFrameCount", () => {
  for (const wrapped of [false, true]) {
    it(`moves to the last frame and says so once (${wrapped ? "grayscale" : "plain"})`, async () => {
      const { video, tiff } = await stack(wrapped);
      followTiffFrameCount(video, 3);
      useAppStore.getState().setFrameIdx(2);
      const revision = useAppStore.getState().videoRevision;
      expect(warning).not.toHaveBeenCalled();

      tiff.shape[0] = 2; // what the reader does when page 2 isn't there
      followTiffFrameCount(video, video.shape![0]);
      expect(video.shape![0]).toBe(2);
      expect(frameIdx()).toBe(1);
      expect(useAppStore.getState().videoRevision).toBeGreaterThan(revision);
      expect(warning).toHaveBeenCalledTimes(1);
      expect((warning.mock.calls as unknown[][])[0]).toEqual([
        "stack.tif is shorter than expected",
        { description: "It has 2 frames, not 3." },
      ]);

      followTiffFrameCount(video, 2);
      expect(warning).toHaveBeenCalledTimes(1);
    });
  }

  it("counts from the project when the file opens shorter", async () => {
    const { video } = await stack(true);
    followTiffFrameCount(video, 9);
    expect((warning.mock.calls as unknown[][])[0]![1]).toEqual({ description: "It has 3 frames, not 9." });
  });

  it("keeps a frame that is still there, and one of another video", async () => {
    const { video, tiff } = await stack(true);
    followTiffFrameCount(video, 3);
    useAppStore.setState({ frameIdx: 1 });
    tiff.shape[0] = 2;
    followTiffFrameCount(video, 3);
    expect(frameIdx()).toBe(1);

    const other = new Video({ filename: "other.mp4", openBackend: false });
    useAppStore.setState({ video: other, frameIdx: 40 });
    tiff.shape[0] = 1;
    followTiffFrameCount(video, 2);
    expect(frameIdx()).toBe(40);
  });

  it("leaves other videos, longer stacks and unknown counts alone", async () => {
    const other = { backend: { shape: [2, 6, 8, 1] }, shape: [2, 6, 8, 1] };
    useAppStore.setState({ video: other as never, frameIdx: 5 });
    followTiffFrameCount(other as never, 9);
    expect(frameIdx()).toBe(5);
    followTiffFrameCount((await stack(false)).video, 1);
    followTiffFrameCount((await stack(false)).video, null);
    expect(warning).not.toHaveBeenCalled();
  });
});
