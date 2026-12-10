/**
 * Several media files opened together (`src/lib/imageSequence.ts`,
 * `mediaNames.ts`, `droppedFolders.ts`): natural sort, which files form ONE
 * image-sequence video and which open alone, folder listing, and building the
 * sequence from real TIFF frames (the pure-JS TIFF reader runs under bun).
 */

import { describe, it, expect, vi } from "../bun-test";
import path from "node:path";
import fs from "node:fs";
import { tinyTiff } from "./helpers/tinyTiff";
import { ImageVideoBackend, Labels, Skeleton, loadSlp, saveSlpToBytes } from "@talmolab/sleap-io.js";
import type { PickedVideoFile } from "@/lib/resolveVideos";

const toastFns = { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() };
vi.mock("@/lib/notify", () => ({ toast: Object.assign(vi.fn(), toastFns) }));

const seq = await import("@/lib/imageSequence");
const names = await import("@/lib/mediaNames");
const { takeDroppedFolders } = await import("@/lib/droppedFolders");
const { buildImageSequenceVideo } = await import("@/lib/resolveVideos");

const TIFF_DIR = path.join(import.meta.dir, "..", "fixtures", "tiff");
const fileOf = (name: string) => new File([fs.readFileSync(path.join(TIFF_DIR, name))], name);
const picked = (file: File): PickedVideoFile => ({ file, absPath: null });
const FRAMES = Array.from({ length: 8 }, (_, i) => `frame_00${i}.tif`);

describe("natural sort", () => {
  it("orders numbered frames by value, not text", () => {
    const sorted = names.naturalSort(
      ["frame_10.png", "frame_2.png", "frame_1.png", "Frame_3.png"],
      (n) => n
    );
    expect(sorted).toEqual(["frame_1.png", "frame_2.png", "Frame_3.png", "frame_10.png"]);
  });

  it("compares basenames and breaks padding ties deterministically", () => {
    expect(names.naturalCompare("/z/img_2.tif", "/a/img_10.tif")).toBeLessThan(0);
    expect(names.naturalCompare("C:\\z\\img_2.tif", "C:\\a\\img_10.tif")).toBeLessThan(0);
    expect(names.naturalCompare("img_01.png", "img_1.png")).toBeGreaterThan(0);
    expect(names.naturalCompare("a.png", "a.png")).toBe(0);
  });
});

describe("planMediaGroups (rules)", () => {
  const plan = (items: { name: string; tiff?: { multiPage: boolean; width: number; height: number } }[]) =>
    seq.planMediaGroups(items);
  const page = (w = 64, h = 48) => ({ multiPage: false, width: w, height: h });
  const stack = { multiPage: true, width: 64, height: 48 };

  it("one .tif alone is a stack; one PNG alone is a 1-frame video", () => {
    expect(plan([{ name: "a.tif" }])).toEqual([{ kind: "single", index: 0 }]);
    expect(plan([{ name: "a.png" }])).toEqual([{ kind: "single", index: 0 }]);
  });

  it("several single-page TIFFs of one size form one sequence, naturally sorted", () => {
    const groups = plan([
      { name: "f_10.tif", tiff: page() },
      { name: "f_2.tif", tiff: page() },
      { name: "f_1.tif", tiff: page() },
    ]);
    expect(groups).toEqual([{ kind: "sequence", indices: [2, 1, 0] }]);
  });

  it("several multi-page TIFFs open as separate videos", () => {
    expect(plan([{ name: "a.tif", tiff: stack }, { name: "b.tif", tiff: stack }])).toEqual([
      { kind: "single", index: 0 },
      { kind: "single", index: 1 },
    ]);
  });

  it("a single-page TIFF of another size opens alone", () => {
    expect(
      plan([
        { name: "a.tif", tiff: page() },
        { name: "b.tif", tiff: page() },
        { name: "odd.tif", tiff: page(10, 10) },
      ])
    ).toEqual([{ kind: "sequence", indices: [0, 1] }, { kind: "single", index: 2 }]);
  });

  it("videos open individually and the images form one sequence, in input order", () => {
    expect(
      plan([
        { name: "clip.mp4" },
        { name: "img_2.png" },
        { name: "movie.h5" },
        { name: "img_1.png" },
        { name: "stack.tif", tiff: stack },
      ])
    ).toEqual([
      { kind: "single", index: 0 },
      { kind: "sequence", indices: [3, 1] },
      { kind: "single", index: 2 },
      { kind: "single", index: 4 },
    ]);
  });

  it("uninspected TIFFs follow the inspected sample", () => {
    expect(plan([{ name: "a.tif", tiff: page() }, { name: "b.tif" }, { name: "c.tif" }])).toEqual([
      { kind: "sequence", indices: [0, 1, 2] },
    ]);
  });
});

