/**
 * Latest-wins scheduling for the viewer's frame reads.
 *
 * The frame index moves on its own clock (playback ticks, scrubbing, held
 * arrow keys) while a read can take far longer than one tick: a long-GOP MP4
 * decodes keyframe→target, an HDF5 / image-sequence read goes through a worker
 * or a slow mount. Starting a read per index change and letting each run to
 * completion builds a backlog that the backend works through in order, so the
 * background image freezes (the pose overlays, drawn from `frameIdx`, keep
 * moving) and the frame you stop on only appears once every stale read before
 * it has finished.
 *
 * Every request gets a generation number, and a result is painted only when it
 * is newer than what is on screen, so a slow read can never paint over a newer
 * frame. How a new request treats the read(s) already in flight:
 *
 * - **Waiting (default):** at most one read in flight. A newer request
 *   replaces any earlier pending one; the in-flight read still finishes and
 *   paints (it is newer than what is on screen, so playback keeps moving at the
 *   rate the backend can sustain), then the newest pending frame is read. Every
 *   frame asked for in between is skipped, never read. For backends that work
 *   through every read they are given (HDF5, image sequences, TIFF). A read
 *   still running `stallMs` after it started while a newer frame waits is
 *   given up on, so one read that never returns can't freeze the background.
 * - **Concurrent:** the read starts at once and earlier ones keep running. For
 *   backends that drop stale reads themselves and fill a frame cache as they
 *   decode (the MP4 backends): an overlapping read of a frame the running
 *   decode has already produced returns at once from the cache.
 * - **Preempt (scrub):** when the new request or one in flight is marked
 *   `preempt`, the reads in flight are aborted and discarded and the new one
 *   starts at once — a scrub chases the cursor instead of finishing frames it
 *   already dragged past.
 * - **Force:** a new video or a forced re-read aborts and discards everything,
 *   including the pending request.
 *
 * Whatever happens in between, once requests stop the newest request is read
 * last. If that read comes back empty (a backend can drop a read it considers
 * stale when another caller asks it for a frame), it is retried a bounded
 * number of times, so the frame you stop on always ends up shown. If it is
 * still empty after the last retry, the `empty` hook says so: the viewer must
 * not pass another frame's image off as the new frame's (it keeps the last
 * image up, washed out: see lib/staleFrameImage.ts).
 *
 * Pure (no React, no video types) so the scheduling is unit-tested with fake
 * async loads; VideoPlayer supplies the actual read and paint.
 */

/** One frame read the viewer wants. */
export interface FrameLoadRequest<T> {
  /** Frame index this read is for. */
  frame: number;
  /**
   * Abort the reads in flight instead of waiting for them (scrubbing). A read
   * made with `preempt` is itself aborted by whatever request comes next.
   */
  preempt?: boolean;
  /**
   * Start at once, leaving earlier reads running, rather than wait for them.
   * Only for a backend that drops stale reads itself.
   */
  concurrent?: boolean;
  /**
   * Start over: discard the reads in flight and anything pending, and read
   * this frame even if it is already loading (new video, forced re-read).
   */
  force?: boolean;
  /**
   * Do the read. Resolve the thing to paint, or `null` when there is nothing
   * to show. `signal` is aborted once the read is discarded; pass it on to the
   * backend and stop early when it fires.
   */
  load: (signal: AbortSignal) => Promise<T | null>;
}

export interface FrameLoaderHooks<T> {
  /** Paint a loaded frame. Only called with a result newer than the last one painted. */
  commit: (frame: number, result: T) => void;
  /** The read for the newest request threw. Errors from older reads are ignored. */
  fail: (frame: number, error: unknown) => void;
  /**
   * The newest request's read came back empty on every attempt, so there is no
   * image for `frame`. Called once, after the last retry, and never for a read
   * that was superseded, aborted or is still being retried. Whatever is on
   * screen belongs to another frame: mark it as such, or take it down.
   */
  empty?: (frame: number) => void;
  /** A read that was not discarded has finished, whatever its outcome. */
  settled?: () => void;
  /**
   * A read produced a result that will never be painted: it was aborted or
   * superseded while loading, or a newer frame is already on screen. Called
   * exactly once per such result, so whatever it holds (a frame canvas) can be
   * released instead of waiting for garbage collection.
   */
  discard?: (result: T) => void;
}

