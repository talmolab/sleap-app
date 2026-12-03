/**
 * The fast in-place save (`saveLabelsInPlace`) patches only the label tables.
 * Its io gate (`checkInPlaceWritable`) does not look at boxes, centroids,
 * masks, ROIs, label images, identities or sessions, and its contract leaves
 * keeping edits to those off the in-place path to the app. These tests:
 *
 *  1. confirm the bug: a box-only edit leaves every input the io gate sees
 *     unchanged, so the gate passes and the box would never be written;
 *  2. check the app-side fingerprint (`inPlaceSaveGuard.ts`) that closes it;
 *  3. check the desktop save routing in `saveProjectAsSlp`: a box-only edit
 *     takes the full re-save, a pose-only edit still takes the in-place path,
 *     and undo/redo of a box edit after a save takes the full re-save.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "../bun-test";
import {
  Labels,
  LabeledFrame,
  Instance,
  Video,
  Skeleton,
  Track,
  UserBoundingBox,
  UserCentroid,
  buildExpectedSidecars,
  buildLabelTableUpdate,
  checkInPlaceWritable,
  type LabelTableUpdate,
  type OnDiskTables,
} from "@talmolab/sleap-io.js";

// --- mocks for the routing tests (the io library itself stays real) ---------
type InPlaceResult = { ok: true } | { ok: false; reason: string };
let inPlaceResult: InPlaceResult = { ok: true };
const saveLabelsInPlaceMock = vi.fn(async () => inPlaceResult);
const saveEmbeddedPkgStreamingMock = vi.fn(async () => {});
const writeFileMock = vi.fn(async () => {});
// Above the streaming threshold: the full re-save is the (mocked) streaming
// writer, so these tests never serialize a real file.
const fileSizeMock = vi.fn(async () => 4 * 1024 * 1024 * 1024);
const toastErrorMock = vi.fn();

vi.mock("@/lib/saveLabelsInPlace", () => ({
  saveLabelsInPlace: saveLabelsInPlaceMock,
}));
vi.mock("@/lib/saveEmbeddedPkgStreaming", () => ({
  saveEmbeddedPkgStreaming: saveEmbeddedPkgStreamingMock,
  tempPathFor: (p: string) => `${p}.sleap-tmp`,
}));
vi.mock("@/lib/nativeRange", () => ({
  fileSize: fileSizeMock,
  readRange: vi.fn(),
}));
vi.mock("@/lib/nativeWrite", () => ({
  renameFile: vi.fn(async () => {}),
  removeFile: vi.fn(async () => {}),
  withNativeWriteHandle: <T,>(work: () => Promise<T>) => work(),
}));
vi.mock("@/platform/index", () => ({
  isTauri: true,
  consumeLastBrowserFileHandle: () => null,
  getPlatform: async () => ({
    isTauri: true,
    writeFile: writeFileMock,
    showSaveDialog: vi.fn(async () => null),
  }),
}));
vi.mock("@/lib/notify", () => ({
  toast: { success: vi.fn(), error: toastErrorMock, info: vi.fn(), warning: vi.fn() },
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

// Imported after the mocks are registered (bun's mock.module isn't hoisted).
let saveProjectAsSlp: typeof import("@/lib/saveProject").saveProjectAsSlp;
let guard: typeof import("@/lib/inPlaceSaveGuard");
let useAppStore: typeof import("@/stores/appStore").useAppStore;
let CommandContext: typeof import("@/commands/CommandContext").CommandContext;
let bbox: typeof import("@/commands/bboxCommands");
let edit: typeof import("@/commands/editCommands");

beforeAll(async () => {
  ({ saveProjectAsSlp } = await import("@/lib/saveProject"));
  guard = await import("@/lib/inPlaceSaveGuard");
  ({ useAppStore } = await import("@/stores/appStore"));
  ({ CommandContext } = await import("@/commands/CommandContext"));
  bbox = await import("@/commands/bboxCommands");
  edit = await import("@/commands/editCommands");
});

const PATH = "/proj.pkg.slp";

interface Project {
  labels: Labels;
  video: Video;
  lf0: LabeledFrame;
  lf1: LabeledFrame;
  a: Instance;
  b: Instance;
}

/** An embedded project: frame 0 holds instance A, frame 1 holds instance B. */
function makeProject(): Project {
  const sk = new Skeleton({ nodes: ["head", "tail"], name: "s" });
  const video = new Video({
    filename: PATH,
    embedded: true,
    backendMetadata: { shape: [10, 64, 64, 1] },
    openBackend: false,
  });
  const track = new Track("t");
  const a = Instance.fromArray([[1, 1], [2, 2]], sk);
  const b = Instance.fromArray([[5, 5], [6, 6]], sk);
  a.track = track;
  b.track = track;
  const lf0 = new LabeledFrame({ video, frameIdx: 0, instances: [a] });
  const lf1 = new LabeledFrame({ video, frameIdx: 1, instances: [b] });
  const labels = new Labels({
    labeledFrames: [lf0, lf1],
    skeletons: [sk],
    videos: [video],
    tracks: [track],
  });
  return { labels, video, lf0, lf1, a, b };
}

