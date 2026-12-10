import { describe, it, expect } from "../bun-test";
import {
  folderLabel,
  folderPreviewLine,
  imageCountText,
  noImagesText,
  skippedText,
} from "@/lib/folderSummary";

describe("folderSummary", () => {
  it("names a folder by its own name", () => {
    expect(folderLabel("/data/frames")).toBe("frames/");
    expect(folderLabel("/data/frames/")).toBe("frames/");
    expect(folderLabel("C:\\data\\run 1\\")).toBe("run 1/");
  });

  it("counts images with thousands separators", () => {
    expect(imageCountText(1)).toBe("1 image");
    expect(imageCountText(12400)).toBe("12,400 images");
  });

  it("counts what is skipped, never naming it", () => {
    expect(skippedText({ skippedCount: 0, subfolderCount: 0 })).toBe("");
    expect(skippedText({ skippedCount: 0, subfolderCount: 2 })).toBe("Skipped 2 subfolders");
    expect(skippedText({ skippedCount: 1, subfolderCount: 0 })).toBe("Skipped 1 file");
    expect(skippedText({ skippedCount: 1200, subfolderCount: 1 })).toBe("Skipped 1,200 files and 1 subfolder");
  });

  it("writes one preview line per folder", () => {
    const listing = { images: ["/f/a.png", "/f/b.png"], skippedCount: 0, subfolderCount: 0 };
    expect(folderPreviewLine("/f", listing)).toBe("f/: 2 images");
  });

  it("explains an image-less folder", () => {
    expect(noImagesText("/f", null)).toBe("No images in f/");
    expect(noImagesText("/f", { images: [], skippedCount: 0, subfolderCount: 3 })).toBe(
      "No images in f/ (only 3 subfolders)"
    );
  });
});
