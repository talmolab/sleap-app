/**
 * The limit on open videos (src/lib/videoBackendPool.ts) through the code that
 * opens, holds and reopens videos in the desktop app (src/lib/resolveVideos.ts):
 * the worker-decode upgrade, the scrub-proxy build, a batch job's reads, and a
 * reopen that fails. Only the decoders and the desktop bridge are faked, so a
 * hold dropped anywhere in between fails here.
 *
 * Needs `--isolate` (as `bun run test` passes): the fakes don't reach modules
 * that an earlier test file in the same process already loaded.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import type { VideoBackend } from "@talmolab/sleap-io.js";

const io = await import("@talmolab/sleap-io.js");

/** Every reader made, in order. */
const readers: FakeReader[] = [];
const openReaders = () => readers.filter((r) => !r.closed);
/** Paths whose next opens fail, and how many times. */
const failing = new Map<string, number>();
/** Paths that don't exist any more. */
const gone = new Set<string>();

class FakeReader {
  closed = false;
  shape = [10, 4, 6, 3];
  fps = 25;
  dataset = null;
  reads: number[] = [];
  constructor(public filename: string) {
    readers.push(this);
  }
  async getFrame(idx: number) {
    // A closed worker reader never answers; failing is kinder to a test.
    if (this.closed) throw new Error(`read of closed ${this.filename}`);
    this.reads.push(idx);
    return { from: this.filename, idx };
  }
  close() {
    this.closed = true;
  }
}
class FakeMp4 extends FakeReader {
  constructor(_source: unknown, opts: { filename: string }) {
    const left = failing.get(opts.filename) ?? 0;
    if (left > 0) {
      failing.set(opts.filename, left - 1);
      throw new Error("the decoder ran out of memory");
    }
    super(opts.filename);
  }
  async getParseResult() {
    return { fileSize: 1000 };
  }
}
/** Makes readying an open video for a job throw. */
let upgradeFails = false;
/** Resolves the worker's start; null starts it at once. */
let workerStart: Promise<void> | null = null;
let workerStarting: (() => void) | null = null;
class FakeWorker extends FakeReader {
  static async create({ filename }: { filename: string }) {
    workerStarting?.();
    await workerStart;
    return new FakeWorker(filename);
  }
}
vi.mock("@talmolab/sleap-io.js", () => ({
  ...io,
  Mp4BoxVideoBackend: FakeMp4,
  WorkerMp4BoxBackend: FakeWorker,
  isWorkerDecodeAvailable: () => {
    if (upgradeFails) throw new Error("no platform");
    return true;
  },
}));
const platform = await import("@/platform/index");
vi.mock("@/platform/index", () => ({
  ...platform,
  getPlatform: async () => ({ isTauri: true, exists: async (p: string) => !gone.has(p) }),
}));
vi.mock("@/lib/nativeRange", () => ({ fileSize: async () => 1000, readRange: async () => new Uint8Array() }));
const upgrade = await import("@/lib/workerDecodeUpgrade");
vi.mock("@/lib/workerDecodeUpgrade", () => ({
  ...upgrade,
  buildTauriByteSourceDescriptor: async () => ({ size: 1000 }),
}));
/** The scrub-proxy build in progress. */
type ProxyBuild = { promise: Promise<ProxyResult>; resolve: (r: ProxyResult) => void };
type ProxyResult = { path: string; isProxy: boolean };
let proxyBuild: ProxyBuild | null = null;
let proxyStarted: (() => void) | null = null;
await import("@/lib/transcode/transcodeVideo"); // first: scrubProxy and it import each other
const scrubProxy = await import("@/lib/transcode/scrubProxy");
vi.mock("@/lib/transcode/scrubProxy", () => ({
  ...scrubProxy,
  ensureScrubProxyPath: async (path: string, _deps: unknown, opts: { cacheOnly?: boolean }) => {
    if (opts.cacheOnly) return { path, isProxy: false };
    proxyStarted?.();
    return proxyBuild!.promise;
  },
}));
const proxyPolicy = await import("@/lib/transcode/proxyPolicy");
vi.mock("@/lib/transcode/proxyPolicy", () => ({ ...proxyPolicy, shouldBuildScrubProxy: () => proxyBuild !== null }));
vi.mock("@/lib/transcode/transcodeDepsTauri", () => ({
  createTauriTranscodeDeps: () => ({ stat: async () => ({ size: 1, mtimeMs: 1 }) }),
}));

