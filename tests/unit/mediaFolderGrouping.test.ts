/**
 * Images from different folders never become one interleaved sequence, and
 * hidden files (macOS AppleDouble `._frame_001.png` stubs, `.DS_Store`, ...)
 * are never frames.
 *
 * Before: every folder's images were flattened into one list before grouping,
 * so two image folders opened or dropped together became ONE video with their
 * frames interleaved (`a/f_1, b/f_1, a/f_2, ...`), and a `._frame_000.png` stub
 * sorted first and became frame 0, so the open failed.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import { Labels, Video } from "@talmolab/sleap-io.js";
import type { PickedVideoFile } from "@/lib/resolveVideos";
import { useAppStore } from "@/stores/appStore";

const toastFns = { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() };
vi.mock("@/lib/notify", () => ({ toast: Object.assign(vi.fn(), toastFns) }));

const seq = await import("@/lib/imageSequence");
const names = await import("@/lib/mediaNames");
const { takeDroppedFolders, pickBrowserImageFolder } = await import("@/lib/droppedFolders");
const { openMediaAsProject } = await import("@/lib/openMedia");
const { pickedFromFiles } = await import("@/lib/resolveVideos");

const byPath = (p: string): PickedVideoFile => ({ file: new File([], p.split(/[\\/]/).pop()!), absPath: p });
const nameOf = (p: PickedVideoFile) => p.absPath ?? p.file.name;
const shape = (groups: Awaited<ReturnType<typeof seq.groupPickedMedia>>) =>
  groups.map((g) => (g.kind === "single" ? nameOf(g.picked) : g.items.map(nameOf)));

/** A `webkitGetAsEntry` directory entry holding `files`. */
function dirEntry(name: string, files: File[]) {
  let served = false;
  return {
    isDirectory: true,
    isFile: false,
    name,
    createReader: () => ({
      readEntries: (ok: (e: unknown[]) => void) => {
        ok(
          served
            ? []
            : files.map((f) => ({ isFile: true, isDirectory: false, name: f.name, file: (cb: (f: File) => void) => cb(f) }))
        );
        served = true;
      },
    }),
  };
}

/** A DataTransfer whose items are the given directory entries. */
function dropOf(...dirs: ReturnType<typeof dirEntry>[]): DataTransfer {
  return {
    items: dirs.map((d) => ({ kind: "file", getAsFile: () => new File([], d.name), webkitGetAsEntry: () => d })),
  } as unknown as DataTransfer;
}

const pngs = (...n: string[]) => n.map((x) => new File(["x"], x));

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  for (const fn of Object.values(toastFns)) fn.mockReset();
});

describe("grouping by folder (desktop paths)", () => {
  it("two folders' frames become two sequences, never one interleaved video", async () => {
    const picked = ["/a/f_1.png", "/a/f_2.png", "/b/f_1.png", "/b/f_2.png"].map(byPath);
    expect(shape(await seq.groupPickedMedia(picked))).toEqual([
      ["/a/f_1.png", "/a/f_2.png"],
      ["/b/f_1.png", "/b/f_2.png"],
    ]);
  });

  it("loose images from different folders are never merged", async () => {
    const picked = ["C:\\x\\one.png", "C:\\y\\two.png"].map(byPath);
    expect(shape(await seq.groupPickedMedia(picked))).toEqual(["C:\\x\\one.png", "C:\\y\\two.png"]);
  });

  it("images of one folder still form one sequence, with videos alongside", async () => {
    const picked = ["/a/clip.mp4", "/a/f_10.png", "/a/f_2.png"].map(byPath);
    expect(shape(await seq.groupPickedMedia(picked))).toEqual(["/a/clip.mp4", ["/a/f_2.png", "/a/f_10.png"]]);
  });

  it("opening two folder targets makes one video per folder", async () => {
    const listFolder = async (dir: string) =>
      dir.startsWith("/a") ? ["/a/f_1.png", "/a/f_2.png"] : ["/b/g_1.png", "/b/g_2.png", "/b/g_3.png"];
    const built: string[][] = [];
    const buildSequence = vi.fn(async (items: readonly PickedVideoFile[]) => {
      built.push(items.map(nameOf));
      const video = new Video({ filename: items.map(nameOf), openBackend: false });
      video.shape = [items.length, 4, 4, 1];
      return video;
    });
    const res = await openMediaAsProject(["/a/", "/b/"], {
      confirmDiscard: async () => true,
      listFolder,
      buildSequence: buildSequence as never,
    });
    expect(res.outcome).toBe("opened");
    expect(built).toEqual([
      ["/a/f_1.png", "/a/f_2.png"],
      ["/b/g_1.png", "/b/g_2.png", "/b/g_3.png"],
    ]);
    expect(useAppStore.getState().labels!.videos).toHaveLength(2);
  });
});

