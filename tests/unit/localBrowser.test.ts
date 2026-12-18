/**
 * The local side of the app's file browser (lib/localBrowser.ts): how this
 * computer's paths are spelled for the browser, and how a file's name is
 * matched against the one being looked for.
 */
import { describe, it, expect } from "../bun-test";
import {
  isWindowsPath,
  nameMatch,
  parseTypedPath,
  rootOf,
  shareRootFor,
  toBrowserPath,
  toNativePath,
  typedFolder,
} from "@/lib/localBrowser";
import { joinPath, mountRootFor, parentPath, pathTrail } from "@/lib/remoteBrowser";

describe("browser paths", () => {
  it("spells Windows drives, shares and POSIX paths the browser's way", () => {
    expect(toBrowserPath("V:\\scott-yang\\data")).toBe("V:/scott-yang/data");
    expect(toBrowserPath("V:\\")).toBe("V:");
    expect(toBrowserPath("V:/data/")).toBe("V:/data");
    expect(toBrowserPath("\\\\nas\\share\\lab\\videos")).toBe("//nas/share/lab/videos");
    expect(toBrowserPath("/home/u/data/")).toBe("/home/u/data");
    expect(toBrowserPath("/")).toBe("/");
  });

  it("gives the OS its own spelling back", () => {
    expect(toNativePath("V:/scott-yang/data/a.mp4")).toBe("V:\\scott-yang\\data\\a.mp4");
    // A bare drive names its root, not the drive's current directory.
    expect(toNativePath("V:")).toBe("V:\\");
    expect(toNativePath("//nas/share/lab/a.mp4")).toBe("\\\\nas\\share\\lab\\a.mp4");
    expect(toNativePath("/home/u/a.mp4")).toBe("/home/u/a.mp4");
    for (const p of ["C:\\a\\b.mp4", "\\\\srv\\sh\\x\\y.mp4", "/mnt/data/v.mp4"]) {
      expect(toNativePath(toBrowserPath(p))).toBe(p);
    }
  });

  it("knows a Windows path from a POSIX one", () => {
    expect(isWindowsPath("C:")).toBe(true);
    expect(isWindowsPath("c:/x")).toBe(true);
    expect(isWindowsPath("\\\\srv\\share")).toBe(true);
    expect(isWindowsPath("/mnt/c:/x")).toBe(false);
    expect(isWindowsPath("clip.mp4")).toBe(false);
  });

  it("finds the root a path lives under", () => {
    expect(rootOf("V:/a/b")).toBe("V:");
    expect(rootOf("V:")).toBe("V:");
    expect(rootOf("//nas/share/lab/x")).toBe("//nas/share");
    expect(rootOf("/home/u")).toBe("/");
  });

  it("works with the browser's own path helpers", () => {
    const mounts = ["C:", "V:", "//nas/share"];
    expect(mountRootFor("V:/a/b", mounts)).toBe("V:");
    expect(mountRootFor("V:", mounts)).toBe("V:");
    expect(mountRootFor("D:/a", mounts)).toBeNull();
    expect(pathTrail("V:/a/b", mounts)).toEqual(["V:", "V:/a", "V:/a/b"]);
    expect(pathTrail("//nas/share/lab/x", mounts)).toEqual([
      "//nas/share",
      "//nas/share/lab",
      "//nas/share/lab/x",
    ]);
    expect(joinPath("V:", "data")).toBe("V:/data");
    expect(parentPath("V:/data")).toBe("V:");
    expect(pathTrail("/home/u", ["/"])).toEqual(["/", "/home", "/home/u"]);
  });
});

describe("nameMatch", () => {
  const wanted = "cam01VI_20220217_6.ccv-q.mp4";

  it("is `same` for the name itself, case aside", () => {
    expect(nameMatch(wanted, wanted)).toBe("same");
    expect(nameMatch("CAM01VI_20220217_6.CCV-Q.MP4", wanted)).toBe("same");
  });

  it("is `same-stem` for the recording in another container", () => {
    expect(nameMatch("cam01VI_20220217_6.ccv-q.avi", wanted)).toBe("same-stem");
    expect(nameMatch("clip.mkv", "clip.mp4")).toBe("same-stem");
  });

  it("is `related` when one name continues the other at a word boundary", () => {
    // The original before it was compressed, and a re-encoded copy.
    expect(nameMatch("cam01VI_20220217_6.mp4", wanted)).toBe("related");
    expect(nameMatch("cam01VI_20220217_6.ccv-q_h264.mp4", wanted)).toBe("related");
    expect(nameMatch("clip.mp4", "clip-proxy.mp4")).toBe("related");
  });

  it("is nothing for another recording", () => {
    expect(nameMatch("cam02VI_20220217_6.ccv-q.mp4", wanted)).toBeNull();
    expect(nameMatch("cam01VI_20220217_60.ccv-q.mp4", wanted)).toBeNull();
    // cam1 is not cam10: the longer name must break at a non-alphanumeric.
    expect(nameMatch("cam10.mp4", "cam1.mp4")).toBeNull();
    expect(nameMatch("a.mp4", "ab.mp4")).toBeNull();
    expect(nameMatch("", wanted)).toBeNull();
  });
});

describe("a folder typed into the path bar", () => {
  it("is read in either spelling, without the quotes of Copy as path", () => {
    expect(parseTypedPath("C:\\lab\\videos\\")).toBe("C:/lab/videos");
    expect(parseTypedPath('"C:\\lab\\my videos"')).toBe("C:/lab/my videos");
    expect(parseTypedPath("  \\\\nas\\share\\run1  ")).toBe("//nas/share/run1");
    expect(parseTypedPath("//nas/share")).toBe("//nas/share");
    expect(parseTypedPath("/home/u/data/")).toBe("/home/u/data");
    expect(parseTypedPath("c:")).toBe("c:");
  });

  it("must be absolute", () => {
    expect(parseTypedPath("videos\\run1")).toBeNull();
    expect(parseTypedPath("~/data")).toBeNull();
    expect(parseTypedPath('""')).toBeNull();
    expect(parseTypedPath("")).toBeNull();
  });

  it("opens a share as a new root, and nothing else", () => {
    expect(shareRootFor("//nas/share/run1/cam")).toBe("//nas/share");
    expect(shareRootFor("//nas/share")).toBe("//nas/share");
    expect(shareRootFor("//nas")).toBeNull();
    expect(shareRootFor("Q:/data")).toBeNull();
    expect(shareRootFor("/etc")).toBeNull();
  });
});

describe("a folder typed into a field", () => {
  it("drops the quotes of Copy as path and takes either separator", () => {
    expect(typedFolder('"C:\\lab\\my videos"')).toBe("C:/lab/my videos");
    expect(typedFolder(" V:\\ ")).toBe("V:");
    expect(typedFolder("//nas/share/x/")).toBe("//nas/share/x");
  });

  it("keeps text that isn't an absolute path, separators turned", () => {
    expect(typedFolder("videos\\run1")).toBe("videos/run1");
    expect(typedFolder('"videos"')).toBe("videos");
  });
});
