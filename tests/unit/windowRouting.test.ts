import { test, expect, describe } from "bun:test";
import {
  planOpen,
  planSlpDrop,
  readOpenFileParam,
  readOpenFileParams,
  loadFilePaths,
  stripSpawnedPaths,
  wasSpawnedWithPaths,
  planLoadHere,
  type Resolution,
} from "@/lib/windowRouting";
import { buildInstanceUrl } from "@/lib/newInstance";

describe("planOpen", () => {
  const r = (action: Resolution["action"], label: string | null): Resolution => ({
    action,
    label,
  });

  test("focus → focus that window", () => {
    expect(planOpen(r("focus", "main-2"), "main")).toEqual({
      kind: "focus",
      label: "main-2",
    });
  });

  test("reuse of the CURRENT window → load in place here", () => {
    expect(planOpen(r("reuse", "main"), "main")).toEqual({ kind: "loadHere" });
  });

  test("reuse of ANOTHER window → tell that window to load", () => {
    expect(planOpen(r("reuse", "main-3"), "main")).toEqual({
      kind: "loadElsewhere",
      label: "main-3",
    });
  });

  test("new → spawn a new window", () => {
    expect(planOpen(r("new", null), "main")).toEqual({ kind: "newWindow" });
  });

  test("malformed focus (no label) falls back to a new window (never clobbers)", () => {
    expect(planOpen(r("focus", null), "main")).toEqual({ kind: "newWindow" });
  });

  test("malformed reuse (no label) falls back to a new window", () => {
    expect(planOpen(r("reuse", null), "main")).toEqual({ kind: "newWindow" });
  });
});

describe("planSlpDrop", () => {
  const r = (action: Resolution["action"], label: string | null): Resolution => ({
    action,
    label,
  });

  test("no project loaded → open in place (welcome-screen behavior)", () => {
    // Resolution is irrelevant when the window is empty; it always loads here.
    expect(planSlpDrop(r("new", null), "main", false)).toEqual({
      kind: "openHere",
    });
    expect(planSlpDrop(r("focus", "main-2"), "main", false)).toEqual({
      kind: "openHere",
    });
  });

  test("same file already open in THIS window → info pop-up (do nothing else)", () => {
    expect(planSlpDrop(r("focus", "main"), "main", true)).toEqual({
      kind: "alreadyHere",
    });
  });

  test("same file open in ANOTHER window → focus that window", () => {
    expect(planSlpDrop(r("focus", "main-2"), "main", true)).toEqual({
      kind: "focusOther",
      label: "main-2",
    });
  });

  test("different file, empty window elsewhere (reuse) → confirm new window", () => {
    expect(planSlpDrop(r("reuse", "main-3"), "main", true)).toEqual({
      kind: "confirmNewWindow",
    });
  });

  test("different file, no empty window (new) → confirm new window", () => {
    expect(planSlpDrop(r("new", null), "main", true)).toEqual({
      kind: "confirmNewWindow",
    });
  });

  test("malformed focus (no label) → confirm new window (never clobbers)", () => {
    expect(planSlpDrop(r("focus", null), "main", true)).toEqual({
      kind: "confirmNewWindow",
    });
  });

  test("inconsistent reuse-of-this-window while loaded → confirm new window (never clobbers)", () => {
    // Rust says reuse here, but this window has a project — must not load in place.
    expect(planSlpDrop(r("reuse", "main"), "main", true)).toEqual({
      kind: "confirmNewWindow",
    });
  });
});

describe("buildInstanceUrl", () => {
  test("no file → base unchanged", () => {
    expect(buildInstanceUrl("http://localhost:1420/")).toBe(
      "http://localhost:1420/"
    );
  });

  test("with file → appends ?openFile= (URL-encoded)", () => {
    expect(buildInstanceUrl("http://localhost:1420/", "/a/b.slp")).toBe(
      "http://localhost:1420/?openFile=%2Fa%2Fb.slp"
    );
  });

  test("tutorial → appends ?tutorial=1, after openFile when both are set", () => {
    expect(buildInstanceUrl("http://x/", undefined, true)).toBe("http://x/?tutorial=1");
    expect(buildInstanceUrl("http://x/", "/a.slp", true)).toBe(
      "http://x/?openFile=%2Fa.slp&tutorial=1"
    );
  });

  test("base already has a query → appends with &", () => {
    expect(buildInstanceUrl("http://x/?forceLibavH264", "/a.slp")).toBe(
      "http://x/?forceLibavH264&openFile=%2Fa.slp"
    );
  });

  test("encodes spaces and special characters in the path", () => {
    const url = buildInstanceUrl("http://x/", "/vol/train copy.slp");
    expect(url).toBe("http://x/?openFile=%2Fvol%2Ftrain%20copy.slp");
    // Round-trips back to the original path.
    expect(readOpenFileParam(new URL(url).search)).toBe("/vol/train copy.slp");
  });
});

