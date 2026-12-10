/**
 * Tests for the viewer's latest-wins frame-read scheduling
 * (src/lib/latestFrameLoader.ts).
 *
 * The regressions it guards:
 * - During playback / held stepping with a slow backend, reads were queued
 *   per frame and worked through in order: the background froze while the
 *   overlays moved on, and the frame you stopped on only painted once the whole
 *   backlog had drained. Now at most one read is in flight and only the newest
 *   frame asked for in the meantime is read next.
 * - The final frame could stay unpainted when its read came back empty (a
 *   backend dropped it as stale because another caller asked for a frame).
 *   Now the newest frame is re-read, so the frame shown always ends up matching
 *   the last one requested.
 *
 * - Every frame read allocates a frame-sized canvas. One that was read but never
 *   painted (superseded while loading) was simply dropped, leaving megabytes of
 *   pixel memory to garbage collection; on WebKitGTK that grew until the kernel
 *   killed the WebView (#658). Now each such result is handed to `discard`.
 *
 * Loads here are fake async reads resolved by hand, so the tests are instant.
 */

import { describe, it, expect } from "../bun-test";
import {
  LatestFrameLoader,
  DEFAULT_EMPTY_RETRIES,
  type LoaderClock,
} from "@/lib/latestFrameLoader";

/** A clock the test advances by hand; timers fire only from `advance`. */
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: LoaderClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id as number);
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at <= now) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  return { clock, advance, pendingTimers: () => timers.size };
}

interface FakeRead {
  frame: number;
  signal: AbortSignal;
  resolve: (v: string | null) => void;
  reject: (e: unknown) => void;
}

/** A fake backend whose reads resolve only when the test says so. */
function harness(opts?: { emptyRetries?: number; stallMs?: number; clock?: LoaderClock }) {
  const reads: FakeRead[] = [];
  const commits: number[] = [];
  const failures: number[] = [];
  const empties: number[] = [];
  const discards: string[] = [];
  let settledCount = 0;
  // What the viewer would have up: a frame's image ("img4"); that image kept,
  // washed out, as a stand-in for a frame whose read stayed empty
  // ("stale:img4"); or the missing-frame placeholder ("missing5": a failed
  // read, or an empty one with no image to keep).
  let screen = "nothing";
  const loader = new LatestFrameLoader<string>(
    {
      commit: (frame, value) => {
        expect(value).toBe(`img${frame}`);
        commits.push(frame);
        screen = value;
      },
      fail: (frame) => {
        failures.push(frame);
        screen = `missing${frame}`;
      },
      empty: (frame) => {
        empties.push(frame);
        const kept = /^(?:stale:)?(img\d+)$/.exec(screen)?.[1];
        screen = kept ? `stale:${kept}` : `missing${frame}`;
      },
      settled: () => {
        settledCount += 1;
      },
      discard: (value) => discards.push(value),
    },
    // A fake clock that never advances unless a test drives it, so no real
    // watchdog timers outlive a test.
    { clock: fakeClock().clock, ...opts },
  );
  const request = (
    frame: number,
    extra?: { preempt?: boolean; concurrent?: boolean; force?: boolean },
  ) =>
    loader.request({
      frame,
      ...extra,
      load: (signal) =>
        new Promise<string | null>((resolve, reject) => {
          reads.push({ frame, signal, resolve, reject });
        }),
    });
  /** Resolve the newest read of `frame` with its image (or `null`). */
  const finish = async (frame: number, value: string | null = `img${frame}`) => {
    const read = [...reads].reverse().find((r) => r.frame === frame);
    if (!read) throw new Error(`no read of ${frame}`);
    read.resolve(value);
    await flush();
  };
  return {
    loader,
    reads,
    commits,
    failures,
    empties,
    discards,
    screen: () => screen,
    request,
    finish,
    settled: () => settledCount,
    readFrames: () => reads.map((r) => r.frame),
  };
}