describe("groupPickedMedia (reads TIFF headers)", () => {
  it("turns the 8 frame_00x.tif files, shuffled, into one sequence in order", async () => {
    const shuffled = [5, 2, 7, 0, 3, 6, 1, 4].map((i) => picked(fileOf(FRAMES[i]!)));
    const groups = await seq.groupPickedMedia(shuffled);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.kind).toBe("sequence");
    const order = (groups[0] as { items: PickedVideoFile[] }).items.map((p) => p.file.name);
    expect(order).toEqual(FRAMES);
  });

  it("keeps two multi-page stacks apart", async () => {
    const groups = await seq.groupPickedMedia([
      picked(fileOf("multipage.tif")),
      picked(new File([fs.readFileSync(path.join(TIFF_DIR, "multipage.tif"))], "copy.tif")),
    ]);
    expect(groups.map((g) => g.kind)).toEqual(["single", "single"]);
  });

  it("never inspects a lone TIFF", async () => {
    let calls = 0;
    const inspectTiff = async () => {
      calls++;
      return null;
    };
    await seq.groupPickedMedia([picked(fileOf("multipage.tif"))], { inspectTiff });
    expect(calls).toBe(0);
  });

  it("samples at most 16 headers of a large set", async () => {
    const many = Array.from({ length: 200 }, (_, i) => picked(new File([], `f_${i}.tif`)));
    let calls = 0;
    const inspectTiff = async () => {
      calls++;
      return { multiPage: false, width: 4, height: 4 };
    };
    const groups = await seq.groupPickedMedia(many, { inspectTiff });
    expect(calls).toBe(16);
    expect(groups).toHaveLength(1);
    expect(seq.tiffSampleIndices(200)).toContain(0);
    expect(seq.tiffSampleIndices(200)).toContain(199);
  });

  it("keeps two ImageJ stacks apart when each has one page directory", async () => {
    // How ImageJ writes a large stack: page 0, then the other images' pixels.
    const stack = (name: string) =>
      picked(
        new File(
          [
            tinyTiff({
              width: 8,
              height: 6,
              data: new Uint16Array(8 * 6 * 3).fill(7),
              description: "ImageJ=1.53t\nimages=3\nslices=3\nloop=false\n",
            }),
          ],
          name
        )
      );
    const groups = await seq.groupPickedMedia([stack("a.tif"), stack("b.tif")]);
    expect(groups.map((g) => g.kind)).toEqual(["single", "single"]);
  });

  it("inspectTiff reads only the header: single page vs stack, and size", async () => {
    expect(await seq.inspectTiff(picked(fileOf("frame_000.tif")))).toEqual({
      multiPage: false,
      width: 128,
      height: 128,
    });
    expect((await seq.inspectTiff(picked(fileOf("multipage.tif"))))!.multiPage).toBe(true);
    expect(await seq.inspectTiff(picked(new File(["nope"], "bad.tif")))).toBeNull();
  });
});

