/**
 * The app's half of background pose loading (lib/pointsLoading.ts): a large
 * predictions file opens before its poses are read, and this follows the
 * loader sleap-io.js attaches to the labels (`labels.pointsLoader`).
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import type { Labels } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import {
  followPointsLoading,
  framePointsLoaded,
  pendingPointsLoader,
  pointsPending,
  waitForPoints,
} from "@/lib/pointsLoading";

// Class instances, as the real Labels, frames and loader are: the store
// (immer) freezes plain objects it is given, and leaves instances alone.
class FakeFrame {
  instances: object[];
  constructor(
    public frameIdx: number,
  ) {
    this.instances = [new FakeInstance()];
  }
}
class FakeInstance {}
class FakeLabels {
  constructor(
    public labeledFrames: FakeFrame[],
    public pointsLoader: object | null,
  ) {}
}

/** A stand-in for sleap-io.js's DeferredPointLoader over `frames` frames. */
function fakeProject(frames = 400) {
  const loaded = new Set<object>();
  const listeners = new Set<(p: { done: boolean }) => void>();
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const done = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  done.catch(() => {});
  const labeledFrames = Array.from({ length: frames }, (_, i) => new FakeFrame(i));
  const requests: object[][] = [];
  class FakeLoader {
    settled = false;
    failed = false;
    cancelled = false;
    totalRows = frames;
    done = done;
    get loadedRows() {
      return loaded.size;
    }
    get isSettled() {
      return this.settled;
    }
    get isDone() {
      return this.settled && !this.failed && !this.cancelled;
    }
    onProgress(cb: (p: { done: boolean }) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }
    isLoaded(inst: object) {
      return loaded.has(inst);
    }
    areLoaded(insts: Iterable<object>) {
      return [...insts].every((i) => loaded.has(i));
    }
    prioritize(insts: Iterable<object>) {
      requests.push([...insts]);
    }
    cancel() {
      if (this.settled) return;
      this.settled = true;
      this.cancelled = true;
      reject(new Error("Reading the points was cancelled."));
    }
    released = false;
    release() {
      this.released = true;
      this.cancel();
    }
  }
  const loader = new FakeLoader();
  const labels = new FakeLabels(labeledFrames, loader) as unknown as Labels;
  return {
    labels,
    loader,
    requests,
    frame: (i: number) => labeledFrames[i],
    /** Read the poses of frames `[from, to)` and report it. */
    read(from: number, to: number) {
      for (let i = from; i < to; i += 1) loaded.add(labeledFrames[i].instances[0]);
      const finished = loaded.size === frames;
      for (const cb of [...listeners]) cb({ done: finished });
      if (finished) {
        loader.settled = true;
        resolve();
      }
    },
    fail(err: Error) {
      loader.settled = true;
      loader.failed = true;
      reject(err);
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Put `labels` in the store as the open project, on frame `i`. */
function openInStore(p: ReturnType<typeof fakeProject>, i = 0) {
  useAppStore.setState({
    labels: p.labels as never,
    labeledFrame: p.frame(i) as never,
    pointsLoad: null,
    hasChanges: false,
  });
}

describe("followPointsLoading", () => {
  beforeEach(() => {
    useAppStore.setState({ labels: null, labeledFrame: null, pointsLoad: null });
  });

  it("does nothing for a project read in full", () => {
    const labels = new FakeLabels([], null) as unknown as Labels;
    useAppStore.setState({ labels: labels as never, pointsLoad: { loaded: 1, total: 2 } });
    followPointsLoading(labels);
    expect(useAppStore.getState().pointsLoad).toBeNull();
    expect(pendingPointsLoader(labels)).toBeNull();
    expect(pointsPending()).toBe(false);
  });

  it("publishes progress and asks for the frames around the playhead first", () => {
    const p = fakeProject();
    openInStore(p, 100);
    followPointsLoading(p.labels);
    expect(useAppStore.getState().pointsLoad).toEqual({ loaded: 0, total: 400 });
    expect(pointsPending()).toBe(true);
    expect(framePointsLoaded(p.labels, p.frame(100) as never)).toBe(false);

    // The frame on screen first, then what follows it, then a little behind.
    const first = p.requests[p.requests.length - 1];
    expect(first[0]).toBe(p.frame(100).instances[0]);
    expect(first[1]).toBe(p.frame(101).instances[0]);
    expect(first).toContain(p.frame(99).instances[0]);
    expect(first).not.toContain(p.frame(0).instances[0]);

    // Moving the playhead asks again, from the new frame.
    useAppStore.setState({ labeledFrame: p.frame(300) as never });
    const next = p.requests[p.requests.length - 1];
    expect(next[0]).toBe(p.frame(300).instances[0]);
    p.loader.cancel();
  });

  it("repaints when the frame on screen gets its poses, and only then", () => {
    const p = fakeProject();
    openInStore(p, 100);
    followPointsLoading(p.labels);
    const before = useAppStore.getState().overlayVersion;
    p.read(0, 50); // another part of the file
    expect(useAppStore.getState().overlayVersion).toBe(before);
    p.read(100, 101); // the frame on screen
    expect(useAppStore.getState().overlayVersion).toBe(before + 1);
    p.read(101, 150);
    expect(useAppStore.getState().overlayVersion).toBe(before + 1);
    expect(framePointsLoaded(p.labels, p.frame(100) as never)).toBe(true);
    p.loader.cancel();
  });

  it("clears the indicator and refreshes derived data when everything is read", async () => {
    const p = fakeProject(10);
    openInStore(p, 0);
    followPointsLoading(p.labels);
    const { editSeq, overlayVersion } = useAppStore.getState();
    p.read(0, 10);
    await tick();
    const st = useAppStore.getState();
    expect(st.pointsLoad).toBeNull();
    expect(st.editSeq).toBe(editSeq + 1);
    expect(st.overlayVersion).toBeGreaterThan(overlayVersion);
    // Reading the poses is not an edit.
    expect(st.hasChanges).toBe(false);
    expect(pointsPending()).toBe(false);
  });

  it("stops the read and frees the poses when another project replaces this one", async () => {
    const p = fakeProject();
    openInStore(p, 0);
    followPointsLoading(p.labels);
    const other = new FakeLabels([], null) as unknown as Labels;
    useAppStore.setState({ labels: other as never, labeledFrame: null });
    expect(p.loader.cancelled).toBe(true);
    expect(p.loader.released).toBe(true);
    await tick();
    // The old project's end is not reported against the new one.
    expect(useAppStore.getState().labels).toBe(other as never);
    expect(useAppStore.getState().pointsLoad).toBeNull();
  });

  it("frees the poses of a fully read project too, once it is replaced", async () => {
    const p = fakeProject(10);
    openInStore(p, 0);
    followPointsLoading(p.labels);
    p.read(0, 10);
    await tick();
    expect(p.loader.released).toBe(false); // still the open project
    useAppStore.setState({ labels: null, labeledFrame: null });
    expect(p.loader.released).toBe(true);
  });
});

describe("waitForPoints", () => {
  beforeEach(() => {
    useAppStore.setState({ labels: null, labeledFrame: null, pointsLoad: null });
  });

  it("is immediate without pending poses", async () => {
    expect(await waitForPoints("Saving")).toBe(true);
  });

  it("waits for the rest of the poses", async () => {
    const p = fakeProject(10);
    openInStore(p, 0);
    followPointsLoading(p.labels);
    const outcome: { ok: boolean | null } = { ok: null };
    void waitForPoints("Saving").then((ok) => {
      outcome.ok = ok;
    });
    await tick();
    expect(outcome.ok).toBeNull();
    p.read(0, 10);
    await tick();
    await tick();
    expect(outcome.ok).toBe(true);
  });

  it("is false when the read failed: the caller must not go on", async () => {
    const p = fakeProject(10);
    openInStore(p, 0);
    followPointsLoading(p.labels);
    const waiting = waitForPoints("Exporting");
    p.fail(new Error("link down"));
    expect(await waiting).toBe(false);
    // And stays false for later attempts: the labels are incomplete.
    expect(pointsPending()).toBe(true);
    expect(await waitForPoints("Saving")).toBe(false);
  });
});
