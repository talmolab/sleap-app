/**
 * An image folder dropped on the Videos box is staged as ONE row and added
 * as its images, which keep the row's grayscale choice.
 */
import { describe, it, expect } from "../bun-test";
import {
  expandImportEntries,
  folderImportEntry,
  importEntryName,
  toVideoImportEntries,
} from "@/components/dialogs/VideoImportList";
import { pickedFromPaths } from "@/lib/resolveVideos";

describe("staged image folders", () => {
  const folder = {
    path: "/d/frames",
    frames: pickedFromPaths(["/d/frames/a.png", "/d/frames/b.png"]),
    skipped: ["notes.txt"],
    skippedCount: 1,
    subfolderCount: 0,
  };

  it("is one row named after the folder", () => {
    const entry = folderImportEntry(folder);
    expect(importEntryName(entry)).toBe("frames/");
    expect(entry.grayscale).toBe(false);
  });

  it("adds as its images with the row's grayscale, next to other files", () => {
    const video = toVideoImportEntries(pickedFromPaths(["/v/clip.mp4"]))[0]!;
    const row = { ...folderImportEntry(folder), grayscale: true };
    const files = expandImportEntries([video, row]);
    expect(files.map((f) => f.absPath)).toEqual(["/v/clip.mp4", "/d/frames/a.png", "/d/frames/b.png"]);
    expect(files.map((f) => f.grayscale)).toEqual([false, true, true]);
  });
});
