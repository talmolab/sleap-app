/**
 * Desktop path routing for bare media: a CLI argument / macOS Open With /
 * `?openFile=` window / routed `load-file` all end in `loadPathsHere`, and
 * File ▸ Open / Open Recent / drops go through `openOrFocusPath(s)` first. A
 * video must reach `openMediaAsProject`, never the `.slp` reader
 * (`loadProjectFromPath`), and several videos must stay one project wherever
 * the window gate sends them.
 */

import { describe, it, expect, beforeEach, vi } from "../bun-test";

const mockOpenMedia = vi.fn(async () => ({ outcome: "opened" }));
const mockLoadProjectFromPath = vi.fn(async () => true);
const mockReadFile = vi.fn(async () => new Uint8Array());
const mockNativeExists = vi.fn(async () => true);
const mockOpenNewInstance = vi.fn(async () => {});
const mockEmitTo = vi.fn(async () => {});
type Resolution = { action: string; label: string | null };
let resolution: Resolution = { action: "reuse", label: "main" };
/** Where Rust says particular paths are (else `resolution`). */
let resolutionOf: Record<string, Resolution> = {};
/** Folders on disk, and the images in them. */
let folders: Record<string, string[]> = {};
const mockInvoke = vi.fn(async (cmd: string, args: { path: string }) => {
  if (cmd.endsWith("list_image_files")) {
    const images = folders[args.path];
    return images ? { images, skipped: [], skippedCount: 0, subfolderCount: 0 } : null;
  }
  return resolutionOf[args.path] ?? resolution;
});
const focused: string[] = [];

// The real routing by name (isMediaOpenTarget), without opening anything.
const realOpenMedia = { ...(await import("@/lib/openMedia")) };
vi.mock("@/lib/openMedia", () => ({ ...realOpenMedia, openMediaAsProject: mockOpenMedia }));
vi.mock("@/lib/loadProject", () => ({ loadProjectFromPath: mockLoadProjectFromPath }));
vi.mock("@tauri-apps/plugin-fs", () => ({ readFile: mockReadFile }));
vi.mock("@/lib/fsGrants", () => ({ nativePathExists: mockNativeExists }));
vi.mock("@/lib/newInstance", () => ({ openNewInstance: mockOpenNewInstance }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: mockEmitTo }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: {
    getByLabel: async (label: string) => ({
      unminimize: async () => {},
      show: async () => {},
      setFocus: async () => void focused.push(label),
    }),
  },
}));

const { loadPathsHere, openOrFocusPath, openOrFocusMediaPaths } = await import(
  "@/lib/windowRouting"
);

beforeEach(() => {
  for (const m of [
    mockOpenMedia,
    mockLoadProjectFromPath,
    mockOpenNewInstance,
    mockEmitTo,
    mockInvoke,
  ]) {
    m.mockClear();
  }
  resolution = { action: "reuse", label: "main" };
  resolutionOf = {};
  folders = {};
  focused.length = 0;
});

describe("loadPathsHere (cold start / ?openFile= / load-file)", () => {
  it("opens a video path as media without reading it as a project", async () => {
    await loadPathsHere(["C:\\Users\\me\\Videos\\clip.mp4"]);
    expect(mockOpenMedia).toHaveBeenCalledWith(["C:\\Users\\me\\Videos\\clip.mp4"]);
    expect(mockLoadProjectFromPath).not.toHaveBeenCalled();
  });

  it("keeps several spawned-window videos in one project", async () => {
    await loadPathsHere(["/v/a.mp4", "/v/b.avi"]);
    expect(mockOpenMedia).toHaveBeenCalledWith(["/v/a.mp4", "/v/b.avi"]);
  });

  it("goes by the extension in any case, and takes folders and images", async () => {
    for (const path of ["C:\\d\\STACK.TIF", "/d/Clip.MP4", "/d/a.png", "/d/raw.H5", "/d/frames/"]) {
      mockOpenMedia.mockClear();
      await loadPathsHere([path]);
      expect(mockOpenMedia).toHaveBeenCalledWith([path]);
    }
    expect(mockLoadProjectFromPath).not.toHaveBeenCalled();
    await loadPathsHere(["/p/Labels.SLP"]);
    expect(mockLoadProjectFromPath).toHaveBeenCalledTimes(1);
  });

  it("still loads a .slp through the project loader", async () => {
    await loadPathsHere(["/p/labels.slp"]);
    expect(mockLoadProjectFromPath).toHaveBeenCalledWith(
      "/p/labels.slp",
      mockReadFile,
      mockNativeExists,
    );
    expect(mockOpenMedia).not.toHaveBeenCalled();
  });
});

