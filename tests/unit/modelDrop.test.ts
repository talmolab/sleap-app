import { describe, it, expect } from "../bun-test";
import { addUniquePaths, modelDirsFromPaths, parentDir, pathFromDroppedText } from "@/lib/modelDrop";

describe("parentDir", () => {
  it("handles POSIX, Windows and roots", () => {
    expect(parentDir("/data/models/centroid/best.ckpt")).toBe("/data/models/centroid");
    expect(parentDir("C:\\models\\ci\\training_config.yaml")).toBe("C:\\models\\ci");
    expect(parentDir("C:\\best.ckpt")).toBe("C:\\");
    expect(parentDir("/best.ckpt")).toBe("/");
  });
});

describe("modelDirsFromPaths", () => {
  const dirs = new Set(["/m/centroid", "/m/ci"]);
  const isDir = async (p: string) => dirs.has(p);

  it("keeps folders, maps files to their folder, and drops repeats", async () => {
    expect(
      await modelDirsFromPaths(
        ["/m/centroid/", "/m/ci/best.ckpt", "/m/ci/training_config.yaml", "/m/ci"],
        isDir,
      ),
    ).toEqual(["/m/centroid", "/m/ci"]);
  });

  it("takes a path it can't check as a folder, like the folder picker", async () => {
    const failing = async () => {
      throw new Error("forbidden path");
    };
    expect(await modelDirsFromPaths(["/elsewhere/model_dir"], failing)).toEqual(["/elsewhere/model_dir"]);
  });
});

describe("pathFromDroppedText", () => {
  it("accepts one absolute path, quoted or as a file URL", () => {
    expect(pathFromDroppedText("  /home/me/models/ci  ")).toBe("/home/me/models/ci");
    expect(pathFromDroppedText("'/data/my models/ci'")).toBe("/data/my models/ci");
    expect(pathFromDroppedText("~/models/ci")).toBe("~/models/ci");
    expect(pathFromDroppedText("D:\\models\\ci")).toBe("D:\\models\\ci");
    expect(pathFromDroppedText("file:///data/my%20models/ci")).toBe("/data/my models/ci");
  });

  it("rejects anything else", () => {
    expect(pathFromDroppedText("")).toBeNull();
    expect(pathFromDroppedText("models/ci")).toBeNull();
    expect(pathFromDroppedText("/a\n/b")).toBeNull();
    expect(pathFromDroppedText("https://example.com/x")).toBeNull();
  });
});

describe("addUniquePaths", () => {
  it("appends only new paths", () => {
    expect(addUniquePaths(["/a"], ["/a", "/b", "/b"])).toEqual(["/a", "/b"]);
  });
});
