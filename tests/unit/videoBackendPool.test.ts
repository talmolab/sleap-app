/**
 * Which videos keep an open reader (src/lib/videoBackendPool.ts): the current
 * one and the two most recently viewed others, never one that is being read or
 * that can't be opened again. Issue #658: stepping through 20 videos left 20
 * readers open, each with its decoder, worker and frame cache.
 *
 * Readers are fakes that count `close()`; `open()` goes through the app's real
 * probe-and-assign step, the one every video is opened by. The holds of exports,
 * worker upgrades and scrub proxies are tested through the real code that takes
 * them, in videoBackendPoolWiring.test.ts.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import {
  GrayscaleVideoBackend,
  Labels,
  Video,
  type VideoBackend,
} from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import {
  ensureVideoBackend,
  isVideoDeferred,
  isVideoMissing,
  probeAndAssignBackend,
  videoBackendStats,
  withOpenVideo,
} from "@/lib/resolveVideos";
import {
  RECENT_VIDEOS_KEPT_OPEN,
  closeVideoBackend,
  discardVideo,
  holdVideoBackend,
  noteVideoOpened,
  onVideoBackendClose,
  openVideos,
  videoReaderName,
  videoSource,
  wasVideoOpened,
  type VideoSource,
} from "@/lib/videoBackendPool";
import { applyGrayscaleState, captureGrayscaleState } from "@/lib/videoGrayscale";
import { countUnembeddableVideos } from "@/lib/sleapShare/prepareUpload";

interface FakeBackend {
  closed: number;
  backend: VideoBackend;
}

function fakeBackend(
  getFrame: (idx: number) => Promise<unknown> = async () => ({ frame: true })
): FakeBackend {
  const fake = { closed: 0 } as FakeBackend;
  fake.backend = {
    filename: "clip.mp4",
    shape: [10, 4, 6, 3],
    fps: 25,
    dataset: null,
    getFrame,
    close: () => {
      fake.closed += 1;
    },
  } as unknown as VideoBackend;
  return fake;
}

const pathOf = (video: Video) => ({ kind: "path", path: video.filename as string }) as const;

/** Open `video` the way the app does, on a fake reader it can be reopened from (by default). */
async function open(video: Video, source: VideoSource | null = pathOf(video)): Promise<FakeBackend> {
  const fake = fakeBackend();
  expect(await probeAndAssignBackend(video, async () => fake.backend, "clip.mp4", { source })).toBe(true);
  return fake;
}

const newVideo = (name: string) => new Video({ filename: `/data/${name}.mp4`, openBackend: false });

function newProject(count: number, name = "v"): { labels: Labels; videos: Video[] } {
  const videos = Array.from({ length: count }, (_, i) => newVideo(`${name}${i}`));
  return { labels: new Labels({ videos: [...videos] }), videos };
}

const store = () => useAppStore.getState();

beforeEach(() => {
  // Closes whatever the previous test's project left open.
  store().setLabels(new Labels(), undefined);
  for (const video of openVideos()) closeVideoBackend(video);
});

