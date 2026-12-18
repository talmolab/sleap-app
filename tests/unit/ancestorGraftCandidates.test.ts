/**
 * `ancestorGraftCandidates`: where a stored absolute path may be once the
 * labels file is opened from another machine or mount, found by re-rooting it
 * above the labels file. The case that started it: predictions written on a
 * cluster (`/mnt/vast/...`) and opened from the same storage mounted as a
 * Windows drive, with the videos in a sibling subtree of the labels.
 */
import { describe, it, expect } from "../bun-test";
import { ancestorGraftCandidates, candidateFolders } from "@/lib/pathCandidates";
import { Video } from "@talmolab/sleap-io.js";
import { getVideoPathCandidates, locateDialogStart } from "@/lib/resolveVideos";

const STORED =
  "/mnt/vast/scott-yang/data/Monsees_et_al_2022_Nat_Meth/videos/cam01VI_20220217_0.ccv-q.mp4";
const LABELS_DIR =
  "V:\\scott-yang\\handoff\\2026-12-16-map\\r8_predictions\\Monsees_et_al_2022_Nat_Meth\\videos";
const ACTUAL =
  "V:\\scott-yang\\data\\Monsees_et_al_2022_Nat_Meth\\videos\\cam01VI_20220217_0.ccv-q.mp4";

describe("ancestorGraftCandidates", () => {
  it("finds a video in a sibling subtree of a mounted share", () => {
    const candidates = ancestorGraftCandidates(STORED, LABELS_DIR);
    expect(candidates).toContain(ACTUAL);
    // Among the first tried: only the labels' own folder ranks above it (it
    // shares two folder names with the stored path, the share one).
    expect(candidates.indexOf(ACTUAL)).toBeLessThanOrEqual(1);
    expect(candidates[0]).toBe(`${LABELS_DIR}\\cam01VI_20220217_0.ccv-q.mp4`);
  });

  it("reaches the drive root however deep the labels file is", () => {
    const deep = "V:\\a\\b\\c\\d\\e\\f\\g\\h\\i\\j\\k\\l";
    const candidates = ancestorGraftCandidates("/mnt/vast/lab/videos/x.mp4", deep);
    expect(candidates).toContain("V:\\lab\\videos\\x.mp4");
    expect(candidates).toContain("V:\\vast\\lab\\videos\\x.mp4");
  });

  it("keeps POSIX and UNC roots intact", () => {
    expect(ancestorGraftCandidates("/home/u/proj/raw/a.jpg", "/data/proj/labels")).toContain(
      "/data/proj/raw/a.jpg",
    );
    const unc = ancestorGraftCandidates("C:\\data\\exp\\v.mp4", "\\\\nas\\share\\lab\\exp\\out");
    expect(unc[0]).toBe("\\\\nas\\share\\lab\\exp\\v.mp4");
    // Never above the share: \\nas alone is not a folder.
    expect(unc.every((c) => c.startsWith("\\\\nas\\share\\"))).toBe(true);
  });

  it("matches folder names without regard to case on Windows only", () => {
    const win = ancestorGraftCandidates("/mnt/Lab/data/v.mp4", "D:\\lab\\out");
    expect(win[0]).toBe("D:\\lab\\data\\v.mp4");
    const posix = ancestorGraftCandidates("/mnt/Lab/data/v.mp4", "/srv/lab/out");
    // "Lab" is not "lab" there: no anchored candidate, only near grafts.
    expect(posix[0]).toBe("/srv/lab/out/v.mp4");
  });

  it("never offers the bare file name in a parent folder", () => {
    // A same-named file one folder up is likely another recording.
    const candidates = ancestorGraftCandidates("/rec/sessA/cam1.mp4", "/proj/sessB/labels");
    expect(candidates).toContain("/proj/sessB/labels/cam1.mp4");
    expect(candidates).not.toContain("/proj/sessB/cam1.mp4");
    expect(candidates).not.toContain("/proj/cam1.mp4");
    // With its folder it is the same recording, moved.
    expect(candidates).toContain("/proj/sessB/sessA/cam1.mp4");
    expect(candidates).toContain("/proj/sessA/cam1.mp4");
  });

  it("stays bounded and free of repeats", () => {
    const candidates = ancestorGraftCandidates(
      "/a/b/c/d/e/f/g/h/i/j/k/l/m/n/v.mp4",
      "/p/q/r/s/t/u/v/w/x/y/z",
    );
    expect(new Set(candidates).size).toBe(candidates.length);
    expect(candidates.length).toBeLessThanOrEqual(48);
  });

  it("has nothing to offer for an empty path", () => {
    expect(ancestorGraftCandidates("", "/data")).toEqual([]);
  });
});