/** Open `p` as the store's project at PATH, on `frameIdx`. */
function open(p: Project, frameIdx = 0): void {
  const store = useAppStore.getState();
  store.setLabels(p.labels, "proj.pkg.slp", PATH);
  store.setVideo(p.video);
  store.setFrameIdx(frameIdx);
  store.setLabeledFrame(frameIdx === 0 ? p.lf0 : p.lf1);
}

/** The on-disk table layouts an in-place save would probe, for `update`
 *  (chunked, so row-count changes are allowed). */
function onDiskFor(update: LabelTableUpdate): OnDiskTables {
  const t = (table: { fields: readonly string[]; rows: unknown[] } | undefined) =>
    table
      ? { rows: table.rows.length, cols: table.fields.length, layout: "flat" as const, chunked: true }
      : undefined;
  return {
    frames: t(update.frames),
    instances: t(update.instances),
    points: t(update.points),
    predPoints: t(update.predPoints),
    negativeFrames: t(update.negativeFrames),
  };
}

function resetMocks(): void {
  inPlaceResult = { ok: true };
  for (const m of [
    saveLabelsInPlaceMock,
    saveEmbeddedPkgStreamingMock,
    writeFileMock,
    fileSizeMock,
    toastErrorMock,
  ]) {
    m.mockClear();
  }
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  resetMocks();
});

describe("the bug: the io gate alone lets a box-only edit through", () => {
  it("a box drawn on an already-labeled frame leaves every gate input unchanged", async () => {
    const p = makeProject();
    open(p);
    // What the file holds (what saveLabelsInPlace would probe).
    const before = buildLabelTableUpdate(p.labels);
    const onDiskSidecars = buildExpectedSidecars(p.labels);

    const ctx = new CommandContext();
    await ctx.execute(bbox.AddBbox, { x1: 0, y1: 0, x2: 10, y2: 10, instance: p.a });
    expect(p.lf0.bboxes).toHaveLength(1);

    const after = buildLabelTableUpdate(p.labels);
    expect(after.frames.rows).toEqual(before.frames.rows);
    expect(after.instances.rows).toEqual(before.instances.rows);
    expect(after.points.rows).toEqual(before.points.rows);
    expect(buildExpectedSidecars(p.labels)).toEqual(onDiskSidecars);
    // So the gate says "writable" — and the in-place save would drop the box.
    expect(
      checkInPlaceWritable(after, onDiskFor(before), {
        onDisk: onDiskSidecars,
        expected: buildExpectedSidecars(p.labels),
      }),
    ).toEqual({ ok: true });

    // The app guard refuses it.
    const p2 = makeProject();
    guard.recordOnDiskBaseline(p2.labels, PATH);
    p2.lf0.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10, instance: p2.a }));
    expect(guard.inPlaceSaveBlocker(p2.labels, PATH)).not.toBeNull();
  });
});