describe("going through a project's videos", () => {
  it("keeps the current video and the two before it open, through 20 videos", async () => {
    const { labels, videos } = newProject(20);
    store().setLabels(labels, "p.slp");
    const fakes: FakeBackend[] = [];
    for (const video of videos) {
      store().setVideo(video);
      fakes.push(await open(video));
      expect(openVideos().length).toBeLessThanOrEqual(1 + RECENT_VIDEOS_KEPT_OPEN);
    }
    expect(openVideos()).toEqual(videos.slice(-3));
    expect(fakes.map((f) => f.closed)).toEqual([...Array(17).fill(1), 0, 0, 0]);
    expect(videoBackendStats()).toEqual({ open: 3, workers: 0, held: 0 });
  });

  it("a closed video counts as present, remembers where it opens from, and saves as before", async () => {
    const { labels, videos } = newProject(5);
    store().setLabels(labels, "p.slp");
    for (const video of videos) {
      store().setVideo(video);
      await open(video);
    }
    const [closed] = videos;
    expect(closed.backend).toBeNull();
    expect(isVideoMissing(closed)).toBe(false);
    expect(isVideoDeferred(closed)).toBe(true);
    expect(videoSource(closed)).toEqual({ kind: "path", path: "/data/v0.mp4" });
    expect(countUnembeddableVideos(labels, "full")).toBe(0);

    // What a save writes for a video that was never saved comes from its open
    // reader, so it is kept; a path of this computer must not be.
    expect(closed.backendMetadata.shape).toEqual([10, 4, 6, 3]);
    expect(closed.backendMetadata.fps).toBe(25);
    expect("lazyPath" in closed.backendMetadata).toBe(false);
    expect(closed.shape).toEqual([10, 4, 6, 3]);
    expect(closed.fps).toBe(25);
  });

  it("going back to a kept video closes nothing", async () => {
    const { labels, videos } = newProject(3);
    store().setLabels(labels, "p.slp");
    const fakes: FakeBackend[] = [];
    for (const video of videos) {
      store().setVideo(video);
      fakes.push(await open(video));
    }
    for (const i of [0, 2, 1, 0]) store().setVideo(videos[i]);
    expect(fakes.map((f) => f.closed)).toEqual([0, 0, 0]);
  });

  it("videos added one after another don't all stay open", async () => {
    const { labels } = newProject(0);
    store().setLabels(labels, "p.slp");
    const added = Array.from({ length: 8 }, (_, i) => newVideo(`added${i}`));
    for (const video of added) {
      await open(video);
      labels.addVideo(video);
    }
    expect(openVideos().length).toBeLessThanOrEqual(1 + RECENT_VIDEOS_KEPT_OPEN);
    expect(added.every((v) => !isVideoMissing(v))).toBe(true);
  });

  it("only viewing makes a video a recent one: reads of others leave the viewed ones open", async () => {
    const { labels, videos } = newProject(8);
    store().setLabels(labels, "p.slp");
    const viewed: FakeBackend[] = [];
    for (const video of videos.slice(0, 3)) {
      store().setVideo(video);
      viewed.push(await open(video));
    }
    // A job opening and reading the others (clip export, suggestions, ...).
    for (const video of videos.slice(3)) expect((await open(video)).closed).toBe(1);
    expect(viewed.map((f) => f.closed)).toEqual([0, 0, 0]);
    expect(openVideos()).toEqual(videos.slice(0, 3));
  });

  it("a new video stays open until it joins the project, whatever else opens meanwhile", async () => {
    const { labels, videos } = newProject(6);
    store().setLabels(labels, "p.slp");
    await open(videos[0]);
    const added = newVideo("added");
    const fake = await open(added);
    // Background reads of the project's videos, some opening again.
    for (const video of [...videos, ...videos]) await open(video);
    expect(fake.closed).toBe(0);
    labels.addVideo(added);
    store().setVideo(added);
    expect(fake.closed).toBe(0);
  });

  it("many new videos at once don't all wait open", async () => {
    store().setLabels(new Labels(), "p.slp");
    const fakes: FakeBackend[] = [];
    for (let i = 0; i < 10; i++) fakes.push(await open(newVideo(`new${i}`)));
    expect(fakes.filter((f) => f.closed === 0)).toHaveLength(3);
  });

  it("tells listeners before closing, while the reader still answers", async () => {
    const { labels, videos } = newProject(4);
    store().setLabels(labels, "p.slp");
    const seen: [Video, number][] = [];
    const fakes: FakeBackend[] = [];
    const stop = onVideoBackendClose((video) => seen.push([video, fakes[0].closed]));
    for (const video of videos) {
      store().setVideo(video);
      fakes.push(await open(video));
    }
    stop();
    expect(seen).toEqual([[videos[0], 0]]);
  });
});

