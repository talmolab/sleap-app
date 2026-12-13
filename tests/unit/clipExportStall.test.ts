/**
 * Export Clips must never hang: a step that never settles (WebKit's H.264
 * encoder in "quality" mode stops after four frames without an error), a frame
 * read that never returns (a lost network share), or a Cancel click during
 * any of them. Before the fix the loop awaited such a promise forever, checked
 * the abort signal only between frames, and the dialog sat at its last percent.
 */
import { describe, it, expect } from "../bun-test";
import { Instance, LabeledFrame, Labels, Skeleton, Track, Video } from "@talmolab/sleap-io.js";
import {
  awaitClipStep,
  clipEncoderLatencyMode,
  describeClipExportPhase,
  runClipExport,
  runClipExportBatch,
  ClipExportCancelled,
  ClipExportStalled,
  type ClipConfig,
  type ClipDrawContext,
  type ClipEncoder,
  type ClipExportPhase,
  type FrameRange,
} from "@/lib/videoExport";
import { renderTrails } from "@/canvas/TrailRenderer";

const never = <T>() => new Promise<T>(() => {});
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function fakeCtx(): ClipDrawContext {
  return {
    fillStyle: "",
    fillRect() {},
    drawImage() {},
    setTransform() {},
  } as unknown as ClipDrawContext;
}

/** An encoder whose `addFrame` never settles from frame `stallAt` on, like WebKit's. */
function stallingEncoder(stallAt: number): ClipEncoder & { events: string[] } {
  const events: string[] = [];
  let n = 0;
  return {
    events,
    async start() {
      events.push("start");
    },
    addFrame() {
      events.push("add");
      return n++ < stallAt ? Promise.resolve() : never<void>();
    },
    async finalize() {
      events.push("finalize");
      return new Uint8Array([1]);
    },
    async cancel() {
      events.push("cancel");
    },
  };
}

function params(count: number) {
  return {
    range: { start: 0, end: count - 1, count } as FrameRange,
    fps: 30,
    scale: 1,
    sourceWidth: 10,
    sourceHeight: 10,
    output: { width: 10, height: 10 },
    renderOptions: {
      markerSize: 4,
      nodeLabelSize: 12,
      edgeStyle: "Line" as const,
      showInstances: true,
      showLabels: true,
      showEdges: true,
      showNonVisibleNodes: true,
      colorPredicted: false,
      showTrackScore: false,
    },
  };
}

const deps = (encoder: ClipEncoder, decodeFrame: (i: number) => Promise<CanvasImageSource | null> = async () => null) => ({
  decodeFrame,
  overlayForFrame: () => [],
  ctx: fakeCtx(),
  encoder,
  renderOverlay: () => {},
});

