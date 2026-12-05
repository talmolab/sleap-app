/**
 * What the Videos panel says about a video's pixels (`src/lib/videoPixelInfo.ts`):
 * a deep video's sample type, and a one-line note for an ImageJ/OME hyperstack
 * shown flattened (Z slices / channels as consecutive frames).
 */

import { describe, it, expect } from "../bun-test";
import path from "node:path";
import fs from "node:fs";
import { GrayscaleVideoBackend, TiffVideoBackend, Video } from "@talmolab/sleap-io.js";
import { describeTiffSeries, displayedDtype, hyperstackNote, tiffBackendOf } from "@/lib/videoPixelInfo";

const tiff = async (name: string) => {
  const file = new File([fs.readFileSync(path.join(import.meta.dir, "..", "fixtures", "tiff", name))], name);
  return TiffVideoBackend.create(file, { filename: name });
};

describe("videoPixelInfo", () => {
  it("notes a flattened ImageJ hyperstack (T=2, Z=3, C=2 → 12 frames)", async () => {
    const backend = await tiff("imagej_tzcyx_u16.tif");
    expect(backend.shape[0]).toBe(12);
    const video = new Video({ filename: "h.tif", backend });
    expect(hyperstackNote(video)).toBe(
      "Hyperstack (2 T × 3 Z × 2 C) shown flattened: one plane per frame, in T-Z-C order (last varies fastest)."
    );
    expect(displayedDtype(video)).toBe("uint16");
  });

  it("says nothing for a plain stack or an 8-bit video", async () => {
    const backend = await tiff("multipage.tif");
    const video = new Video({ filename: "m.tif", backend });
    expect(hyperstackNote(video)).toBeNull();
    expect(displayedDtype(video)).toBeNull();
    expect(describeTiffSeries({ sizeT: 5, sizeZ: 1, sizeC: 1, order: "TZC" })).toBeNull();
  });

  it("finds the TIFF backend through a grayscale wrapper", async () => {
    const inner = await tiff("multipage.tif");
    expect(tiffBackendOf(GrayscaleVideoBackend.wrap({ inner, grayscale: true }))).toBe(inner);
    expect(tiffBackendOf(null)).toBeNull();
  });
});