/** Let settled fake reads run through the loader (microtasks only: instant). */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("LatestFrameLoader — waiting (playback / stepping)", () => {
  it("reads and paints a single request", async () => {
    const h = harness();
    h.request(3);
    expect(h.loader.busy).toBe(true);
    await h.finish(3);
    expect(h.commits).toEqual([3]);
    expect(h.loader.busy).toBe(false);
    expect(h.settled()).toBe(1);
  });

  it("skips every frame asked for while a read is busy, then reads the newest", async () => {
    const h = harness();
    h.request(0);
    for (let f = 1; f <= 30; f++) h.request(f);
    // Only the first read went to the backend: no per-frame backlog.
    expect(h.readFrames()).toEqual([0]);
    await h.finish(0);
    // The busy read still paints (it is newer than what was on screen), then
    // the loader jumps straight to the newest frame.
    expect(h.commits).toEqual([0]);
    expect(h.readFrames()).toEqual([0, 30]);
    await h.finish(30);
    expect(h.commits).toEqual([0, 30]);
    expect(h.loader.busy).toBe(false);
  });

  it("does not abort the busy read when not scrubbing", () => {
    const h = harness();
    h.request(0);
    h.request(1);
    expect(h.reads[0].signal.aborted).toBe(false);
  });

  it("gives up on a read that stalls while a newer frame waits", async () => {
    const c = fakeClock();
    const h = harness({ clock: c.clock, stallMs: 4000 });
    h.request(1); // never returns (stalled mount)
    c.advance(1000);
    h.request(2);
    c.advance(2999); // 3999 ms into read 1: still waiting
    expect(h.readFrames()).toEqual([1]);
    expect(h.reads[0].signal.aborted).toBe(false);
    c.advance(1); // 4000 ms: give up on it
    expect(h.reads[0].signal.aborted).toBe(true);
    expect(h.readFrames()).toEqual([1, 2]);
    await h.finish(2);
    expect(h.commits).toEqual([2]);
    await h.finish(1); // the stalled read finally returning is not painted
    expect(h.commits).toEqual([2]);
    expect(c.pendingTimers()).toBe(0);
  });

  it("times the read that is actually running, not one that already finished", async () => {
    const c = fakeClock();
    const h = harness({ clock: c.clock, stallMs: 4000 });
    h.request(1);
    h.request(2); // watchdog set for read 1's deadline (t=4000)
    c.advance(3000);
    await h.finish(1); // read 2 starts at t=3000
    h.request(3);
    c.advance(1000); // t=4000: read 2 has run 1000 ms only
    expect(h.reads[1].signal.aborted).toBe(false);
    expect(h.readFrames()).toEqual([1, 2]);
    c.advance(3000); // t=7000: read 2 has run 4000 ms
    expect(h.reads[1].signal.aborted).toBe(true);
    expect(h.readFrames()).toEqual([1, 2, 3]);
  });

  it("never gives up on a slow read when nothing newer is waiting", () => {
    const c = fakeClock();
    const h = harness({ clock: c.clock, stallMs: 4000 });
    h.request(1);
    c.advance(60_000);
    expect(h.reads[0].signal.aborted).toBe(false);
    expect(c.pendingTimers()).toBe(0);
  });

  it("asking again for the frame being read drops what was pending", async () => {
    const h = harness();
    h.request(0);
    h.request(5);
    h.request(0);
    await h.finish(0);
    expect(h.readFrames()).toEqual([0]);
    expect(h.commits).toEqual([0]);
    expect(h.loader.busy).toBe(false);
  });
});