describe("a video that leaves the project", () => {
  it("is closed whatever its kind, and is not counted as recent any more", async () => {
    const { labels, videos } = newProject(4);
    store().setLabels(labels, "p.slp");
    const fakes: FakeBackend[] = [];
    for (const video of videos) {
      store().setVideo(video);
      fakes.push(await open(video));
    }
    const images = newVideo("images"); // e.g. an image sequence: it can't be reopened
    const sequence = await open(images, null);
    labels.addVideo(images);
    store().setVideo(images);

    for (const video of [videos[3], images]) labels.videos.splice(labels.videos.indexOf(video), 1);
    store().setVideo(videos[2]);
    discardVideo(videos[3]);
    discardVideo(images);
    expect([fakes[3].closed, sequence.closed]).toEqual([1, 1]);
    expect(openVideos()).toEqual([videos[2]]);
  });

  it("is closed even when nothing said so (taken out of the list directly)", async () => {
    const { labels, videos } = newProject(3);
    store().setLabels(labels, "p.slp");
    const fakes: FakeBackend[] = [];
    for (const video of videos) {
      store().setVideo(video);
      fakes.push(await open(video));
    }
    labels.videos.splice(labels.videos.indexOf(videos[0]), 1);
    expect(fakes[0].closed).toBe(0);
    store().setVideo(videos[1]); // the next time the limit is applied
    expect(fakes.map((f) => f.closed)).toEqual([1, 0, 0]);
  });

  it("closes once nothing reads it any more", async () => {
    const { labels, videos } = newProject(1);
    store().setLabels(labels, "p.slp");
    const fake = await open(videos[0], null);
    const release = holdVideoBackend(videos[0]);
    discardVideo(videos[0]);
    expect(fake.closed).toBe(0);
    release();
    expect(fake.closed).toBe(1);
  });
});

describe("what is shown of a closed video", () => {
  it("keeps the reader's name and that it was opened; a never-viewed one has neither", async () => {
    class Mp4Reader {}
    const { labels, videos } = newProject(5);
    store().setLabels(labels, "p.slp");
    for (const video of videos.slice(0, 4)) {
      store().setVideo(video);
      Object.setPrototypeOf((await open(video)).backend, Mp4Reader.prototype);
    }
    expect(videos[0].backend).toBeNull();
    expect(videos.map(videoReaderName)).toEqual([...Array(4).fill("Mp4Reader"), null]);
    expect(videos.map(wasVideoOpened)).toEqual([true, true, true, true, false]);
  });
});

describe("a video in use is not closed", () => {
  /** Open `first`, then view four other videos, so that it is due to be closed. */
  async function moveOn(videos: Video[]): Promise<void> {
    for (const video of videos.slice(1, 5)) {
      store().setVideo(video);
      await open(video);
    }
  }

  it("until its last hold ends", async () => {
    const { labels, videos } = newProject(5);
    store().setLabels(labels, "p.slp");
    const first = await open(videos[0]);
    const releaseA = holdVideoBackend(videos[0]);
    const releaseB = holdVideoBackend(videos[0]);
    await moveOn(videos);
    expect(first.closed).toBe(0);
    expect(videoBackendStats()).toEqual({ open: 4, workers: 0, held: 1 });
    releaseA();
    releaseA(); // a second call doesn't end the other hold
    expect(first.closed).toBe(0);
    releaseB();
    expect(first.closed).toBe(1);
  });

  it("while a pinned read is running", async () => {
    const { labels, videos } = newProject(5);
    store().setLabels(labels, "p.slp");
    const first = await open(videos[0]);
    let finishRead!: (frame: unknown) => void;
    first.backend.getFrame = () => new Promise((r) => (finishRead = r as typeof finishRead));
    const read = withOpenVideo(videos[0], () => videos[0].getFrame(3, { pinned: true }));
    await Promise.resolve();
    await moveOn(videos);
    expect(first.closed).toBe(0);
    finishRead("the frame");
    expect(await read).toBe("the frame" as never);
    expect(first.closed).toBe(1);
  });

  it("while it is being opened and probed", async () => {
    const { labels, videos } = newProject(5);
    store().setLabels(labels, "p.slp");
    let finishProbe!: (frame: unknown) => void;
    const slow = fakeBackend(() => new Promise((r) => (finishProbe = r)));
    const opening = probeAndAssignBackend(videos[0], async () => slow.backend, "clip.mp4", {
      source: pathOf(videos[0]),
    });
    await moveOn(videos);
    expect(slow.closed).toBe(0);
    finishProbe({ frame: true });
    expect(await opening).toBe(true);
  });
});

describe("a video that can't be opened again stays open", () => {
  it("embedded frames and other readers with no source", async () => {
    const { labels, videos } = newProject(6);
    store().setLabels(labels, "p.slp");
    // As the .slp loader opens embedded frames: never through the app's open path.
    const embedded = fakeBackend();
    videos[0].backend = embedded.backend;
    // As an image sequence or a TIFF stack opens: through it, with no source.
    const images = await open(videos[1], null);
    for (const video of videos.slice(2)) {
      store().setVideo(video);
      await open(video);
    }
    expect(embedded.closed).toBe(0);
    expect(images.closed).toBe(0);
    expect(videos[0].backend).toBe(embedded.backend);
  });
});

