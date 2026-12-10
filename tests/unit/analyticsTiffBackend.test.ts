/**
 * `project_opened.video_backend` knows TIFF stacks (`TiffVideoBackend`) as
 * their own family, `tiff`, instead of `other` (or `image` from the extension
 * fallback). Only the family is sent, never a file name or path.
 */
import { describe, it, expect } from "../bun-test";
import { TiffVideoBackend } from "@talmolab/sleap-io.js";
import { classifyVideoBackend } from "@/lib/analytics/instrument";

describe("video backend classification: TIFF stacks", () => {
  it("classifies a TiffVideoBackend as tiff via instanceof (minification-proof)", () => {
    class t {} // simulates the minified TiffVideoBackend
    expect(classifyVideoBackend([{ backend: new t() }], { tiff: [t] })).toBe("tiff");
    // The real class, as instrument.ts passes it.
    const backend = Object.create(TiffVideoBackend.prototype);
    expect(classifyVideoBackend([{ backend }], { tiff: [TiffVideoBackend] })).toBe("tiff");
  });

  it("classifies by saved metadata, class name and extension too", () => {
    class c {} // unknown minified class
    expect(classifyVideoBackend([{ backend: new c(), backendMetadata: { type: "TiffVideo" } }])).toBe("tiff");
    class TiffVideoBackendLike {}
    expect(classifyVideoBackend([{ backend: new TiffVideoBackendLike() }])).toBe("tiff");
    expect(classifyVideoBackend([{ backend: null, filename: "/scope/stack.TIF" }])).toBe("tiff");
    expect(classifyVideoBackend([{ backend: null, filename: "C:\\scope\\stack.tiff" }])).toBe("tiff");
    // A list of image files (an image sequence) is still "image", TIFF frames included.
    expect(classifyVideoBackend([{ backend: null, filename: ["f0.tif", "f1.tif"] }])).toBe("image");
  });

  it("a TIFF stack alongside an MP4 is mixed", () => {
    expect(
      classifyVideoBackend([
        { backend: null, filename: "/a/stack.tif" },
        { backend: null, filename: "/a/clip.mp4" },
      ])
    ).toBe("mixed");
  });
});