describe("LatestFrameLoader — concurrent (mp4 backends)", () => {
  it("starts every read at once and never paints an older frame over a newer one", async () => {
    const h = harness();
    for (let f = 0; f <= 3; f++) h.request(f, { concurrent: true });
    expect(h.readFrames()).toEqual([0, 1, 2, 3]);
    // A cache hit for the newest frame lands first...
    await h.finish(3);
    expect(h.commits).toEqual([3]);
    // ...so the slow decodes that finish after it are not painted.
    await h.finish(0);
    await h.finish(2);
    await h.finish(1);
    expect(h.commits).toEqual([3]);
    expect(h.loader.busy).toBe(false);
  });

  it("paints an older read that lands first, then the newer one", async () => {
    const h = harness();
    h.request(10, { concurrent: true });
    h.request(11, { concurrent: true });
    await h.finish(10);
    await h.finish(11);
    expect(h.commits).toEqual([10, 11]);
  });

  it("paints a frame asked for again after a newer frame was painted meanwhile", async () => {
    // Stand on 6, click 1000 (a slow cold decode), jump back to 6 (a cache
    // hit that paints at once), click 1000 again while its first read is
    // still running. The 1000 read now stands for the newest request, so it
    // must paint even though frame 6 was painted after it started.
    const h = harness();
    h.request(1000, { concurrent: true });
    h.request(6, { concurrent: true });
    await h.finish(6);
    h.request(1000, { concurrent: true });
    expect(h.readFrames()).toEqual([1000, 6]); // reuses the running read
    await h.finish(1000);
    expect(h.commits).toEqual([6, 1000]);
    expect(h.loader.busy).toBe(false);
  });

  it("re-reads a frame asked for again if its reused read comes back empty", async () => {
    const h = harness();
    h.request(1000, { concurrent: true });
    h.request(6, { concurrent: true });
    await h.finish(6);
    h.request(1000, { concurrent: true });
    await h.finish(1000, null);
    expect(h.readFrames()).toEqual([1000, 6, 1000]);
    await h.finish(1000);
    expect(h.commits).toEqual([6, 1000]);
  });

  it("a frame asked for again is not covered by a frame asked for in between", async () => {
    // A, then B, then A again (a second read: B was the newest in flight).
    // The first A read lands: that's the newest frame's image already, so B
    // landing later must not flick the canvas back to B.
    const h = harness();
    h.request(1, { concurrent: true });
    h.request(2, { concurrent: true });
    h.request(1, { concurrent: true });
    expect(h.readFrames()).toEqual([1, 2, 1]);
    h.reads[0].resolve("img1");
    await flush();
    await h.finish(2);
    await h.finish(1);
    expect(h.commits).toEqual([1]);
    expect(h.readFrames()).toEqual([1, 2, 1]); // nothing re-read
    expect(h.loader.busy).toBe(false);
  });

  it("an older read landing after the newest one failed does not cover the failure", async () => {
    const h = harness();
    h.request(5, { concurrent: true });
    h.request(6, { concurrent: true });
    h.reads[1].reject(new Error("decode error"));
    await flush();
    expect(h.failures).toEqual([6]);
    await h.finish(5);
    expect(h.commits).toEqual([]);
  });

  it("re-reads the newest frame when the backend dropped it as stale", async () => {
    const h = harness();
    h.request(20, { concurrent: true });
    h.request(21, { concurrent: true });
    await h.finish(20);
    await h.finish(21, null);
    expect(h.readFrames()).toEqual([20, 21, 21]);
    await h.finish(21);
    expect(h.commits).toEqual([20, 21]);
  });
});

describe("LatestFrameLoader — preempt (scrub)", () => {
  it("aborts a superseded scrub read and starts the newest at once", async () => {
    const h = harness();
    h.request(10, { preempt: true });
    h.request(20, { preempt: true });
    h.request(30, { preempt: true });
    expect(h.readFrames()).toEqual([10, 20, 30]);
    expect(h.reads[0].signal.aborted).toBe(true);
    expect(h.reads[1].signal.aborted).toBe(true);
    expect(h.reads[2].signal.aborted).toBe(false);
    // A superseded read that still resolves late is never painted.
    await h.finish(10);
    await h.finish(20);
    expect(h.commits).toEqual([]);
    await h.finish(30);
    expect(h.commits).toEqual([30]);
    // Only the read that was not discarded releases the scrub gate.
    expect(h.settled()).toBe(1);
  });

  it("a scrub request aborts a busy playback read", async () => {
    const h = harness();
    h.request(0);
    h.request(50, { preempt: true });
    expect(h.reads[0].signal.aborted).toBe(true);
    expect(h.readFrames()).toEqual([0, 50]);
  });

  it("the release after a scrub does not wait for the busy scrub read", async () => {
    const h = harness();
    h.request(40, { preempt: true });
    h.request(42); // release: not scrubbing any more
    expect(h.reads[0].signal.aborted).toBe(true);
    expect(h.readFrames()).toEqual([40, 42]);
    await h.finish(42);
    expect(h.commits).toEqual([42]);
  });
});

