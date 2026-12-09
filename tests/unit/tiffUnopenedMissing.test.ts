/**
 * A TIFF stack the `.slp` loader could not open by path reads as missing
 * (locate it), not as an unsupported codec. The app's browser bundle (the
 * WebView too) registers no path byte source, so the loader can't open ANY
 * TIFF by path there: that, not the wording of the library's error message,
 * is what says the stack was never opened. The message match remains only a
 * fallback for a runtime that has a path byte source (Node).
 */
import { describe, it, expect } from "../bun-test";
import { Video } from "@talmolab/sleap-io.js";
import { markUnopenedTiffAsMissing, videoIssue } from "@/lib/resolveVideos";

function unopened(filename: string, message: string): Video {
  const video = new Video({ filename, openBackend: false });
  video.backendError = { kind: "decode", message };
  return video;
}

describe("markUnopenedTiffAsMissing", () => {
  it("without a path byte source, any loader decode error on a local stack means 'not opened'", () => {
    const video = unopened("C:\\scope\\stack.tif", "Cannot open this file in this build (reworded upstream).");
    expect(markUnopenedTiffAsMissing(video, false)).toBe(true);
    expect(videoIssue(video)).toBe("missing");
  });

  it("with a path byte source, only the library's path-open message counts", () => {
    expect(markUnopenedTiffAsMissing(unopened("/d/stack.tif", "Corrupt strip at offset 12"), true)).toBe(false);
    expect(
      markUnopenedTiffAsMissing(
        unopened("/d/stack.tif", 'Reading "/d/stack.tif" from a path requires the Node entry point'),
        true
      )
    ).toBe(true);
  });

  it("leaves non-TIFFs, URLs, opened stacks and other error kinds alone", () => {
    expect(markUnopenedTiffAsMissing(unopened("/d/clip.mp4", "x"), false)).toBe(false);
    expect(markUnopenedTiffAsMissing(unopened("https://x.org/stack.tif", "x"), false)).toBe(false);
    const found = new Video({ filename: "/d/stack.tif", openBackend: false });
    found.backendError = { kind: "unsupported-format", message: "Unsupported TIFF compression" };
    expect(markUnopenedTiffAsMissing(found, false)).toBe(false);
  });
});