describe("outOfTableFingerprint", () => {
  it("is unchanged by pose edits that keep instance indices", () => {
    const p = makeProject();
    p.lf1.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 9, y2: 9, instance: p.b }));
    const fp = guard.outOfTableFingerprint(p.labels);
    p.a.points[0].xy = [30, 40];
    p.b.points[1].visible = false;
    expect(guard.outOfTableFingerprint(p.labels)).toBe(fp);
  });

  it("is unchanged when instances are added or removed in a project with no annotations", () => {
    const p = makeProject();
    const fp = guard.outOfTableFingerprint(p.labels);
    p.lf0.instances.splice(0, 1);
    expect(guard.outOfTableFingerprint(p.labels)).toBe(fp);
  });

  it("changes when a box is added, moved, relinked or deleted", () => {
    const p = makeProject();
    const fps = [guard.outOfTableFingerprint(p.labels)];
    const box = new UserBoundingBox({ x1: 0, y1: 0, x2: 9, y2: 9, instance: p.b });
    p.lf1.bboxes.push(box);
    fps.push(guard.outOfTableFingerprint(p.labels));
    box.x2 = 12;
    fps.push(guard.outOfTableFingerprint(p.labels));
    box.instance = null;
    fps.push(guard.outOfTableFingerprint(p.labels));
    p.lf1.bboxes.splice(0, 1);
    // Back to no boxes: same as the start, and every step in between differs.
    expect(guard.outOfTableFingerprint(p.labels)).toBe(fps[0]);
    expect(new Set(fps).size).toBe(fps.length);
  });

  it("changes when a centroid is edited", () => {
    const p = makeProject();
    const c = new UserCentroid({ x: 3, y: 4 });
    p.lf0.centroids.push(c);
    const fp = guard.outOfTableFingerprint(p.labels);
    c.x = 5;
    expect(guard.outOfTableFingerprint(p.labels)).not.toBe(fp);
  });

  it("changes when a pose edit shifts the global index a box links to", () => {
    // On disk a box stores its instance as a GLOBAL instance index. Deleting
    // instance A (frame 0) moves B from index 1 to 0, so the box on frame 1
    // would point at the wrong instance if the bboxes dataset weren't rewritten.
    const p = makeProject();
    p.lf1.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 9, y2: 9, instance: p.b }));
    const fp = guard.outOfTableFingerprint(p.labels);
    p.lf0.instances.splice(0, 1);
    expect(guard.outOfTableFingerprint(p.labels)).not.toBe(fp);
  });

  it("changes when an instance's category or identity link changes", () => {
    const p = makeProject();
    const fp = guard.outOfTableFingerprint(p.labels);
    p.a.category = "mouse";
    expect(guard.outOfTableFingerprint(p.labels)).not.toBe(fp);
  });
});

describe("inPlaceSaveBlocker", () => {
  it("refuses with no baseline, or a baseline for another file", () => {
    const p = makeProject();
    expect(guard.inPlaceSaveBlocker(p.labels, PATH)).not.toBeNull();
    guard.recordOnDiskBaseline(p.labels, "/other.pkg.slp");
    expect(guard.inPlaceSaveBlocker(p.labels, PATH)).not.toBeNull();
    guard.recordOnDiskBaseline(p.labels, PATH);
    expect(guard.inPlaceSaveBlocker(p.labels, PATH)).toBeNull();
  });
});