/** Extra reads of the newest frame when one comes back empty. */
export const DEFAULT_EMPTY_RETRIES = 2;

/**
 * Waiting mode: how long a read may run while a newer frame waits behind it
 * before the loader gives up on it and reads the newer frame. Without this, one
 * read that never returns (a stalled network mount) would freeze the background
 * for good: nothing but a scrub could get past it.
 */
export const DEFAULT_STALL_MS = 4000;

/** Time source; injectable so tests can drive the stall watchdog by hand. */
export interface LoaderClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const realClock: LoaderClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface ActiveRead<T> {
  req: FrameLoadRequest<T>;
  /** Generation: higher is newer. */
  gen: number;
  controller: AbortController;
  attempt: number;
  /** When this read started (clock.now()). */
  startedAt: number;
}

export class LatestFrameLoader<T> {
  private readonly hooks: FrameLoaderHooks<T>;
  private readonly emptyRetries: number;
  private readonly stallMs: number;
  private readonly clock: LoaderClock;
  private readonly active = new Set<ActiveRead<T>>();
  private pending: { req: FrameLoadRequest<T>; gen: number } | null = null;
  private nextGen = 1;
  /** Generation of the newest request. */
  private latestGen = 0;
  /** Generation of the result on screen (a painted frame, a shown failure or a shown empty read). */
  private shownGen = 0;
  private stallTimer: unknown = null;

  constructor(
    hooks: FrameLoaderHooks<T>,
    opts?: { emptyRetries?: number; stallMs?: number; clock?: LoaderClock },
  ) {
    this.hooks = hooks;
    this.emptyRetries = opts?.emptyRetries ?? DEFAULT_EMPTY_RETRIES;
    this.stallMs = opts?.stallMs ?? DEFAULT_STALL_MS;
    this.clock = opts?.clock ?? realClock;
  }

  /** Whether a read is in flight. */
  get busy(): boolean {
    return this.active.size > 0;
  }

  request(req: FrameLoadRequest<T>): void {
    if (req.force) {
      this.discardActive();
      this.pending = null;
    }
    const newest = this.newestActive();
    if (!req.force && newest && newest.req.frame === req.frame) {
      // Already reading it: that read now stands for the newest request, so
      // it takes a new generation (a frame painted since it started must not
      // outrank it), and nothing older should run after it.
      newest.gen = this.nextGen++;
      this.latestGen = newest.gen;
      this.pending = null;
      return;
    }
    const gen = this.nextGen++;
    this.latestGen = gen;
    if (this.active.size === 0) {
      this.pending = null;
      this.start(req, gen, 0);
      return;
    }
    if (req.preempt || [...this.active].some((r) => r.req.preempt)) {
      this.discardActive();
      this.pending = null;
      this.start(req, gen, 0);
      return;
    }
    if (req.concurrent) {
      this.pending = null;
      this.start(req, gen, 0);
      return;
    }
    this.pending = { req, gen };
    this.watchForStall();
  }