describe("awaitClipStep", () => {
  it("passes a settled step through", async () => {
    await expect(awaitClipStep(Promise.resolve(7))).resolves.toBe(7);
    await expect(awaitClipStep(Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  });

  it("stops waiting on a never-settling step as soon as the signal aborts", async () => {
    const c = new AbortController();
    const p = awaitClipStep(never(), { signal: c.signal, timeoutMs: 60_000 });
    c.abort();
    await expect(p).rejects.toBeInstanceOf(ClipExportCancelled);
  });

  it("rejects at once when the signal is already aborted", async () => {
    const c = new AbortController();
    c.abort();
    await expect(awaitClipStep(never(), { signal: c.signal })).rejects.toBeInstanceOf(ClipExportCancelled);
  });

  it("gives up on a step that never settles after its timeout, with the message given", async () => {
    const p = awaitClipStep(never(), { timeoutMs: 20, stalledMessage: "encoder stuck" });
    await expect(p).rejects.toBeInstanceOf(ClipExportStalled);
    await expect(awaitClipStep(never(), { timeoutMs: 5, stalledMessage: "encoder stuck" })).rejects.toThrow(
      "encoder stuck"
    );
  });

  it("reports a slow step once, and not a fast one", async () => {
    let slow = 0;
    await awaitClipStep(tick(40), { slowMs: 10, onSlow: () => slow++ });
    expect(slow).toBe(1);
    let fast = 0;
    await awaitClipStep(Promise.resolve(), { slowMs: 10, onSlow: () => fast++ });
    await tick(20);
    expect(fast).toBe(0);
  });
});

describe("runClipExport with a stuck encoder or frame source", () => {
  it("fails with a clear error instead of hanging when the encoder stops after four frames", async () => {
    const enc = stallingEncoder(4);
    const progress: number[] = [];
    const err = await runClipExport(params(20), deps(enc), {
      onProgress: (d) => progress.push(d),
      timeouts: { encodeMs: 30 },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ClipExportStalled);
    expect(String(err.message)).toContain("encoder stopped responding");
    expect(progress).toEqual([1, 2, 3, 4]);
    expect(enc.events).toContain("cancel");
    expect(enc.events).not.toContain("finalize");
  });

  it("Cancel interrupts an encoder that never returns, without waiting for the timeout", async () => {
    const enc = stallingEncoder(2);
    const c = new AbortController();
    const run = runClipExport(params(20), deps(enc), { signal: c.signal, timeouts: { encodeMs: 60_000 } });
    await tick(10);
    const t0 = performance.now();
    c.abort();
    await expect(run).rejects.toBeInstanceOf(ClipExportCancelled);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(enc.events).toContain("cancel");
  });

  it("Cancel interrupts a frame read that never returns (a lost network share)", async () => {
    const enc = stallingEncoder(1_000);
    const c = new AbortController();
    const run = runClipExport(
      params(5),
      deps(enc, (i) => (i < 2 ? Promise.resolve(null) : never())),
      { signal: c.signal }
    );
    await tick(10);
    c.abort();
    await expect(run).rejects.toBeInstanceOf(ClipExportCancelled);
    expect(enc.events.filter((e) => e === "add")).toHaveLength(2);
  });

  it("names the frame when a read times out", async () => {
    const enc = stallingEncoder(1_000);
    const err = await runClipExport(params(5), deps(enc, (i) => (i === 3 ? never() : Promise.resolve(null))), {
      timeouts: { decodeMs: 20 },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ClipExportStalled);
    expect(String(err.message)).toContain("frame 3");
  });

  it("Cancel interrupts the encoder start and the final flush too", async () => {
    for (const stuck of ["start", "finalize"] as const) {
      const enc = stallingEncoder(1_000);
      if (stuck === "start") enc.start = () => never();
      else enc.finalize = () => never();
      const c = new AbortController();
      const run = runClipExport(params(3), deps(enc), { signal: c.signal });
      await tick(10);
      c.abort();
      await expect(run).rejects.toBeInstanceOf(ClipExportCancelled);
    }
  });

  it("says what it's waiting on while a step is slow, then goes back to encoding", async () => {
    const phases: ClipExportPhase[] = [];
    const enc = stallingEncoder(1_000);
    const decode = (i: number) => (i === 1 ? tick(40).then(() => null) : Promise.resolve(null));
    await runClipExport(params(3), deps(enc, decode), {
      onPhase: (p) => phases.push(p),
      timeouts: { slowMs: 10 },
    });
    expect(phases).toEqual([
      { kind: "encoding" },
      { kind: "waiting", on: "decode", frameIdx: 1 },
      { kind: "encoding" },
      { kind: "finalizing" },
    ]);
  });
});

describe("runClipExportBatch cancel and errors", () => {
  const video = new Video({ filename: "/v/a.mp4", openBackend: false });
  const cfg = { video, include: true, start: 0, end: 9, fps: 30, scale: 1 } as unknown as ClipConfig;

  it("writes nothing when Cancel lands while the clip is finishing", async () => {
    const c = new AbortController();
    let saved = 0;
    const summary = await runClipExportBatch([cfg], {
      exportOne: async () => {
        c.abort();
        return new Uint8Array([1]);
      },
      saveOne: async () => {
        saved++;
        return "/out/a.mp4";
      },
      onStatus: () => {},
      signal: c.signal,
    });
    expect(saved).toBe(0);
    expect(summary).toEqual({ done: 0, failed: 0, cancelled: 1 });
  });

  it("hands the save the abort signal, reports phases, and keeps the error message", async () => {
    const c = new AbortController();
    const seen: Array<{ status: string; phase?: string; error?: string }> = [];
    const got: { saveSignal?: AbortSignal } = {};
    await runClipExportBatch([cfg], {
      exportOne: async (_cfg, cb) => {
        cb.onPhase({ kind: "encoding" });
        cb.onProgress(1, 1);
        return new Uint8Array([1]);
      },
      saveOne: async (_cfg, _bytes, signal) => {
        got.saveSignal = signal;
        throw new Error("disk full");
      },
      onStatus: (_v, status, extra) => seen.push({ status, phase: extra?.phase?.kind, error: extra?.error }),
      signal: c.signal,
    });
    expect(got.saveSignal).toBe(c.signal);
    expect(seen.map((s) => s.phase ?? s.status)).toEqual(["preparing", "encoding", "encoding", "saving", "error"]);
    expect(seen.at(-1)?.error).toBe("disk full");
  });

  it("a save cancelled mid-write counts as cancelled, not failed", async () => {
    const c = new AbortController();
    const summary = await runClipExportBatch([cfg, { ...cfg, video: new Video({ filename: "/v/b.mp4", openBackend: false }) }], {
      exportOne: async () => new Uint8Array([1]),
      saveOne: async () => {
        c.abort();
        throw new ClipExportCancelled();
      },
      onStatus: () => {},
      signal: c.signal,
    });
    expect(summary).toEqual({ done: 0, failed: 0, cancelled: 2 });
  });
});

describe("describeClipExportPhase", () => {
  it("always says something, including before the first frame", () => {
    expect(describeClipExportPhase({ kind: "preparing" }, { done: 0, total: 0 })).toBe("preparing…");
    expect(describeClipExportPhase({ kind: "encoding" }, { done: 150, total: 15000 })).toBe("frame 150 of 15,000");
    expect(describeClipExportPhase({ kind: "waiting", on: "decode", frameIdx: 7 }, undefined)).toContain(
      "waiting for frame 7"
    );
    expect(describeClipExportPhase({ kind: "waiting", on: "encoder" }, { done: 4, total: 10 })).toContain(
      "video encoder"
    );
    expect(describeClipExportPhase({ kind: "finalizing" }, undefined)).toContain("finishing");
    expect(describeClipExportPhase({ kind: "saving" }, undefined)).toContain("saving");
  });
});

describe("clipEncoderLatencyMode", () => {
  it("uses realtime on WebKit, whose quality-mode H.264 encoder stalls, and quality elsewhere", () => {
    expect(clipEncoderLatencyMode(true)).toBe("realtime");
    expect(clipEncoderLatencyMode(false)).toBe("quality");
  });
});

describe("renderTrails on a long tracked project", () => {
  // 20,000 frames, 3 tracks: each call used to filter + sort + map every
  // labeled frame of the video. Now it looks up just the frames it draws.
  it("looks up only the frames in the trail, not every labeled frame", () => {
    const sk = new Skeleton({ nodes: ["a", "b"] });
    const video = new Video({ filename: "/v/long.mp4", openBackend: false });
    const tracks = [new Track("1"), new Track("2"), new Track("3")];
    const frames: LabeledFrame[] = [];
    for (let f = 0; f < 20_000; f++) {
      frames.push(
        new LabeledFrame({
          video,
          frameIdx: f,
          instances: tracks.map((t, k) => {
            const inst = Instance.fromArray([[f, k], [f, k + 1]], sk);
            inst.track = t;
            return inst;
          }),
        })
      );
    }
    const labels = new Labels({ labeledFrames: frames, skeletons: [sk], videos: [video], tracks });
    const ctx = new Proxy({}, { get: () => () => {}, set: () => true }) as unknown as CanvasRenderingContext2D;

    const find = labels.find.bind(labels);
    const calls: Array<{ frameIdx?: number }> = [];
    labels.find = ((opts: { video?: Video; frameIdx?: number }) => {
      calls.push(opts);
      return find(opts);
    }) as typeof labels.find;

    renderTrails(ctx, labels, 10_000, video, 10, tracks, "standard", 1);
    expect(calls.length).toBeLessThanOrEqual(11);
    expect(calls.every((c) => c.frameIdx !== undefined)).toBe(true);

    labels.find = find;
    const t0 = performance.now();
    for (let f = 5_000; f < 5_200; f++) renderTrails(ctx, labels, f, video, 10, tracks, "standard", 1);
    expect((performance.now() - t0) / 200).toBeLessThan(2);
  });
});