describe("LatestFrameLoader — force (new video / re-read)", () => {
  it("discards the busy read and anything pending, even for the same frame", async () => {
    const h = harness();
    h.request(7);
    h.request(8);
    h.request(7, { force: true });
    expect(h.reads[0].signal.aborted).toBe(true);
    expect(h.readFrames()).toEqual([7, 7]);
    h.reads[0].resolve("img7"); // the discarded read finishing late
    await flush();
    expect(h.commits).toEqual([]);
    await h.finish(7);
    expect(h.commits).toEqual([7]);
    expect(h.readFrames()).toEqual([7, 7]); // frame 8 was dropped with the rest
  });

  it("cancel aborts and forgets everything", async () => {
    const h = harness();
    h.request(1);
    h.request(2);
    h.loader.cancel();
    expect(h.reads[0].signal.aborted).toBe(true);
    await h.finish(1);
    expect(h.commits).toEqual([]);
    expect(h.readFrames()).toEqual([1]);
    expect(h.loader.busy).toBe(false);
  });
});

describe("LatestFrameLoader — the final frame is always shown", () => {
  it("re-reads the newest frame when its read comes back empty", async () => {
    const h = harness();
    h.request(0);
    h.request(9);
    await h.finish(0);
    // The backend dropped the read of 9 as stale (another caller asked for a
    // frame) and returned nothing: read it again instead of leaving 0 up.
    await h.finish(9, null);
    expect(h.readFrames()).toEqual([0, 9, 9]);
    await h.finish(9);
    expect(h.commits).toEqual([0, 9]);
  });

  it("gives up after a bounded number of empty re-reads", async () => {
    const h = harness();
    h.request(99);
    for (let i = 0; i <= DEFAULT_EMPTY_RETRIES; i++) await h.finish(99, null);
    expect(h.readFrames().length).toBe(DEFAULT_EMPTY_RETRIES + 1);
    expect(h.loader.busy).toBe(false);
    expect(h.commits).toEqual([]);
  });

  it("does not re-read an empty frame that is no longer the newest", async () => {
    const h = harness();
    h.request(1);
    h.request(2);
    await h.finish(1, null);
    expect(h.readFrames()).toEqual([1, 2]);
    await h.finish(2);
    expect(h.commits).toEqual([2]);
  });

  it("reports an error only for the newest frame", async () => {
    const h = harness();
    h.request(1);
    h.request(2);
    h.reads[0].reject(new Error("stale read failed"));
    await flush();
    expect(h.failures).toEqual([]);
    expect(h.readFrames()).toEqual([1, 2]);
    h.reads[1].reject(new Error("missing image"));
    await flush();
    expect(h.failures).toEqual([2]);
    expect(h.loader.busy).toBe(false);
  });

  it("random request / resolve interleavings always end on the last frame requested", async () => {
    // Deterministic PRNG so a failure reproduces.
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let trial = 0; trial < 200; trial++) {
      // Half the trials use only waiting/preempt reads (one at a time), half
      // also mix in concurrent ones.
      const allowConcurrent = trial % 2 === 1;
      const commits: number[] = [];
      // Frames in the order they were requested.
      const requested: number[] = [];
      // For each paint, the latest request for that frame so far: must never
      // go backwards (a paint never covers a frame requested after its own).
      const committedOrder: number[] = [];
      // Reads in flight at the fake backend, each resolving after some ticks.
      const live: { frame: number; signal: AbortSignal; ticks: number; resolve: (v: string | null) => void; first: boolean }[] = [];
      const seen = new Set<number>();
      let maxLive = 0;
      // Each tick is 1 s of fake time and the watchdog gives up after 2.5 s,
      // so slow reads sometimes get dropped for the frame waiting behind them.
      const c = fakeClock();
      const loader = new LatestFrameLoader<string>(
        {
          commit: (f) => {
            commits.push(f);
            committedOrder.push(requested.lastIndexOf(f));
          },
          fail: () => {
            throw new Error("no read fails in this test");
          },
        },
        { clock: c.clock, stallMs: 2500 },
      );
      const tick = async () => {
        c.advance(1000);
        for (const r of [...live]) {
          r.ticks -= 1;
          // A backend that honors abort stops early; otherwise it finishes.
          if (r.signal.aborted || r.ticks <= 0) {
            live.splice(live.indexOf(r), 1);
            // The first read of a frame is sometimes dropped as stale (null).
            r.resolve(r.first && rand() < 0.3 ? null : `img${r.frame}`);
          }
        }
        await flush();
      };
      let last = -1;
      const steps = 5 + Math.floor(rand() * 40);
      for (let s = 0; s < steps; s++) {
        if (rand() < 0.6) {
          const frame = Math.floor(rand() * 20);
          requested.push(frame);
          last = frame;
          loader.request({
            frame,
            preempt: rand() < 0.3,
            concurrent: allowConcurrent && rand() < 0.5,
            force: rand() < 0.05,
            load: (signal) =>
              new Promise((resolve) => {
                const first = !seen.has(frame);
                seen.add(frame);
                live.push({ frame, signal, ticks: 1 + Math.floor(rand() * 4), resolve, first });
                maxLive = Math.max(maxLive, live.filter((r) => !r.signal.aborted).length);
              }),
          });
        } else {
          await tick();
        }
      }
      // Requests stop: let everything settle.
      for (let i = 0; i < 50 && (loader.busy || live.length); i++) await tick();
      expect(loader.busy).toBe(false);
      if (last >= 0) expect(commits.at(-1)).toBe(last);
      // Latest wins: a read never paints over a frame requested after it.
      for (let i = 1; i < committedOrder.length; i++) {
        expect(committedOrder[i]).toBeGreaterThanOrEqual(committedOrder[i - 1]);
      }
      // Without concurrent reads, never more than one read the loader still
      // cares about at a time.
      if (!allowConcurrent) expect(maxLive).toBeLessThanOrEqual(1);
    }
  });
});

