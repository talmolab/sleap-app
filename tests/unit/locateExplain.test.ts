/**
 * What the Locate window says about a candidate file and the path change it
 * implies (lib/locateExplain.ts): the evidence and its verdict, the tree of
 * videos under the new place, and where a path that leads nowhere breaks.
 */
import { describe, it, expect } from "../bun-test";
import {
  applySwapToAll,
  evidenceSummary,
  matchEvidence,
  pathChangeBetween,
  sharedFolders,
  splitAtBreak,
  swapTree,
} from "@/lib/locateExplain";

const STORED = "/mnt/vast/lab/rig/2022-02-17/cam1/clip.mp4";
const LOCATED = "V:\\lab\\rig\\2022-02-17\\cam1\\clip.mp4";

describe("pathChangeBetween", () => {
  it("separates what changed from what stayed", () => {
    expect(pathChangeBetween(STORED, LOCATED)).toEqual({
      oldPrefix: "/mnt/vast",
      newPrefix: "V:",
      tail: "lab/rig/2022-02-17/cam1/clip.mp4",
    });
  });

  it("takes a relative stored path as all tail", () => {
    expect(pathChangeBetween("videos\\clip.mp4", "D:\\data\\videos\\clip.mp4")).toEqual({
      oldPrefix: "",
      newPrefix: "D:/data",
      tail: "videos/clip.mp4",
    });
  });

  it("is nothing for a renamed file or the same path", () => {
    expect(pathChangeBetween(STORED, "V:\\lab\\rig\\other.mp4")).toBeNull();
    expect(pathChangeBetween(STORED, STORED)).toBeNull();
  });
});

describe("sharedFolders", () => {
  it("lists the folders two paths end with, in the located file's spelling", () => {
    expect(sharedFolders("/a/Run1/videos/x.mp4", "D:\\b\\run1\\Videos\\x.mp4")).toEqual(["run1", "Videos"]);
    expect(sharedFolders("/a/run1/x.mp4", "D:\\b\\run2\\x.mp4")).toEqual([]);
    expect(sharedFolders("x.mp4", "D:\\x.mp4")).toEqual([]);
  });
});

describe("a path change over the other missing videos", () => {
  const swap = { oldPrefix: "/mnt/vast", newPrefix: "V:" };
  const others = [
    "/mnt/vast/lab/rig/2022-02-17/cam2/clip.mp4",
    "/mnt/vast/lab/rig/2022-02-18/cam1/clip.mp4",
    "/home/someone/elsewhere.mp4",
  ];

  it("says where each lands, and which it doesn't reach", () => {
    expect(applySwapToAll(swap, others)).toEqual([
      { stored: others[0], candidate: "V:/lab/rig/2022-02-17/cam2/clip.mp4" },
      { stored: others[1], candidate: "V:/lab/rig/2022-02-18/cam1/clip.mp4" },
      { stored: others[2], candidate: null },
    ]);
  });

  it("draws them as a tree under the new place, lone folders on one row", () => {
    const tree = swapTree(swap, [STORED, ...others]);
    // lab/rig is one row: nothing else is in either.
    expect(tree.map((n) => n.name)).toEqual(["lab/rig"]);
    const days = tree[0].children;
    expect(days.map((n) => n.name)).toEqual(["2022-02-17", "2022-02-18/cam1"]);
    expect(days[0].children.map((n) => n.name)).toEqual(["cam1", "cam2"]);
    expect(days[0].children[0].children[0]).toEqual({ name: "clip.mp4", children: [], stored: STORED });
    expect(days[1].children[0].stored).toBe(others[1]);
    // The video stored elsewhere is not in it.
    expect(JSON.stringify(tree)).not.toContain("elsewhere");
  });

  it("puts folders before files, numbers in order", () => {
    const tree = swapTree({ oldPrefix: "/d", newPrefix: "E:" }, ["/d/cam10.mp4", "/d/cam2.mp4", "/d/sub/a.mp4"]);
    expect(tree.map((n) => n.name)).toEqual(["sub", "cam2.mp4", "cam10.mp4"]);
  });
});