describe("grouping by folder (browser drops)", () => {
  it("two dropped folders become two sequences, each in its own order", async () => {
    const files = await takeDroppedFolders(
      dropOf(dirEntry("left", pngs("f_2.png", "f_1.png")), dirEntry("right", pngs("f_1.png", "f_2.png")))
    );
    const groups = await seq.groupPickedMedia(pickedFromFiles(files!));
    expect(groups.map((g) => g.kind)).toEqual(["sequence", "sequence"]);
    const [left, right] = groups as { items: PickedVideoFile[] }[];
    expect(left!.items.map((p) => p.file)).toEqual([files![0]!, files![1]!]);
    expect(right!.items.map((p) => p.file)).toEqual([files![2]!, files![3]!]);
  });

  it("two dropped folders with the same name are still kept apart", async () => {
    const files = await takeDroppedFolders(
      dropOf(dirEntry("frames", pngs("a_1.png", "a_2.png")), dirEntry("frames", pngs("b_1.png", "b_2.png")))
    );
    const groups = await seq.groupPickedMedia(pickedFromFiles(files!));
    expect(groups).toHaveLength(2);
  });

  it("uses webkitRelativePath when a file carries one", async () => {
    const rel = (name: string, relPath: string) => {
      const f = new File(["x"], name);
      Object.defineProperty(f, "webkitRelativePath", { value: relPath });
      return f;
    };
    const files = [rel("f_1.png", "set/a/f_1.png"), rel("f_1.png", "set/b/f_1.png"), rel("f_2.png", "set/a/f_2.png")];
    const groups = await seq.groupPickedMedia(pickedFromFiles(files));
    expect(groups.map((g) => (g.kind === "sequence" ? g.items.length : 1))).toEqual([2, 1]);
  });

  it("loose dropped files (no folder) still group among themselves", async () => {
    const groups = await seq.groupPickedMedia(pickedFromFiles(pngs("x_2.png", "x_1.png")));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.kind).toBe("sequence");
  });

  it("adding two dropped folders to a loaded project adds two videos", async () => {
    const files = await takeDroppedFolders(
      dropOf(dirEntry("left", pngs("f_1.png", "f_2.png")), dirEntry("right", pngs("g_1.png", "g_2.png")))
    );
    const labels = new Labels();
    const built: number[] = [];
    for (const group of await seq.groupPickedMedia(pickedFromFiles(files!))) {
      await seq.addMediaGroupToLabels(labels, group, undefined, undefined, {
        buildSequence: async (items) => {
          built.push(items.length);
          return new Video({ filename: items.map(nameOf), openBackend: false });
        },
      });
    }
    expect(built).toEqual([2, 2]);
    expect(labels.videos).toHaveLength(2);
  });
});

describe("hidden files are not frames", () => {
  it("folderImageNames skips dot-files (AppleDouble stubs, .DS_Store)", () => {
    expect(
      names.folderImageNames(["/f/._frame_000.png", "/f/frame_001.png", "/f/.hidden.png", "C:\\f\\frame_000.png", "/f/.DS_Store"])
    ).toEqual(["C:\\f\\frame_000.png", "/f/frame_001.png"]);
  });

  it("a dropped folder lists no dot-files", async () => {
    const files = await takeDroppedFolders(dropOf(dirEntry("frames", pngs("._f_1.png", "f_1.png", "f_2.png", ".x.tif"))));
    expect(files!.map((f) => f.name)).toEqual(["f_1.png", "f_2.png"]);
  });

  it("a picked folder (File System Access) lists no dot-files", async () => {
    const entries = pngs("._f_1.png", "f_1.png", ".DS_Store").map((f) => ({
      kind: "file",
      name: f.name,
      getFile: async () => f,
    }));
    const dir = {
      kind: "directory",
      name: "frames",
      async *values() {
        yield* entries;
      },
    };
    const w = window as unknown as Record<string, unknown>;
    const had = "showDirectoryPicker" in w;
    w.showDirectoryPicker = async () => dir;
    try {
      const files = await pickBrowserImageFolder();
      expect(files!.map((f) => f.name)).toEqual(["f_1.png"]);
    } finally {
      if (!had) delete w.showDirectoryPicker;
    }
  });
});
