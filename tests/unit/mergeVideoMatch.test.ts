import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Instance, LabeledFrame, Labels, Skeleton, Video, loadSlp } from "@talmolab/sleap-io.js";
import { mergeIntoProjectMatchers } from "@/lib/mergeVideoMatch";

// Merge into Project must put each incoming frame on the project video it
// belongs to, even when two project videos share a filename.

const skeleton = () => new Skeleton({ nodes: ["a", "b"], name: "s" });
const video = (filename: string) => new Video({ filename, openBackend: false });

function project(...paths: string[]): Labels {
  return new Labels({ skeletons: [skeleton()], videos: paths.map(video), labeledFrames: [] });
}

/** Another file with one labeled frame (frame 7) on a video at `path`. */
function donor(path: string): Labels {
  const sk = skeleton();
  const v = video(path);
  const inst = Instance.fromArray([[1, 2], [3, 4]], sk);
  return new Labels({
    skeletons: [sk],
    videos: [v],
    labeledFrames: [new LabeledFrame({ video: v, frameIdx: 7, instances: [inst] })],
  });
}

async function mergedOnto(base: Labels, other: Labels): Promise<string[]> {
  await base.merge(other, { ...mergeIntoProjectMatchers(), frame: "auto" });
  return base.labeledFrames.map((lf) => lf.video.filename as string);
}

describe("Merge into Project video matching", () => {
  it("puts labels on the right one of two same-named videos", async () => {
    const base = project("/data/session1/cam.mp4", "/data/session2/cam.mp4");
    expect(await mergedOnto(base, donor("/data/session2/cam.mp4"))).toEqual(["/data/session2/cam.mp4"]);
    expect(base.videos).toHaveLength(2);
  });

  it("tells same-named videos apart by folder when the whole tree moved", async () => {
    const base = project("/data/session1/cam.mp4", "/data/session2/cam.mp4");
    expect(await mergedOnto(base, donor("/mnt/lab/session2/cam.mp4"))).toEqual(["/data/session2/cam.mp4"]);
  });

  it("still matches a moved video by filename when only one project video has it", async () => {
    const base = project("/data/a.mp4", "/data/b.mp4");
    expect(await mergedOnto(base, donor("/elsewhere/b.mp4"))).toEqual(["/data/b.mp4"]);
    expect(base.videos).toHaveLength(2);
  });

  it("the merge preview (Labels.match) pairs videos the same way as the merge", async () => {
    const base = project("/data/session1/cam.mp4", "/data/session2/cam.mp4");
    const other = donor("/data/session2/cam.mp4");
    const match = await base.match(other, mergeIntoProjectMatchers());
    expect(match.videoMap.get(other.videos[0])).toBe(base.videos[1]);
  });

  it("adds the video instead of guessing when the filename is ambiguous", async () => {
    const base = project("/data/session1/cam.mp4", "/data/session2/cam.mp4");
    expect(await mergedOnto(base, donor("/other/cam.mp4"))).toEqual(["/other/cam.mp4"]);
    expect(base.videos).toHaveLength(3);
  });

  it("matches a .pkg.slp's embedded video to the project video it came from", async () => {
    const pkg = await loadSlp(
      new Uint8Array(readFileSync(join(import.meta.dir, "../fixtures/embedded_source.pkg.slp"))),
      { openVideos: false },
    );
    const base = project("/proj/videos/original.mp4");
    const match = await base.match(pkg, mergeIntoProjectMatchers());
    expect(match.videoMap.get(pkg.videos[0])).toBe(base.videos[0]);
  });
});
