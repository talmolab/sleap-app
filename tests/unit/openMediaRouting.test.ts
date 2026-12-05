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
let resolution: { action: string; label: string | null } = { action: "reuse", label: "main" };
const mockInvoke = vi.fn(async () => resolution);

vi.mock("@/lib/openMedia", () => ({
  isMediaOpenTarget: (p: string) => /\.(mp4|m4v|avi|mkv|h5|hdf5|seq)$/i.test(p),
  openMediaAsProject: mockOpenMedia,
}));
vi.mock("@/lib/loadProject", () => ({ loadProjectFromPath: mockLoadProjectFromPath }));
vi.mock("@tauri-apps/plugin-fs", () => ({ readFile: mockReadFile }));
vi.mock("@/lib/fsGrants", () => ({ nativePathExists: mockNativeExists }));
vi.mock("@/lib/newInstance", () => ({ openNewInstance: mockOpenNewInstance }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: mockEmitTo }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: { getByLabel: async () => null },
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

describe("openOrFocusPath / openOrFocusMediaPaths (window gate)", () => {
  it("an empty window loads the video in place, as media", async () => {
    await openOrFocusPath("/v/clip.mkv");
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    const args = (mockInvoke.mock.calls[0] as unknown[])[1] as { path: string };
    expect(args.path).toBe("/v/clip.mkv"); // keyed by the video's own path
    expect(mockOpenMedia).toHaveBeenCalledWith(["/v/clip.mkv"]);
    expect(mockLoadProjectFromPath).not.toHaveBeenCalled();
  });

  it("a video already showing in another window is focused, not reopened", async () => {
    resolution = { action: "focus", label: "main-2" };
    await openOrFocusPath("/v/clip.mp4");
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
