/**
 * Only real container videos (MP4, MOV, AVI, ...) are handed to the ffmpeg /
 * ffprobe sidecars. ffmpeg decodes only the FIRST page of a multi-page TIFF, so
 * a TIFF stack sent to the package export's frame extractor came back missing
 * every labeled frame after 0 ("Couldn't read frame N ... The package was not
 * written."), and the Video Check dialog offered to re-encode a TIFF stack or a
 * raw HDF5 movie with ffmpeg on the desktop.
 */
import { describe, it, expect, vi } from "../bun-test";
import { Video } from "@talmolab/sleap-io.js";

// Desktop: the re-encode check differs there (ffmpeg reads codecs the app can't).
vi.mock("@/platform/index", () => ({
  isTauri: true,
  getPlatform: async () => ({ isTauri: true }),
}));

const { CONTAINER_VIDEO_EXTS, isContainerVideoName } = await import("@/lib/mediaNames");
const { backendKindForFilename, SUPPORTED_VIDEO_EXTS } = await import("@/lib/resolveVideos");
const { extractableVideoPath } = await import("@/lib/transcode/extractFrames");
const { reencodeUnavailable, frameCheckUnavailable } = await import("@/lib/videoCheckRuntime");

/** An open video (a backend is set, so it isn't "missing"). */
function openVideo(filename: string): Video {
  const video = new Video({ filename, openBackend: false });
  video.backend = { shape: [8, 32, 48, 1], getFrame: async () => null, close() {} } as never;
  return video;
}

describe("isContainerVideoName", () => {
  it("is exactly the mp4box / mediabunny / avi kinds of the import table", () => {
    const containers = SUPPORTED_VIDEO_EXTS.filter((ext) => {
      const kind = backendKindForFilename(`x.${ext}`);
      return kind === "mp4box" || kind === "mediabunny" || kind === "avi";
    });
    expect([...CONTAINER_VIDEO_EXTS].sort()).toEqual([...containers].sort());
  });

  it("is false for TIFF stacks, images, .seq, HDF5 and extension-less names", () => {
    for (const name of ["C:\\scope\\Stack.TIFF", "/a/b.tif", "f.png", "f.JPG", "rig.seq", "movie.h5", "noext"]) {
      expect(isContainerVideoName(name)).toBe(false);
    }
    for (const name of ["C:\\v\\clip.MP4", "/v/clip.mov", "clip.avi", "clip.mkv", "https://x.org/v.webm?sig=1"]) {
      expect(isContainerVideoName(name)).toBe(true);
    }
  });
});

describe("extractableVideoPath (package export / upload frame extraction)", () => {
  it("never hands a TIFF stack, an image, a .seq or an HDF5 movie to ffmpeg", () => {
    for (const path of ["/data/stack.tif", "C:\\scope\\stack.tiff", "/data/still.png", "/data/rig.seq", "/data/movie.h5"]) {
      expect(extractableVideoPath(openVideo(path))).toBeNull();
    }
  });

  it("still extracts from a local container video", () => {
    expect(extractableVideoPath(openVideo("/data/fly.mp4"))).toBe("/data/fly.mp4");
    expect(extractableVideoPath(openVideo("C:\\data\\fly.avi"))).toBe("C:\\data\\fly.avi");
  });

  it("reads # and ? in a local path as part of the path, not as a URL's", () => {
    const path = "/data/run #2/fly.mp4";
    expect(extractableVideoPath(openVideo(path))).toBe(path);
    expect(reencodeUnavailable(openVideo("/data/run #2/stack.tif"))).toMatch(/separate images/);
  });
});

describe("Video Check on the desktop", () => {
  it("offers no re-encode for a TIFF stack or a raw HDF5 movie, as for image sequences", () => {
    for (const path of ["/data/stack.tif", "/data/stack.TIFF", "/data/movie.h5"]) {
      expect(reencodeUnavailable(openVideo(path))).toMatch(/separate images/);
      expect(frameCheckUnavailable(openVideo(path))).toMatch(/separate images/);
    }
    expect(reencodeUnavailable(openVideo("/data/still.png"))).toMatch(/separate images/);
  });

  it("still offers it for a container video", () => {
    expect(reencodeUnavailable(openVideo("/data/fly.mp4"))).toBeNull();
  });
});
