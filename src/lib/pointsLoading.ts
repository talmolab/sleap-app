/**
 * Background pose loading for large predictions files.
 *
 * A predictions file is nearly all points: 747 nodes over 120,000 frames is
 * 2.3 GB of them, next to a few megabytes of frames, instances, videos and
 * skeleton. Reading the points before showing anything is what made such a
 * project take tens of seconds to open over a network drive (or not open at
 * all). With sleap-io.js's `deferPoints`, the project opens from the small
 * tables: every frame and instance exists right away, with empty points, and
 * `labels.pointsLoader` fills them in.
 *
 * This module is the app's half of that:
 * - it asks the loader for the frames around the playhead first, so the frame
 *   on screen gets its poses within a read or two of landing on it;
 * - it repaints the canvas when the poses of the frame on screen arrive;
 * - it publishes progress (`appStore.pointsLoad`) for the status bar;
 * - it lets edits, saves and exports wait until everything is read
 *   ({@link waitForPoints}), since they would otherwise work on, or write,
 *   empty poses;
 * - it frees the poses' memory the moment another project replaces this one
 *   (see `releaseWhenReplaced`).
 */
import type { Instance, LabeledFrame, Labels } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { toast } from "@/lib/notify";

/** The loader sleap-io.js attaches to labels opened with `deferPoints`. */
type PointsLoader = NonNullable<Labels["pointsLoader"]>;

/** Frames after the playhead to read ahead (playback, stepping forward). */
const READ_AHEAD_FRAMES = 192;
/** Frames before the playhead to read (stepping back, trails). */
const READ_BEHIND_FRAMES = 32;
/** Least time between two progress updates of the store, in ms. */
const PROGRESS_INTERVAL_MS = 120;

/** The loader of `labels`, while it still has points to read. */
export function pendingPointsLoader(
  labels: Labels | null | undefined,
): PointsLoader | null {
  const loader = labels?.pointsLoader ?? null;
  return loader && !loader.isSettled ? loader : null;
}

/**
 * Whether the open project's poses are not all read: still being read, or
 * their read failed. Synchronous, for callers that must not yield otherwise.
 */
export function pointsPending(): boolean {
  const loader = (useAppStore.getState().labels as Labels | null)?.pointsLoader;
  return !!loader && !loader.isDone;
}

/** Whether the poses of `frame` have all been read. */
export function framePointsLoaded(
  labels: Labels | null | undefined,
  frame: LabeledFrame | null | undefined,
): boolean {
  const loader = pendingPointsLoader(labels);
  if (!loader || !frame) return true;
  return loader.areLoaded(frame.instances as Iterable<Instance>);
}

let detachCurrent: (() => void) | null = null;

/**
 * Free a project's pose buffers as soon as the store holds another project
 * (or none). They are nearly all of a predictions project's memory (2.3 GB
 * for 120,000 frames of 747 nodes), and waiting for the garbage collector to
 * get to them is not enough: the views that showed the project keep event
 * handlers from their last render, and with them the old labels, until
 * something makes them render anew. Opening a few such projects one after
 * another would otherwise run the app out of memory.
 *
 * A replaced project is never shown or saved again (every `setLabels` opens,
 * creates or reloads one), so nothing is left to read its poses.
 */
function releaseWhenReplaced(labels: Labels, loader: PointsLoader): void {
  const off = useAppStore.subscribe((state) => {
    if (state.labels === labels) return;
    off();
    loader.release();
  });
}

/**
 * Follow the background pose read of a project that was just opened. A no-op
 * for labels read in full. Call after `setLabels`; a later call (the next
 * project) stops following the previous one and cancels its read.
 */