describe("getVideoPathCandidates with a re-rooted absolute path", () => {
  it("tries the stored path first, then the re-rooted ones", () => {
    const video = new Video({ filename: STORED });
    const candidates = getVideoPathCandidates(video, `${LABELS_DIR}\\cam01.slp`);
    expect(candidates[0]).toBe(STORED);
    expect(candidates).toContain(ACTUAL);
    expect(candidates.indexOf(ACTUAL)).toBeLessThanOrEqual(2);
    expect(new Set(candidates).size).toBe(candidates.length);
  });
});

describe("candidateFolders", () => {
  it("lists each candidate's folder once, in order", () => {
    expect(candidateFolders(["/a/b/v.mp4", "/a/v.mp4", "/a/b/w.mp4", "v.mp4"])).toEqual([
      "/a/b",
      "/a",
    ]);
  });
});

describe("locateDialogStart", () => {
  const video = new Video({ filename: STORED });
  const project = `${LABELS_DIR}\\cam01.slp`;
  const existing = (dirs: string[]) => async (p: string) => dirs.includes(p);

  it("opens where a remembered path change puts the file, name filled in", async () => {
    const start = await locateDialogStart(
      video,
      existing(["V:/scott-yang/data/Monsees_et_al_2022_Nat_Meth/videos"]),
      project,
      [{ oldPrefix: "/mnt/vast", newPrefix: "V:" }],
      null,
    );
    expect(start).toBe(
      "V:/scott-yang/data/Monsees_et_al_2022_Nat_Meth/videos/cam01VI_20220217_0.ccv-q.mp4",
    );
  });

  it("falls back to as much of that location as exists", async () => {
    const start = await locateDialogStart(
      video,
      existing(["V:/scott-yang/data"]),
      project,
      [{ oldPrefix: "/mnt/vast", newPrefix: "V:" }],
      null,
    );
    expect(start).toBe("V:/scott-yang/data/cam01VI_20220217_0.ccv-q.mp4");
  });

  it("then the folder of the last located video", async () => {
    const start = await locateDialogStart(video, existing(["D:\\videos"]), project, [], "D:\\videos");
    expect(start).toBe("D:\\videos\\cam01VI_20220217_0.ccv-q.mp4");
  });

  it("then a re-rooted folder that exists, before the project's own", async () => {
    const reRooted = "V:\\scott-yang\\data\\Monsees_et_al_2022_Nat_Meth\\videos";
    const start = await locateDialogStart(video, existing([reRooted, LABELS_DIR]), project, [], null);
    expect(start).toBe(`${reRooted}\\cam01VI_20220217_0.ccv-q.mp4`);
  });

  it("and last the project's folder", async () => {
    const start = await locateDialogStart(video, existing([LABELS_DIR]), project, [], null);
    expect(start).toBe(`${LABELS_DIR}\\cam01VI_20220217_0.ccv-q.mp4`);
  });

  it("is undefined with nothing to go on", async () => {
    expect(await locateDialogStart(video, async () => false, null, [], null)).toBeUndefined();
  });
});