describe("saveProjectAsSlp — in-place routing with annotation edits", () => {
  /** Saved via the fast in-place path? (Otherwise: the full re-save.) */
  function lastSave(): "in-place" | "full" {
    const inPlace = saveLabelsInPlaceMock.mock.calls.length > 0;
    const full = saveEmbeddedPkgStreamingMock.mock.calls.length > 0;
    expect(inPlace !== full).toBe(true);
    return inPlace ? "in-place" : "full";
  }

  async function save(labels: Labels): Promise<"in-place" | "full"> {
    resetMocks();
    await saveProjectAsSlp(labels, "proj.pkg.slp");
    expect(toastErrorMock).not.toHaveBeenCalled();
    return lastSave();
  }

  it("a box-only edit routes to the full re-save", async () => {
    const p = makeProject();
    guard.recordOnDiskBaseline(p.labels, PATH); // as loadProjectFromPath does
    open(p);
    const ctx = new CommandContext();
    await ctx.execute(bbox.AddBbox, { x1: 0, y1: 0, x2: 10, y2: 10, instance: p.a });

    expect(await save(p.labels)).toBe("full");
    // The full re-save wrote the box, so the next pose-only save can go fast.
    useAppStore.getState().setInstance(p.a);
    await ctx.execute(edit.SetPointLocation, { nodeIdx: 0, x: 7, y: 8 });
    expect(await save(p.labels)).toBe("in-place");
  });

  it("moving an existing box routes to the full re-save", async () => {
    const p = makeProject();
    p.lf0.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10, instance: p.a }));
    guard.recordOnDiskBaseline(p.labels, PATH);
    open(p);
    const ctx = new CommandContext();
    await ctx.execute(bbox.SetBboxGeometry, { index: 0, x1: 2, y1: 2, x2: 12, y2: 12 });
    expect(await save(p.labels)).toBe("full");
  });

  it("a pose-only edit still takes the in-place path (even with boxes in the project)", async () => {
    const p = makeProject();
    p.lf1.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 9, y2: 9, instance: p.b }));
    guard.recordOnDiskBaseline(p.labels, PATH);
    open(p);
    useAppStore.getState().setInstance(p.a);
    const ctx = new CommandContext();
    await ctx.execute(edit.SetPointLocation, { nodeIdx: 0, x: 7, y: 8 });

    expect(await save(p.labels)).toBe("in-place");
    expect((saveLabelsInPlaceMock.mock.calls as unknown[][])[0][1]).toBe(PATH);
  });

  it("deleting an instance that shifts a box's instance index routes to the full re-save", async () => {
    const p = makeProject();
    p.lf1.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 9, y2: 9, instance: p.b }));
    guard.recordOnDiskBaseline(p.labels, PATH);
    open(p);
    useAppStore.getState().setInstance(p.a);
    const ctx = new CommandContext();
    await ctx.execute(edit.DeleteSelectedInstance);
    expect(p.lf0.instances).toHaveLength(0);
    expect(await save(p.labels)).toBe("full");
  });

  it("undo and redo of a box edit after a save route to the full re-save", async () => {
    const p = makeProject();
    guard.recordOnDiskBaseline(p.labels, PATH);
    open(p);
    const ctx = new CommandContext();
    await ctx.execute(bbox.AddBbox, { x1: 0, y1: 0, x2: 10, y2: 10, instance: p.a });
    expect(await save(p.labels)).toBe("full"); // disk now has the box

    expect(ctx.undo()).toBe(true);
    expect(p.lf0.bboxes).toHaveLength(0);
    expect(await save(p.labels)).toBe("full"); // disk must lose the box

    expect(ctx.redo()).toBe(true);
    expect(p.lf0.bboxes).toHaveLength(1);
    expect(await save(p.labels)).toBe("full"); // disk must get it back

    // Nothing changed since: the fast path is fine again.
    expect(await save(p.labels)).toBe("in-place");
  });

  it("labels with no on-disk baseline (e.g. a restored draft) take the full re-save first", async () => {
    const p = makeProject();
    open(p);
    expect(await save(p.labels)).toBe("full");
    expect(await save(p.labels)).toBe("in-place");
  });

  it("a failed in-place gate after a clean guard still falls back to the full re-save", async () => {
    const p = makeProject();
    guard.recordOnDiskBaseline(p.labels, PATH);
    open(p);
    resetMocks();
    inPlaceResult = { ok: false, reason: "tracks changed" };
    await saveProjectAsSlp(p.labels, "proj.pkg.slp");
    expect(saveLabelsInPlaceMock).toHaveBeenCalledTimes(1);
    expect(saveEmbeddedPkgStreamingMock).toHaveBeenCalledTimes(1);
  });
});