describe("LatestFrameLoader — a frame with no image is not passed off as another frame", () => {
  /** Resolve every read of `frame` empty until the loader stops re-reading it. */
  const exhaust = async (h: ReturnType<typeof harness>, frame: number) => {
    for (let i = 0; i <= DEFAULT_EMPTY_RETRIES; i++) await h.finish(frame, null);
  };

  it("marks the image on screen stale exactly once when the newest frame stays empty", async () => {
    const h = harness();
    h.request(4);
    await h.finish(4);
    h.request(5);
    // Still being re-read: frame 4 stays up as it is, nothing is raised yet.
    for (let i = 0; i < DEFAULT_EMPTY_RETRIES; i++) {
      await h.finish(5, null);
      expect(h.empties).toEqual([]);
      expect(h.screen()).toBe("img4");
      expect(h.loader.busy).toBe(true);
    }
    // The last re-read is empty too: frame 4's image is no longer current.
    await h.finish(5, null);
    expect(h.empties).toEqual([5]);
    expect(h.screen()).toBe("stale:img4");
    expect(h.readFrames()).toEqual([4, 5, 5, 5]);
    expect(h.loader.busy).toBe(false);
    expect(h.failures).toEqual([]);
    expect(h.commits).toEqual([4]);
    // One `settled` per read, so the scrub gate is released every time.
    expect(h.settled()).toBe(2 + DEFAULT_EMPTY_RETRIES);
  });

  it("raises nothing when a re-read comes back with the image", async () => {
    const h = harness();
    h.request(5);
    for (let i = 0; i < DEFAULT_EMPTY_RETRIES; i++) await h.finish(5, null);
    await h.finish(5);
    expect(h.empties).toEqual([]);
    expect(h.screen()).toBe("img5");
  });

  it("a later read of a newer frame clears the stale state", async () => {
    const h = harness();
    h.request(4);
    await h.finish(4);
    h.request(5);
    await exhaust(h, 5);
    expect(h.screen()).toBe("stale:img4");
    h.request(6);
    await h.finish(6);
    expect(h.screen()).toBe("img6");
    expect(h.empties).toEqual([5]);
    // And going back re-reads the frame instead of remembering it as empty.
    h.request(5);
    await h.finish(5);
    expect(h.screen()).toBe("img5");
    expect(h.empties).toEqual([5]);
  });

  it("a forced re-read of the same frame clears the stale state", async () => {
    const h = harness();
    h.request(4);
    await h.finish(4);
    h.request(5);
    await exhaust(h, 5);
    expect(h.screen()).toBe("stale:img4");
    h.request(5, { force: true });
    await h.finish(5);
    expect(h.screen()).toBe("img5");
    expect(h.empties).toEqual([5]);
  });

  it("raises nothing for an empty read that was superseded (waiting)", async () => {
    const h = harness();
    h.request(0);
    await h.finish(0);
    h.request(1);
    h.request(2);
    await h.finish(1, null);
    expect(h.empties).toEqual([]);
    expect(h.screen()).toBe("img0");
    // Not re-read either: the newest frame goes next.
    expect(h.readFrames()).toEqual([0, 1, 2]);
    await h.finish(2);
    expect(h.empties).toEqual([]);
    expect(h.screen()).toBe("img2");
  });

  it("raises nothing for an empty read that was superseded (concurrent)", async () => {
    const h = harness();
    h.request(1, { concurrent: true });
    h.request(2, { concurrent: true });
    await h.finish(1, null);
    expect(h.empties).toEqual([]);
    expect(h.readFrames()).toEqual([1, 2]);
    await h.finish(2);
    expect(h.empties).toEqual([]);
    expect(h.screen()).toBe("img2");
  });

  it("raises nothing for a scrub read that was aborted", async () => {
    const h = harness();
    h.request(10, { preempt: true });
    h.request(20, { preempt: true });
    // The aborted read stops early and returns nothing.
    await h.finish(10, null);
    expect(h.empties).toEqual([]);
    expect(h.readFrames()).toEqual([10, 20]);
    await h.finish(20);
    expect(h.empties).toEqual([]);
    expect(h.screen()).toBe("img20");
  });

  it("raises nothing when another read of the same frame already painted it", async () => {
    const h = harness();
    h.request(7, { concurrent: true });
    h.request(3, { concurrent: true });
    h.request(7, { concurrent: true });
    // The first read of 7 lands with the image; the second was dropped by the
    // backend and comes back empty. Frame 7 is on screen: nothing is missing.
    h.reads[0].resolve("img7");
    await flush();
    h.reads[2].resolve(null);
    await flush();
    expect(h.screen()).toBe("img7");
    expect(h.empties).toEqual([]);
    expect(h.readFrames()).toEqual([7, 3, 7]);
  });

  it("an older read landing after the stale state does not paint over it", async () => {
    const h = harness();
    h.request(4, { concurrent: true });
    await h.finish(4);
    h.request(5, { concurrent: true });
    h.request(6, { concurrent: true });
    await exhaust(h, 6);
    expect(h.screen()).toBe("stale:img4");
    // Frame 5's slow decode finishes now: painted, it would look like the
    // current frame's own image.
    await h.finish(5);
    expect(h.screen()).toBe("stale:img4");
    expect(h.commits).toEqual([4]);
    expect(h.discards).toEqual(["img5"]);
    expect(h.empties).toEqual([6]);
  });

  it("an older read may still paint while the newest is being re-read", async () => {
    const h = harness();
    h.request(5, { concurrent: true });
    h.request(6, { concurrent: true });
    await h.finish(6, null);
    // Playback keeps moving: 5 is newer than what is on screen.
    await h.finish(5);
    expect(h.screen()).toBe("img5");
    // ...until 6 turns out to have no image at all.
    for (let i = 0; i < DEFAULT_EMPTY_RETRIES; i++) await h.finish(6, null);
    expect(h.screen()).toBe("stale:img5");
    expect(h.empties).toEqual([6]);
  });

  it("keeps the same image stale across empty frames in a row", async () => {
    const h = harness();
    h.request(4);
    await h.finish(4);
    h.request(5);
    await exhaust(h, 5);
    h.request(6);
    // Nothing is painted in between, so nothing clears it while 6 is read.
    for (let i = 0; i < DEFAULT_EMPTY_RETRIES; i++) {
      await h.finish(6, null);
      expect(h.screen()).toBe("stale:img4");
    }
    await h.finish(6, null);
    expect(h.screen()).toBe("stale:img4");
    expect(h.empties).toEqual([5, 6]);
    expect(h.commits).toEqual([4]);
  });

  it("raises the placeholder when there is no image on screen to keep", async () => {
    const h = harness();
    h.request(5);
    await exhaust(h, 5);
    expect(h.empties).toEqual([5]);
    expect(h.screen()).toBe("missing5");
  });

  it("a failed read takes over from the stale image", async () => {
    const h = harness();
    h.request(4);
    await h.finish(4);
    h.request(5);
    await exhaust(h, 5);
    expect(h.screen()).toBe("stale:img4");
    h.request(6);
    h.reads[h.reads.length - 1].reject(new Error("missing image"));
    await flush();
    expect(h.failures).toEqual([6]);
    expect(h.screen()).toBe("missing6");
  });

  it("raises it on the first empty read when re-reads are turned off", async () => {
    const h = harness({ emptyRetries: 0 });
    h.request(5);
    await h.finish(5, null);
    expect(h.empties).toEqual([5]);
    expect(h.readFrames()).toEqual([5]);
  });
});