describe("readOpenFileParam", () => {
  test("present → decoded path", () => {
    expect(readOpenFileParam("?openFile=%2Fa%2Fb.slp")).toBe("/a/b.slp");
  });

  test("absent → null", () => {
    expect(readOpenFileParam("?forceLibavH264")).toBeNull();
    expect(readOpenFileParam("")).toBeNull();
  });

  test("decodes spaces", () => {
    expect(readOpenFileParam("?openFile=%2Fx%2Ftrain%20copy.slp")).toBe(
      "/x/train copy.slp"
    );
  });
});

describe("readOpenFileParams (several videos → one window)", () => {
  test("returns every openFile param, in order", () => {
    const url = buildInstanceUrl("http://x/", ["C:\\v\\a.mp4", "/v/b c.avi"]);
    expect(url).toBe("http://x/?openFile=C%3A%5Cv%5Ca.mp4&openFile=%2Fv%2Fb%20c.avi");
    expect(readOpenFileParams(new URL(url).search)).toEqual(["C:\\v\\a.mp4", "/v/b c.avi"]);
  });

  test("one .slp → one path; none → empty", () => {
    expect(readOpenFileParams("?openFile=%2Fa.slp")).toEqual(["/a.slp"]);
    expect(readOpenFileParams("?forceLibavH264")).toEqual([]);
    expect(readOpenFileParams("?openFile=")).toEqual([]);
  });
});

describe("what a window is asked to load", () => {
  test("a spawned window has files in its URL, which are then stripped", () => {
    expect(wasSpawnedWithPaths("?openFile=%2Fa.mp4&openFile=%2Fb.mp4")).toBe(true);
    expect(wasSpawnedWithPaths("?openList=3")).toBe(true);
    expect(wasSpawnedWithPaths("?tutorial=1")).toBe(false);
    expect(wasSpawnedWithPaths("")).toBe(false);
    expect(stripSpawnedPaths("http://localhost:1/?openFile=%2Fa.mp4&openFile=%2Fb&tutorial=1#v=2")).toBe(
      "http://localhost:1/?tutorial=1#v=2"
    );
  });

  test("a load-file event asks for all its files, or the one", () => {
    expect(loadFilePaths({ path: "/a.mp4", paths: ["/a.mp4", "/b.mp4"] })).toEqual(["/a.mp4", "/b.mp4"]);
    expect(loadFilePaths({ path: "/a.slp" })).toEqual(["/a.slp"]);
    expect(loadFilePaths({ path: "/a.slp", paths: [] })).toEqual(["/a.slp"]);
    expect(loadFilePaths(null)).toEqual([]);
  });
});

describe("planLoadHere (CLI arg / Open With / ?openFile= / load-file)", () => {
  const isMedia = (p: string) => /\.(mp4|avi|h5)$/i.test(p);

  test("a video opens as media, never through the .slp reader", () => {
    expect(planLoadHere(["C:\\v\\clip.mp4"], isMedia)).toEqual({
      kind: "media",
      paths: ["C:\\v\\clip.mp4"],
    });
  });

  test("several videos stay together as one media project", () => {
    expect(planLoadHere(["/a.mp4", "/b.avi"], isMedia)).toEqual({
      kind: "media",
      paths: ["/a.mp4", "/b.avi"],
    });
  });

  test("a .slp (or anything else) goes to the project loader, as before", () => {
    expect(planLoadHere(["/p/labels.slp"], isMedia)).toEqual({
      kind: "project",
      path: "/p/labels.slp",
    });
    expect(planLoadHere(["/p/notes.txt"], isMedia)).toEqual({
      kind: "project",
      path: "/p/notes.txt",
    });
    // Mixed: the project wins.
    expect(planLoadHere(["/a.mp4", "/p/labels.slp"], isMedia)).toEqual({
      kind: "project",
      path: "/p/labels.slp",
    });
  });

  test("nothing to load", () => {
    expect(planLoadHere([], isMedia)).toEqual({ kind: "none" });
    expect(planLoadHere([""], isMedia)).toEqual({ kind: "none" });
  });
});