  /** Abort and forget everything (no video, unmount). */
  cancel(): void {
    this.discardActive();
    this.pending = null;
    if (this.stallTimer !== null) {
      this.clock.clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  /**
   * Waiting mode, a newer frame is pending: if the read in flight is still
   * running `stallMs` after it started, drop it and read the pending frame.
   */
  private watchForStall(): void {
    if (this.stallTimer !== null) return;
    const cur = this.newestActive();
    if (!cur || !this.pending) return;
    const wait = Math.max(0, cur.startedAt + this.stallMs - this.clock.now());
    this.stallTimer = this.clock.setTimeout(() => {
      this.stallTimer = null;
      const running = this.newestActive();
      if (!this.pending || !running) return;
      if (this.clock.now() - running.startedAt < this.stallMs) {
        // A newer read started since this timer was set: time that one.
        this.watchForStall();
        return;
      }
      this.discardActive();
      const next = this.pending;
      this.pending = null;
      this.start(next.req, next.gen, 0);
    }, wait);
  }

  private newestActive(): ActiveRead<T> | null {
    let newest: ActiveRead<T> | null = null;
    for (const r of this.active) if (!newest || r.gen > newest.gen) newest = r;
    return newest;
  }

  /** The newest generation, from `gen` up, among the requests still out for `frame`. */
  private newestGenFor(frame: number, gen: number): number {
    let newest = gen;
    for (const r of this.active) if (r.req.frame === frame && r.gen > newest) newest = r.gen;
    if (this.pending && this.pending.req.frame === frame && this.pending.gen > newest) {
      newest = this.pending.gen;
    }
    return newest;
  }

  private discardActive(): void {
    const reads = [...this.active];
    this.active.clear();
    for (const r of reads) r.controller.abort();
  }

  private start(req: FrameLoadRequest<T>, gen: number, attempt: number): void {
    const run: ActiveRead<T> = {
      req,
      gen,
      controller: new AbortController(),
      attempt,
      startedAt: this.clock.now(),
    };
    this.active.add(run);
    let promise: Promise<T | null>;
    try {
      promise = req.load(run.controller.signal);
    } catch (err) {
      promise = Promise.reject(err);
    }
    promise.then(
      (value) => this.finish(run, value, undefined, false),
      (error: unknown) => this.finish(run, null, error, true),
    );
  }

  private finish(run: ActiveRead<T>, value: T | null, error: unknown, failed: boolean): void {
    // Discarded (preempted, forced, cancelled): its result no longer matters.
    if (!this.active.delete(run)) {
      if (value !== null && value !== undefined) this.hooks.discard?.(value);
      return;
    }
    const isLatest = run.gen === this.latestGen;
    let retry = false;
    if (failed) {
      if (isLatest) {
        // The failure is what's on screen now (blank + placeholder): an older
        // read landing after it must not paint over it.
        this.shownGen = Math.max(this.shownGen, run.gen);
        this.hooks.fail(run.req.frame, error);
      }
    } else if (value !== null && value !== undefined) {
      // Latest wins: never paint over a newer frame already on screen.
      if (run.gen > this.shownGen) {
        // A frame's image is the same whichever read produced it, so this
        // paint also answers any newer request still out for the same frame:
        // a frame requested between the two must not paint over it.
        this.shownGen = this.newestGenFor(run.req.frame, run.gen);
        this.hooks.commit(run.req.frame, value);
      } else {
        this.hooks.discard?.(value);
      }
    } else {
      // The newest frame came back empty: read it again rather than leave an
      // older frame on screen (unless something newer is already waiting, or
      // another read of the same frame already painted it).
      const unanswered = isLatest && run.gen > this.shownGen;
      retry = unanswered && run.attempt < this.emptyRetries;
      if (unanswered && !retry) {
        // Out of retries: there is no image for the frame the viewer is on.
        // That is what's on screen now (the last image marked stale, or a
        // placeholder), so an older read landing after it must not paint over
        // it as if it were this frame's image.
        this.shownGen = run.gen;
        this.hooks.empty?.(run.req.frame);
      }
    }
    this.hooks.settled?.();
    if (retry && !this.pending && run.gen === this.latestGen) {
      this.start(run.req, run.gen, run.attempt + 1);
      return;
    }
    // Waiting mode: the read is done, so the newest pending frame goes next.
    if (this.active.size === 0 && this.pending) {
      const next = this.pending;
      this.pending = null;
      this.start(next.req, next.gen, 0);
    }
  }
}