const { Labels, Video } = io;
const { useAppStore } = await import("@/stores/appStore");
const {
  VideoReopenError,
  ensureVideoBackend,
  frameReadFailure,
  isVideoDeferred,
  isVideoMissing,
  prepareVideosForFrameReads,
  scheduleWorkerDecodeUpgrade,
  videoIssue,
  withOpenVideo,
} = await import("@/lib/resolveVideos");
const { REOPEN_RETRY_MS, hasReopenFailed, openVideos, reopenWaitMs, wasVideoOpened } = await import(
  "@/lib/videoBackendPool"
);

type V = InstanceType<typeof Video>;
const store = () => useAppStore.getState();
const pathOf = (video: V) => video.filename as string;
const readerOf = (video: V) => video.backend as unknown as FakeReader;

/** A project of located videos, none opened yet, as a desktop open leaves them. */
function openProject(count: number): V[] {
  const videos = Array.from({ length: count }, (_, i) => {
    const filename = `/data/v${i}.mp4`;
    const video = new Video({ filename, openBackend: false });
    video.backendMetadata = { lazyPath: filename };
    return video;
  });
  store().setLabels(new Labels({ videos: [...videos] }), "p.slp");
  return videos;
}

/** Show `video`, as the viewer does, and let its worker upgrade finish. */
async function view(video: V): Promise<void> {
  store().setVideo(video);
  expect(await ensureVideoBackend(video)).toBe(true);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  upgradeFails = false;
  workerStart = null;
  workerStarting = null;
  proxyBuild = null;
  proxyStarted = null;
  failing.clear();
  gone.clear();
  useAppStore.setState({ scrubProxyEnabled: false });
  store().setLabels(new Labels(), undefined);
  expect(openReaders()).toEqual([]); // the last project's are all closed
  readers.length = 0;
});