export function followPointsLoading(labels: Labels): void {
  detachCurrent?.();
  detachCurrent = null;

  const store = useAppStore;
  // Whether or not it is still reading: its buffers go when the project does.
  if (labels.pointsLoader) releaseWhenReplaced(labels, labels.pointsLoader);
  const loader = pendingPointsLoader(labels);
  if (!loader) {
    store.getState().setPointsLoad(null);
    return;
  }

  // Row of each labeled frame, to walk outward from the playhead in file
  // order (which is the order the points are stored in).
  const rowOf = new Map<LabeledFrame, number>();
  labels.labeledFrames.forEach((frame, row) => rowOf.set(frame, row));

  let lastFrame: LabeledFrame | null | undefined;
  /** The frame on screen whose poses had not been read when it was shown. */
  let awaitedFrame: LabeledFrame | null = null;

  const requestAround = (frame: LabeledFrame | null) => {
    if (loader.isSettled) return;
    const row = frame ? rowOf.get(frame) : undefined;
    if (row === undefined) return;
    const frames = labels.labeledFrames;
    const wanted: Instance[] = [];
    const add = (f: LabeledFrame | undefined) => {
      if (f) for (const instance of f.instances) wanted.push(instance);
    };
    add(frames[row]);
    for (let i = 1; i <= READ_AHEAD_FRAMES; i += 1) add(frames[row + i]);
    for (let i = 1; i <= READ_BEHIND_FRAMES; i += 1) add(frames[row - i]);
    loader.prioritize(wanted);
  };

  const onFrame = (frame: LabeledFrame | null) => {
    if (frame === lastFrame) return;
    lastFrame = frame;
    awaitedFrame =
      frame && !loader.areLoaded(frame.instances as Iterable<Instance>)
        ? frame
        : null;
    requestAround(frame);
  };

  let lastPublished = 0;
  const publish = (force: boolean) => {
    const now = performance.now();
    if (!force && now - lastPublished < PROGRESS_INTERVAL_MS) return;
    lastPublished = now;
    store
      .getState()
      .setPointsLoad({ loaded: loader.loadedRows, total: loader.totalRows });
  };

  const offProgress = loader.onProgress((progress) => {
    if (
      awaitedFrame &&
      loader.areLoaded(awaitedFrame.instances as Iterable<Instance>)
    ) {
      // The frame on screen just got its poses: draw them.
      awaitedFrame = null;
      store.getState().bumpOverlayVersion();
    }
    if (!progress.done) publish(false);
  });

  const offStore = store.subscribe((state, prev) => {
    if (state.labels !== labels) {
      // Another project (or none) replaced this one: `releaseWhenReplaced`
      // stops the read and frees what it had read. The progress shown was
      // this project's; the next one publishes its own if it has any.
      detach();
      if (!pendingPointsLoader(state.labels as Labels | null)) {
        store.getState().setPointsLoad(null);
      }
      return;
    }
    if (state.labeledFrame !== prev.labeledFrame) {
      onFrame(state.labeledFrame as LabeledFrame | null);
    }
  });

  let detached = false;
  function detach() {
    if (detached) return;
    detached = true;
    offProgress();
    offStore();
    if (detachCurrent === detach) detachCurrent = null;
  }
  detachCurrent = detach;

  publish(true);
  onFrame(store.getState().labeledFrame as LabeledFrame | null);

  loader.done.then(
    () => {
      const current = store.getState().labels === labels;
      detach();
      if (current) store.getState().notifyPointsLoaded();
    },
    (err) => {
      const current = store.getState().labels === labels;
      detach();
      if (!current) return; // cancelled because the project was replaced
      store.getState().setPointsLoad(null);
      store.getState().bumpOverlayVersion();
      console.error("[points] background pose read failed:", err);
      toast.error("Couldn't finish loading the poses", {
        description:
          `${err instanceof Error ? err.message : String(err)}\n` +
          "Frames whose poses weren't read show none. Reopen the project to try again.",
        duration: 20000,
      });
    },
  );
}

/**
 * Resolve once every pose of the open project has been read, showing a toast
 * with `action` ("Saving", "Exporting", ...) while waiting. Resolves `true`
 * right away for a project read in full; `false` when the read failed, in
 * which case the caller must not go on (the labels are incomplete).
 */
export async function waitForPoints(action: string): Promise<boolean> {
  const labels = useAppStore.getState().labels as Labels | null;
  const loader = labels?.pointsLoader ?? null;
  if (!loader || loader.isDone) return true;
  if (loader.isSettled) {
    toast.error(`${action} needs every pose`, {
      description:
        "This project's poses weren't all read. Reopen it and try again.",
    });
    return false;
  }
  const id = "points-loading-wait";
  const percent = () =>
    loader.totalRows > 0
      ? Math.floor((100 * loader.loadedRows) / loader.totalRows)
      : 0;
  const show = () =>
    toast.loading(`${action} once the poses finish loading (${percent()}%)`, {
      id,
    });
  show();
  const off = loader.onProgress(show);
  try {
    await loader.done;
    toast.dismiss(id);
    return true;
  } catch {
    toast.dismiss(id);
    toast.error(`${action} needs every pose`, {
      description:
        "This project's poses weren't all read. Reopen it and try again.",
    });
    return false;
  } finally {
    off();
  }
}