describe("a folder from the command line or the Dock", () => {
  it("opens as its images, with or without a trailing separator", async () => {
    folders = { "/d/frames": ["/d/frames/a.png"], "C:\\d\\run.v2": [] };
    await loadPathsHere(["/d/frames"]);
    expect(mockOpenMedia).toHaveBeenLastCalledWith(["/d/frames/"]);
    await loadPathsHere(["C:\\d\\run.v2"]);
    expect(mockOpenMedia).toHaveBeenLastCalledWith(["C:\\d\\run.v2\\"]);
    expect(mockLoadProjectFromPath).not.toHaveBeenCalled();
  });

  it("goes through the window gate too", async () => {
    folders = { "/d/frames": ["/d/frames/a.png"] };
    await openOrFocusPath("/d/frames");
    expect(mockOpenMedia).toHaveBeenCalledWith(["/d/frames/"]);
  });

  it("leaves other files to the project loader, and doesn't probe projects or videos", async () => {
    await loadPathsHere(["/d/notes.txt"]);
    expect(mockLoadProjectFromPath).toHaveBeenCalledTimes(1);
    mockInvoke.mockClear();
    await loadPathsHere(["/p/labels.slp"]);
    await loadPathsHere(["/v/clip.mp4"]);
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});

describe("openOrFocusPath / openOrFocusMediaPaths (window gate)", () => {
  it("an empty window loads the video in place, as media", async () => {
    await openOrFocusPath("/v/clip.mkv");
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(((mockInvoke.mock.calls[0] as unknown[])[1] as { path: string }).path).toBe("/v/clip.mkv"); // keyed by the video's own path
    expect(mockOpenMedia).toHaveBeenCalledWith(["/v/clip.mkv"]);
    expect(mockLoadProjectFromPath).not.toHaveBeenCalled();
  });

  it("a video already showing in another window is focused, not reopened", async () => {
    resolution = { action: "focus", label: "main-2" };
    await openOrFocusPath("/v/clip.mp4");
    expect(mockOpenMedia).not.toHaveBeenCalled();
    expect(mockOpenNewInstance).not.toHaveBeenCalled();
    expect(focused).toEqual(["main-2"]);
  });

  it("opens all the videos when only some are already showing", async () => {
    resolutionOf["/v/a.mp4"] = { action: "focus", label: "main-2" };
    await openOrFocusMediaPaths(["/v/a.mp4", "/v/b.mp4"]);
    expect(mockOpenMedia).toHaveBeenCalledWith(["/v/a.mp4", "/v/b.mp4"]);
    expect(focused).toEqual([]);

    resolution = { action: "new", label: null };
    await openOrFocusMediaPaths(["/v/a.mp4", "/v/b.mp4"]);
    expect(mockOpenNewInstance).toHaveBeenCalledWith({ files: ["/v/a.mp4", "/v/b.mp4"] });
  });

  it("raises every window when all the videos are already showing", async () => {
    resolutionOf["/v/a.mp4"] = { action: "focus", label: "main-2" };
    resolutionOf["/v/b.mp4"] = { action: "focus", label: "main-3" };
    await openOrFocusMediaPaths(["/v/a.mp4", "/v/b.mp4"]);
    expect(focused).toEqual(["main-3", "main-2"]); // the first file's in front
    expect(mockOpenMedia).not.toHaveBeenCalled();
    expect(mockOpenNewInstance).not.toHaveBeenCalled();
  });

  it("a busy window spawns a new one holding all the videos", async () => {
    resolution = { action: "new", label: null };
    await openOrFocusMediaPaths(["/v/a.mp4", "/v/b.mp4"]);
    expect(mockOpenNewInstance).toHaveBeenCalledWith({ files: ["/v/a.mp4", "/v/b.mp4"] });
    resolution = { action: "new", label: null };
    await openOrFocusPath("/v/c.mp4");
    expect(mockOpenNewInstance).toHaveBeenLastCalledWith({ file: "/v/c.mp4" });
  });

  it("another empty window is told to load every video", async () => {
    resolution = { action: "reuse", label: "main-3" };
    await openOrFocusMediaPaths(["/v/a.mp4", "/v/b.mp4"]);
    expect(mockEmitTo).toHaveBeenCalledWith("main-3", "load-file", {
      path: "/v/a.mp4",
      paths: ["/v/a.mp4", "/v/b.mp4"],
    });
    expect(mockOpenMedia).not.toHaveBeenCalled();
  });
});