describe("viewing videos one after another (desktop)", () => {
  it("keeps three worker readers, closes the rest, and opens a closed one again", async () => {
    const videos = openProject(20);
    for (const video of videos) await view(video);
    expect(openVideos()).toEqual(videos.slice(-3));
    expect(openReaders().map((r) => r.constructor)).toEqual([FakeWorker, FakeWorker, FakeWorker] as never);

    await view(videos[0]);
    expect(await videos[0].getFrame(4)).toEqual({ from: "v0.mp4", idx: 4 } as never);
    expect(openReaders()).toHaveLength(3);
  });

  it("a video left during its worker upgrade closes when the upgrade ends, not before", async () => {
    const videos = openProject(5);
    const start = Promise.withResolvers<void>();
    const starting = Promise.withResolvers<void>();
    workerStart = start.promise;
    workerStarting = starting.resolve;
    store().setVideo(videos[0]);
    await ensureVideoBackend(videos[0]); // schedules the upgrade
    await starting.promise;
    const first = readerOf(videos[0]);
    for (const video of videos.slice(1)) {
      store().setVideo(video);
      await ensureVideoBackend(video);
    }
    expect(first.closed).toBe(false);
    start.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(first.closed).toBe(true);
    expect(openReaders()).toHaveLength(3);
  });

  it("a video left during its scrub-proxy build closes when the build ends, not before", async () => {
    useAppStore.setState({ scrubProxyEnabled: true });
    proxyBuild = Promise.withResolvers();
    const started = Promise.withResolvers<void>();
    proxyStarted = started.resolve;
    const videos = openProject(5);
    const build = proxyBuild;
    store().setVideo(videos[0]);
    await ensureVideoBackend(videos[0]); // schedules the build
    await started.promise;
    proxyBuild = null; // the others are not worth a proxy
    for (const video of videos.slice(1)) await view(video);
    expect(readerOf(videos[0]).closed).toBe(false);
    const first = readerOf(videos[0]);
    build.resolve({ path: "/cache/p.mp4", isProxy: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(first.closed).toBe(true);
    expect(openReaders()).toHaveLength(3);
  });
});

describe("a batch job over many videos", () => {
  it("keeps every video open until it is over, then only the ones that were viewed", async () => {
    const videos = openProject(8);
    for (const video of videos.slice(0, 3)) await view(video); // A, B, C
    const viewed = videos.slice(0, 3).map(readerOf);

    const release = await prepareVideosForFrameReads(videos);
    expect(openReaders()).toHaveLength(8);
    for (const video of videos) {
      expect(await video.getFrame(2, { pinned: true })).toEqual({ from: pathOf(video).split("/").pop(), idx: 2 } as never);
    }
    // Viewing others meanwhile closes none of them.
    for (const video of [videos[5], videos[6], videos[0], videos[1], videos[2]]) await view(video);
    expect(openReaders()).toHaveLength(8);

    release();
    expect(openVideos()).toEqual(videos.slice(0, 3));
    expect(viewed.every((r) => !r.closed)).toBe(true);
    expect(openReaders()).toHaveLength(3);
  });

  it("leaves out a video that doesn't open", async () => {
    const videos = openProject(5);
    await view(videos[0]);
    failing.set("v3.mp4", 99);
    const release = await prepareVideosForFrameReads(videos);
    expect(videos.map((v) => v.backend !== null)).toEqual([true, true, true, false, true]);
    release();
    expect(openVideos()).toEqual([videos[0]]);
  });

  it("lets go of its videos when getting them ready fails", async () => {
    const videos = openProject(5);
    await view(videos[0]);
    upgradeFails = true;
    await expect(prepareVideosForFrameReads(videos)).rejects.toThrow("no platform");
    expect(openVideos()).toEqual([videos[0]]);
  });
});

describe("a video that doesn't open again", () => {
  /** View five videos, so the first is closed. */
  async function closedFirst(): Promise<V> {
    const videos = openProject(5);
    for (const video of videos) await view(video);
    expect(videos[0].backend).toBeNull();
    return videos[0];
  }

  /** How many times v0.mp4 was tried, counting what is left of `failing`. */
  const attempts = (given: number) => given - (failing.get("v0.mp4") ?? 0);

  it("is not missing, and is not tried again for every frame asked for", async () => {
    const video = await closedFirst();
    failing.set("v0.mp4", 100);
    store().setVideo(video);
    for (let frame = 0; frame < 50; frame++) expect(await ensureVideoBackend(video)).toBe(false);
    expect(attempts(100)).toBe(1);
    expect(isVideoMissing(video)).toBe(false);
    expect(isVideoDeferred(video)).toBe(true); // what makes the viewer say so
    expect(video.backendError?.message).toContain("out of memory");
    expect(reopenWaitMs(video)).toBeGreaterThan(0);
  });

  it("a frame asked for while it is being opened waits to hear whether it did", async () => {
    const video = await closedFirst();
    store().setVideo(video);
    const probing = Promise.withResolvers<void>();
    const result = Promise.withResolvers<never>();
    const getFrame = FakeMp4.prototype.getFrame;
    FakeMp4.prototype.getFrame = () => {
      probing.resolve();
      return result.promise;
    };
    try {
      const first = ensureVideoBackend(video);
      await probing.promise;
      expect(video.backend).not.toBeNull(); // there, but not known to work
      const second = ensureVideoBackend(video);
      result.reject(new Error("the disk did not answer"));
      expect(await Promise.all([first, second])).toEqual([false, false]);
    } finally {
      FakeMp4.prototype.getFrame = getFrame;
    }
  });

  it("is tried again once the wait is over, and works", async () => {
    const video = await closedFirst();
    failing.set("v0.mp4", 1);
    store().setVideo(video);
    expect(await ensureVideoBackend(video)).toBe(false);
    const now = performance.now.bind(performance);
    performance.now = () => now() + REOPEN_RETRY_MS;
    try {
      expect(await ensureVideoBackend(video)).toBe(true);
    } finally {
      performance.now = now;
    }
    expect(await video.getFrame(1)).toEqual({ from: "v0.mp4", idx: 1 } as never);
    expect(video.backendError).toBeNull();
    expect(hasReopenFailed(video)).toBe(false);
  });

  it("is tried at once when the user selects it again, and by a job", async () => {
    const video = await closedFirst();
    const [, other] = store().labels!.videos as V[];
    failing.set("v0.mp4", 2);
    store().setVideo(video);
    expect(await ensureVideoBackend(video)).toBe(false);
    store().setVideo(other);
    store().setVideo(video);
    expect(await ensureVideoBackend(video)).toBe(false);
    expect(attempts(2)).toBe(2);
    const release = await prepareVideosForFrameReads([video]);
    expect(video.backend).not.toBeNull();
    release();
  });

  it("shows as not found while its file is gone, and comes back with it", async () => {
    const video = await closedFirst();
    failing.set("v0.mp4", 1);
    gone.add("/data/v0.mp4"); // as a mount that is reconnecting answers
    store().setVideo(video);
    expect(await ensureVideoBackend(video)).toBe(false);
    expect(isVideoMissing(video)).toBe(true);
    expect(videoIssue(video)).toBe("missing");

    gone.clear();
    expect(await ensureVideoBackend(video, { retryNow: true })).toBe(true);
    expect(isVideoMissing(video)).toBe(false);
  });
});

it("the viewer says why a video didn't open again, and what to do", () => {
  expect(frameReadFailure(new VideoReopenError("the disk did not answer."))).toEqual({
    title: "This video couldn't be opened again",
    detail: "The disk did not answer. Go to another frame to try again.",
  });
});

it("gives no reason when there is none, rather than repeat the title", () => {
  expect(frameReadFailure(new VideoReopenError()).detail).toBe("Go to another frame to try again.");
});

describe("a read of one video (withOpenVideo)", () => {
  it("opens a closed video again, but not one that was never viewed", async () => {
    const videos = openProject(6);
    for (const video of videos.slice(0, 5)) await view(video);
    const read = (video: V) => withOpenVideo(video, async () => video.getFrame(7));
    expect(await read(videos[0])).toEqual({ from: "v0.mp4", idx: 7 } as never);
    expect(videos[0].backend).toBeNull(); // and closed again: nobody is viewing it
    expect(await read(videos[5])).toBeNull();
    expect(wasVideoOpened(videos[5])).toBe(false);
  });

  it("is not closed under the read", async () => {
    const videos = openProject(6);
    for (const video of videos.slice(0, 5)) await view(video);
    const done = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<FakeReader>();
    const read = withOpenVideo(videos[0], async () => {
      reading.resolve(readerOf(videos[0]));
      await done.promise;
      return videos[0].getFrame(3);
    });
    const reader = await reading.promise;
    for (const video of videos.slice(1, 4)) await view(video);
    expect(reader.closed).toBe(false);
    done.resolve();
    expect(await read).toEqual({ from: "v0.mp4", idx: 3 } as never);
    expect(reader.closed).toBe(true);
  });
});

it("the upgrade reports a video with nothing to upgrade", async () => {
  const [video] = openProject(1);
  expect(await scheduleWorkerDecodeUpgrade(video, pathOf(video))).toBe("skipped");
  expect(video.backend as VideoBackend | null).toBeNull();
});