describe("another project replaces the open one", () => {
  it("closes every reader of the old project, embedded ones included", async () => {
    const { labels, videos } = newProject(3, "old");
    store().setLabels(labels, "old.slp");
    const fakes = [];
    for (const video of videos.slice(0, 2)) {
      store().setVideo(video);
      fakes.push(await open(video));
    }
    const embedded = fakeBackend();
    videos[2].backend = embedded.backend;
    const next = newProject(1, "new");
    const kept = await open(next.videos[0]);

    store().setLabels(next.labels, "new.slp");
    expect([...fakes, embedded].map((f) => f.closed)).toEqual([1, 1, 1]);
    expect(videos.every((v) => v.backend === null)).toBe(true);
    expect(kept.closed).toBe(0);
    expect(openVideos()).toEqual(next.videos);
  });

  it("a held one closes when its read ends, and an unfinished open right after", async () => {
    const { labels, videos } = newProject(2, "old");
    store().setLabels(labels, "old.slp");
    const read = await open(videos[0]);
    const release = holdVideoBackend(videos[0]);
    let finishProbe!: (frame: unknown) => void;
    const slow = fakeBackend(() => new Promise((r) => (finishProbe = r)));
    const opening = probeAndAssignBackend(videos[1], async () => slow.backend, "clip.mp4");
    await Promise.resolve();

    store().setLabels(new Labels(), undefined);
    expect([read.closed, slow.closed]).toEqual([0, 0]);
    release();
    expect(read.closed).toBe(1);
    await Promise.resolve();
    finishProbe({ frame: true });
    await opening;
    expect(slow.closed).toBe(1);
    expect(videos[1].backend).toBeNull();
  });

  it("leaves alone what the new project goes on using", async () => {
    const { labels, videos } = newProject(2);
    store().setLabels(labels, "p.slp");
    const sameVideo = await open(videos[0]);
    store().setVideo(videos[1]);
    const sameReader = await open(videos[1]);
    // A restored draft renders from the original's readers (draftRestore.ts).
    const grafted = newVideo("draft");
    grafted.backend = videos[1].backend;
    store().setLabels(new Labels({ videos: [videos[0], grafted] }), "draft.slp");
    expect([sameVideo.closed, sameReader.closed]).toEqual([0, 0]);
  });
});

describe("opening and reopening", () => {
  it("a failed probe closes the reader, and the video then counts as missing", async () => {
    const video = newVideo("broken");
    const broken = fakeBackend(async () => null);
    const ok = await probeAndAssignBackend(video, async () => broken.backend, "broken.mp4", {
      silent: true,
      source: pathOf(video),
    });
    expect(ok).toBe(false);
    expect(broken.closed).toBe(1);
    expect(video.backend).toBeNull();
    expect(isVideoMissing(video)).toBe(true);
  });

  it("a video relinked while open doesn't leave its first reader behind", async () => {
    const video = newVideo("relinked");
    const before = await open(video);
    const after = await open(video);
    expect([before.closed, after.closed]).toEqual([1, 0]);
    expect(video.backend).toBe(after.backend);
  });

  it("two callers asking for a closed video share one open", async () => {
    const video = newVideo("gone"); // no such file: the open fails, once
    noteVideoOpened(video, { kind: "path", path: "/data/gone.mp4" });
    expect(isVideoMissing(video)).toBe(false);
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const results = await Promise.all([ensureVideoBackend(video), ensureVideoBackend(video)]);
      expect(results).toEqual([false, false]);
    } finally {
      console.error = original;
    }
    expect(errors).toHaveLength(1);
    expect(isVideoMissing(video)).toBe(true);
  });

  it("undoing a grayscale change made while a video was closed restores how it opens", () => {
    const video = newVideo("gray");
    video.backendMetadata = { grayscale: true };
    const before = captureGrayscaleState(video); // closed
    const fake = fakeBackend();
    video.backend = GrayscaleVideoBackend.wrap({ inner: fake.backend, grayscale: false });
    applyGrayscaleState(before);
    expect(video.backend).toBeInstanceOf(GrayscaleVideoBackend);
    expect((video.backend as unknown as GrayscaleVideoBackend).grayscale).toBe(true);
  });
});