describe("LatestFrameLoader — results that are never painted", () => {
  it("hands a scrub read that was aborted but still returned its image to discard", async () => {
    const h = harness();
    h.request(1, { preempt: true });
    h.request(2, { preempt: true });
    expect(h.reads[0].signal.aborted).toBe(true);
    // The backend ignored the abort and decoded frame 1 anyway.
    h.reads[0].resolve("img1");
    await flush();
    expect(h.commits).toEqual([]);
    expect(h.discards).toEqual(["img1"]);
    await h.finish(2);
    expect(h.commits).toEqual([2]);
    expect(h.discards).toEqual(["img1"]);
  });

  it("hands an older overlapping read that lands after a newer paint to discard", async () => {
    const h = harness();
    h.request(1, { concurrent: true });
    h.request(2, { concurrent: true });
    h.request(3, { concurrent: true });
    await h.finish(3);
    await h.finish(1);
    await h.finish(2);
    expect(h.commits).toEqual([3]);
    expect(h.discards).toEqual(["img1", "img2"]);
  });

  it("hands a read still in flight at cancel (unmount) to discard", async () => {
    const h = harness();
    h.request(5);
    h.loader.cancel();
    h.reads[0].resolve("img5");
    await flush();
    expect(h.commits).toEqual([]);
    expect(h.discards).toEqual(["img5"]);
  });

  it("hands a read superseded by a forced re-read to discard", async () => {
    const h = harness();
    h.request(1);
    h.request(1, { force: true });
    h.reads[0].resolve("img1");
    await flush();
    expect(h.discards).toEqual(["img1"]);
    h.reads[1].resolve("img1");
    await flush();
    expect(h.commits).toEqual([1]);
    expect(h.discards).toEqual(["img1"]);
  });

  it("never discards a painted frame, an empty read or a failed read", async () => {
    const h = harness({ emptyRetries: 0 });
    h.request(1);
    await h.finish(1);
    h.request(2);
    await h.finish(2, null);
    h.request(3);
    h.reads[2].reject(new Error("unreadable"));
    await flush();
    expect(h.commits).toEqual([1]);
    expect(h.failures).toEqual([3]);
    expect(h.discards).toEqual([]);
  });

  it("accounts for every loaded image exactly once while stepping fast", async () => {
    const h = harness();
    for (let f = 0; f < 50; f++) h.request(f, { concurrent: true });
    // Reads land newest-first half the time, oldest-first the rest.
    const order = [...h.reads.keys()].sort((a, b) => (a % 2) - (b % 2) || b - a);
    for (const i of order) h.reads[i].resolve(`img${h.reads[i].frame}`);
    await flush();
    const seen = [...h.commits.map((f) => `img${f}`), ...h.discards].sort();
    expect(seen).toEqual(h.reads.map((r) => `img${r.frame}`).sort());
    expect(h.commits[h.commits.length - 1]).toBe(49);
  });
});