describe("buildImageSequenceVideo", () => {
  it("builds ONE 8-frame video from the frame Files (no global image reader)", async () => {
    const video = await buildImageSequenceVideo(FRAMES.map((n) => picked(fileOf(n))));
    expect(video).not.toBeNull();
    expect(video!.backend).toBeInstanceOf(ImageVideoBackend);
    expect(video!.shape).toEqual([8, 128, 128, 1]);
    expect(video!.filename).toEqual(FRAMES);
  });

  it("addMediaGroupToLabels adds a sequence as one video", async () => {
    const labels = new Labels({ skeletons: [new Skeleton({ nodes: [], name: "s" })] });
    const video = await seq.addMediaGroupToLabels(labels, {
      kind: "sequence",
      items: FRAMES.slice(0, 3).map((n) => picked(fileOf(n))),
    });
    expect(labels.videos).toEqual([video!]);
    expect(video!.shape![0]).toBe(3);
  });

  it("a by-path sequence saves its frame paths, which a reopen (desktop) finds again", async () => {
    const paths = FRAMES.map((n) => path.join(TIFF_DIR, n));
    const video = await buildImageSequenceVideo(paths.map((p) => ({ file: new File([], path.basename(p)), absPath: p })));
    expect(video!.filename).toEqual(paths);
    const labels = new Labels({ skeletons: [new Skeleton({ nodes: ["a"], name: "s" })] });
    labels.addVideo(video!);
    const bytes = await saveSlpToBytes(labels);
    const reopened = await loadSlp(new Uint8Array(bytes as Uint8Array));
    const v = reopened.videos[0]!;
    expect(v.filename).toEqual(paths);
    expect(v.backend).not.toBeNull();
    expect(v.shape![0]).toBe(8);
    expect(await v.getFrame(7)).not.toBeNull();
  });
});

describe("folders", () => {
  it("marks folder targets with a trailing separator", () => {
    expect(names.isFolderTarget("C:\\frames\\")).toBe(true);
    expect(names.isFolderTarget("/data/frames/")).toBe(true);
    expect(names.isFolderTarget("/data/frames")).toBe(false);
    expect(names.isFolderTarget("/")).toBe(false);
    expect(names.asFolderTarget("C:\\frames")).toBe("C:\\frames\\");
    expect(names.asFolderTarget("/data/frames//")).toBe("/data/frames/");
  });

  it("lists a folder's images in natural order, dropping everything else", () => {
    expect(
      names.folderImageNames(["/f/b_10.png", "/f/notes.txt", "/f/b_2.PNG", "/f/c.tif", "/f/clip.mp4"])
    ).toEqual(["/f/b_2.PNG", "/f/b_10.png", "/f/c.tif"]);
  });

  it("markFolderPaths probes only non-media, non-.slp paths", async () => {
    const probed: string[] = [];
    const isDir = async (p: string) => {
      probed.push(p);
      return p === "/data/frames";
    };
    const out = await seq.markFolderPaths(
      ["/data/frames", "/data/clip.mp4", "/data/p.slp", "/data/notes.txt"],
      isDir
    );
    expect(out).toEqual(["/data/frames/", "/data/clip.mp4", "/data/p.slp", "/data/notes.txt"]);
    expect(probed).toEqual(["/data/frames", "/data/notes.txt"]);
  });

  it("takeDroppedFolders is null synchronously without a folder", () => {
    const file = new File(["x"], "a.png");
    const dt = {
      items: [{ kind: "file", getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: false, isFile: true, name: "a.png" }) }],
    } as unknown as DataTransfer;
    expect(takeDroppedFolders(dt)).toBeNull();
    expect(takeDroppedFolders(null)).toBeNull();
  });

  it("takeDroppedFolders expands a dropped folder into its images, naturally sorted", async () => {
    const files = ["f_10.png", "f_2.png", "readme.txt"].map((n) => new File(["x"], n));
    const entries = files.map((f) => ({
      isFile: true,
      isDirectory: false,
      name: f.name,
      file: (ok: (f: File) => void) => ok(f),
    }));
    let served = false;
    const dirEntry = {
      isDirectory: true,
      isFile: false,
      name: "frames",
      createReader: () => ({
        readEntries: (ok: (e: unknown[]) => void) => {
          ok(served ? [] : entries);
          served = true;
        },
      }),
    };
    const loose = new File(["v"], "clip.mp4");
    const dt = {
      items: [
        { kind: "file", getAsFile: () => new File([], "frames"), webkitGetAsEntry: () => dirEntry },
        { kind: "file", getAsFile: () => loose, webkitGetAsEntry: () => ({ isDirectory: false, isFile: true, name: "clip.mp4" }) },
      ],
    } as unknown as DataTransfer;
    const out = await takeDroppedFolders(dt);
    expect(out!.map((f) => f.name)).toEqual(["f_2.png", "f_10.png", "clip.mp4"]);
  });
});
