/**
 * What the app's Locate window is told about a missing video
 * (`locateRequestFor`), and how a request reaches the window and comes back
 * (`locateStore`).
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import { Video } from "@talmolab/sleap-io.js";
import { locateRequestFor, pickFolderMatches } from "@/lib/resolveVideos";
import { USE_SYSTEM_DIALOG, askLocate, useLocateStore } from "@/stores/locateStore";
import { useAppStore } from "@/stores/appStore";

const STORED = "/data/rig3/2022-02-17/cam01.mp4";
const PROJECT = "C:\\lab\\projects\\mouse\\labels\\session7.slp";

describe("locateRequestFor", () => {
  beforeEach(() => {
    useAppStore.setState({ videoPrefixSwaps: [] });
  });

  it("names the file, where it was, and where to look first", async () => {
    const video = new Video({ filename: STORED, openBackend: false });
    video.shape = [64, 1024, 1280, 1];
    const request = await locateRequestFor(
      video,
      async (p) => p === "C:\\lab\\projects\\mouse\\labels",
      PROJECT,
    );
    expect(request.kind).toBe("file");
    expect(request.names).toEqual(["cam01.mp4"]);
    expect(request.storedPath).toBe(STORED);
    expect(request.details).toBe("64 frames · 1280 × 1024");
    expect(request.startFolder).toBe("C:\\lab\\projects\\mouse\\labels");
    expect(request.projectFolder).toBe("C:\\lab\\projects\\mouse\\labels");
    // Searched as the window opens: the project's folder and the two above.
    expect(request.searchRoots).toEqual([
      "C:\\lab\\projects\\mouse\\labels",
      "C:\\lab\\projects\\mouse",
      "C:\\lab\\projects",
    ]);
    // Every source a video can be relinked to, as extensions with dots.
    expect(request.extensions).toContain(".mp4");
    expect(request.extensions).toContain(".slp");
    expect(request.extensions.every((e) => e.startsWith("."))).toBe(true);
    // Another format of the same name means another video container, not the
    // project's own .slp or an analysis .h5 beside the video.
    expect(request.otherFormats).toContain(".avi");
    expect(request.otherFormats).not.toContain(".slp");
    expect(request.otherFormats).not.toContain(".h5");
  });

  it("starts where a remembered path change puts the file", async () => {
    useAppStore.setState({ videoPrefixSwaps: [{ oldPrefix: "/data/rig3", newPrefix: "V:/rig3" }] });
    const video = new Video({ filename: STORED, openBackend: false });
    const request = await locateRequestFor(video, async (p) => p === "V:/rig3/2022-02-17", PROJECT);
    expect(request.startFolder).toBe("V:/rig3/2022-02-17");
    expect(request.searchRoots[0]).toBe("V:/rig3/2022-02-17");
    expect(request.details).toBeUndefined();
  });

  it("has nothing to open on without a project path", async () => {
    const video = new Video({ filename: STORED, openBackend: false });
    const request = await locateRequestFor(video, async () => false, null);
    expect(request.startFolder).toBeNull();
    expect(request.searchRoots).toEqual([]);
  });
});

describe("askLocate", () => {
  const request = { kind: "file" as const, names: ["a.mp4"], searchRoots: [], extensions: [".mp4"] };

  it("shows the request and resolves with the window's answer", async () => {
    const pending = askLocate(request);
    expect(useLocateStore.getState().request?.names).toEqual(["a.mp4"]);
    useLocateStore.getState().answer("C:\\videos\\a.mp4");
    expect(await pending).toBe("C:\\videos\\a.mp4");
    expect(useLocateStore.getState().request).toBeNull();
  });

  it("passes on a cancel and a request for the system dialog", async () => {
    const cancelled = askLocate(request);
    useLocateStore.getState().answer(null);
    expect(await cancelled).toBeNull();
    const system = askLocate(request);
    useLocateStore.getState().answer(USE_SYSTEM_DIALOG);
    expect(await system).toBe(USE_SYSTEM_DIALOG);
  });

  it("cancels a request that another replaces, and gives each a new id", async () => {
    const first = askLocate(request);
    const firstId = useLocateStore.getState().request?.id;
    const second = askLocate({ ...request, names: ["b.mp4"] });
    expect(await first).toBeNull();
    expect(useLocateStore.getState().request?.names).toEqual(["b.mp4"]);
    expect(useLocateStore.getState().request?.id).not.toBe(firstId);
    useLocateStore.getState().answer("x");
    expect(await second).toBe("x");
  });
});

describe("pickFolderMatches (Locate All Missing on desktop)", () => {
  it("gives each of two same-named videos the file in its own folder", () => {
    const picks = pickFolderMatches(
      ["/data/rig/cam1/video.mp4", "/data/rig/cam2/video.mp4"],
      // Nearest first: cam2's copy happens to be found first.
      [
        { path: "D:\\new\\cam2\\video.mp4", wanted: "video.mp4" },
        { path: "D:\\new\\cam1\\video.mp4", wanted: "video.mp4" },
      ],
    );
    expect(picks.get("/data/rig/cam1/video.mp4")).toBe("D:\\new\\cam1\\video.mp4");
    expect(picks.get("/data/rig/cam2/video.mp4")).toBe("D:\\new\\cam2\\video.mp4");
  });

  it("takes the nearest file when folders don't tell, and never one of another name", () => {
    const picks = pickFolderMatches(
      ["C:\\old\\A.MP4", "C:\\old\\b.mp4", "C:\\old\\gone.mp4"],
      [
        { path: "E:\\x\\a.mp4", wanted: "A.MP4" },
        { path: "E:\\x\\deeper\\a.mp4", wanted: "A.MP4" },
        { path: "E:\\x\\b.mp4", wanted: "b.mp4" },
      ],
    );
    expect(picks.get("C:\\old\\A.MP4")).toBe("E:\\x\\a.mp4");
    expect(picks.get("C:\\old\\b.mp4")).toBe("E:\\x\\b.mp4");
    expect(picks.has("C:\\old\\gone.mp4")).toBe(false);
  });

  it("shares the one file found between videos of that name, as before", () => {
    const picks = pickFolderMatches(
      ["/a/cam1/v.mp4", "/a/cam2/v.mp4"],
      [{ path: "/b/v.mp4", wanted: "v.mp4" }],
    );
    expect(picks.get("/a/cam1/v.mp4")).toBe("/b/v.mp4");
    expect(picks.get("/a/cam2/v.mp4")).toBe("/b/v.mp4");
  });
});

describe("locateRequestFor on a network share", () => {
  it("searches the share's folders, never the bare server or a drive's root", async () => {
    const video = new Video({ filename: STORED, openBackend: false });
    const request = await locateRequestFor(video, async () => false, "\\\\nas\\share\\proj\\labels.slp");
    expect(request.projectFolder).toBe("\\\\nas\\share\\proj");
    expect(request.searchRoots).toEqual(["\\\\nas\\share\\proj", "\\\\nas\\share"]);
  });
});