describe("matchEvidence", () => {
  const expected = { frames: 1100, width: 384, height: 384 };

  it("calls it the same video when the name and what was checked agree", () => {
    const { signals, verdict } = matchEvidence({ stored: STORED, candidate: LOCATED, expected, found: expected });
    expect(verdict).toBe("same");
    expect(signals.map((s) => [s.id, s.tone])).toEqual([
      ["name", "good"],
      ["frames", "good"],
      ["size", "good"],
      ["folders", "good"],
    ]);
    expect(signals[1].text).toBe("1,100 frames, as in the project");
    expect(signals[3].text).toBe("Same last 4 folders (lab/rig/2022-02-17/cam1)");
  });

  it("calls it a different video when its length or size is not the project's, whatever its name", () => {
    const { signals, verdict } = matchEvidence({
      stored: STORED,
      candidate: LOCATED,
      expected,
      found: { frames: 3, width: 384, height: 384 },
    });
    expect(verdict).toBe("different");
    expect(signals.find((s) => s.id === "frames")).toEqual({
      id: "frames",
      tone: "bad",
      text: "3 frames (the project has 1,100)",
    });
  });

  it("is only probable while the video itself hasn't been checked", () => {
    expect(matchEvidence({ stored: STORED, candidate: LOCATED, expected }).verdict).toBe("likely");
    // Nothing stored to compare with either.
    expect(matchEvidence({ stored: STORED, candidate: LOCATED, found: expected }).verdict).toBe("likely");
  });

  it("can't tell for another name with nothing else to go on, but takes a matching video's word", () => {
    const other = "V:\\somewhere\\take3.mp4";
    const bare = matchEvidence({ stored: STORED, candidate: other });
    expect(bare.verdict).toBe("unsure");
    expect(bare.signals[0]).toEqual({ id: "name", tone: "bad", text: "Different name (the project has clip.mp4)" });
    expect(matchEvidence({ stored: STORED, candidate: other, expected, found: expected }).verdict).toBe("likely");
  });

  it("weighs another format by what backs it up", () => {
    const avi = "V:\\lab\\rig\\2022-02-17\\cam1\\clip.avi";
    const backed = matchEvidence({ stored: STORED, candidate: avi });
    expect(backed.signals[0].tone).toBe("neutral");
    expect(backed.verdict).toBe("likely"); // same folders
    expect(matchEvidence({ stored: STORED, candidate: "D:\\x\\clip.avi" }).verdict).toBe("unsure");
  });

  it("counts the other missing videos the same change finds, and a remembered change", () => {
    const { signals } = matchEvidence({
      stored: STORED,
      candidate: LOCATED,
      siblings: { found: 2, total: 3 },
      remembered: { oldPrefix: "/mnt/vast", newPrefix: "V:" },
    });
    expect(signals.find((s) => s.id === "siblings")?.text).toBe("The same path fix finds 2 of 3 other missing videos");
    expect(signals.find((s) => s.id === "remembered")?.tone).toBe("good");
    const none = matchEvidence({ stored: STORED, candidate: LOCATED, siblings: { found: 0, total: 1 } });
    expect(none.signals.find((s) => s.id === "siblings")).toEqual({
      id: "siblings",
      tone: "neutral",
      text: "The same path fix finds none of the 1 other missing video",
    });
    const all = matchEvidence({ stored: STORED, candidate: LOCATED, siblings: { found: 1, total: 1 } });
    expect(all.signals.find((s) => s.id === "siblings")?.text).toBe("The same path fix finds the other missing video");
  });
});

describe("splitAtBreak", () => {
  it("splits a path where it stops existing", () => {
    expect(splitAtBreak("V:\\lab\\rig\\cam1\\clip.mp4", "V:\\lab")).toEqual({
      found: "V:\\lab",
      missing: "\\rig\\cam1\\clip.mp4",
    });
    // Either spelling of the separators, and a trailing one.
    expect(splitAtBreak("V:\\lab\\rig\\clip.mp4", "V:/lab/")).toEqual({ found: "V:\\lab", missing: "\\rig\\clip.mp4" });
    expect(splitAtBreak("/mnt/a/b.mp4", "/mnt")).toEqual({ found: "/mnt", missing: "/a/b.mp4" });
  });

  it("is all missing when nothing of it exists, or the folder isn't on its way", () => {
    expect(splitAtBreak("V:\\lab\\clip.mp4", null)).toEqual({ found: "", missing: "V:\\lab\\clip.mp4" });
    expect(splitAtBreak("V:\\lab\\clip.mp4", "V:\\la")).toEqual({ found: "", missing: "V:\\lab\\clip.mp4" });
  });
});

describe("evidenceSummary", () => {
  const expected = { frames: 1100, width: 384, height: 384 };

  it("says in one sentence what agrees with the project", () => {
    const all = matchEvidence({ stored: STORED, candidate: LOCATED, expected, found: expected }).signals;
    expect(evidenceSummary(all)).toBe("Same name, length, frame size and folder names as in the project.");
    const two = matchEvidence({ stored: STORED, candidate: "D:\\x\\clip.mp4", expected: { frames: 1100 }, found: { frames: 1100 } }).signals;
    expect(evidenceSummary(two)).toBe("Same name and length as in the project.");
  });

  it("leaves out what disagrees, and what has no bearing", () => {
    const signals = matchEvidence({
      stored: STORED,
      candidate: LOCATED,
      expected,
      found: { frames: 3, width: 384, height: 384 },
      siblings: { found: 1, total: 1 },
    }).signals;
    expect(evidenceSummary(signals)).toBe("Same name, frame size and folder names as in the project.");
  });

  it("is nothing when nothing agrees", () => {
    expect(evidenceSummary(matchEvidence({ stored: STORED, candidate: "D:\\x\\take3.mp4" }).signals)).toBeNull();
  });
});
