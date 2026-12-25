/**
 * Per-point metadata (SLP format 3.0 `instance.pointMetadata`: one value per
 * point, by key) follows the points through every app path that copies an
 * instance or rebuilds its points:
 *   - skeleton edits (add / delete / rename node, Open Skeleton remap,
 *     template, delete skeleton) and their undo / redo,
 *   - a prediction becoming a user instance (each accept path),
 *   - the "unify" skeleton merge of another project,
 *   - the autosave journal,
 *   - undo snapshots (columns deep-copied).
 * sleap-io.js refuses to save a column whose length differs from the point
 * count, so most cases end with a real save and read back.
 */
import { beforeEach, describe, expect, it, vi } from "../bun-test";
import {
  Instance,
  LabeledFrame,
  Labels,
  PredictedInstance,
  Skeleton,
  Video,
  loadSlp,
  saveSlpToBytes,
  type PointMetadata,
} from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import { useAppStore } from "@/stores/appStore";
import {
  AddNodeCommand,
  DeleteNodeCommand,
  DeleteSkeletonCommand,
  LoadSkeletonTemplateCommand,
  OpenSkeletonCommand,
  RenameNodeCommand,
  installSkeletonUndoInterceptor,
} from "@/commands/skeletonCommands";
import {
  AddInstancesFromAllPredictions,
  ConvertPredictionToInstance,
  CopyInstance,
  PasteInstance,
  ToggleNodeVisibility,
} from "@/commands/editCommands";
import { AcceptCorrectedPrediction } from "@/commands/proposalCommands";
import { MergeConflictsCommand } from "@/commands/mergeConflictCommands";
import { userInstanceFromPrediction } from "@/lib/acceptPredictions";
import { placeInstance } from "@/lib/instancePlacement";
import { SKELETON_TEMPLATES } from "@/lib/skeletonTemplates";
import {
  applyDeltas,
  buildBaseIndex,
  decodeJournal,
  decodePointMetadata,
  encodeFrameDelta,
  encodePointMetadata,
  frameDeltaToRecord,
  type FrameDelta,
} from "@/lib/autosaveJournal";

vi.mock("@/lib/platform", () => ({ isTauri: false, isMac: false, modKey: "Ctrl" }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

type Value = boolean | number | string | null;

const NODES = ["a", "b", "c", "d"];

/**
 * Mixed-kind columns for nodes a, b, c, d: float (NaN gap), int, bool and
 * string (null gaps), and `onlyB`, which only node b holds.
 */
function sampleColumns(): PointMetadata {
  return {
    conf: new Float64Array([0.5, Number.NaN, 0.25, 0.75]),
    count: [1, 2, null, 4],
    ok: [true, false, null, true],
    tag: ["ta", null, "tc", "td"],
    onlyB: [null, "xb", null, null],
  };
}

/** The value each node of the sample holds for `key` (null: none). */
function expectedByNode(key: string): Record<string, Value> {
  const col = sampleColumns()[key];
  return Object.fromEntries(NODES.map((n, i) => [n, normalize(col[i])]));
}

/** `values` without node b's entry. */
function withoutB(values: Record<string, Value>): Record<string, Value> {
  return Object.fromEntries(Object.entries(values).filter(([node]) => node !== "b"));
}

function normalize(v: unknown): Value {
  if (v === undefined || v === null) return null;
  if (typeof v === "number" && Number.isNaN(v)) return null;
  return v as Value;
}

/** `inst`'s values for `key` by node name, or undefined when it lacks the key. */
function byNode(inst: Instance, key: string): Record<string, Value> | undefined {
  const col = inst.pointMetadata?.[key];
  if (!col) return undefined;
  const names = inst.skeleton.nodeNames;
  expect(col.length).toBe(inst.points.length);
  return Object.fromEntries(names.map((n, i) => [n, normalize(col[i])]));
}

function makeVideo(filename = "clip.mp4"): Video {
  return new Video({ filename, openBackend: false, backendMetadata: { shape: [10, 64, 64, 1] } });
}

function userInstance(skeleton: Skeleton, dx = 0): Instance {
  return Instance.fromNumpy({
    pointsData: skeleton.nodeNames.map((_, i) => [10 + dx + i, 20 + i]),
    skeleton,
  });
}

function prediction(skeleton: Skeleton, dx = 0): PredictedInstance {
  return PredictedInstance.fromNumpy({
    pointsData: skeleton.nodeNames.map((_, i) => [10 + dx + i, 20 + i, 0.9]),
    skeleton,
    score: 0.8,
  });
}

/** Save to SLP bytes with sleap-io.js and read them back. */
async function roundTrip(labels: Labels): Promise<Labels> {
  const bytes = await saveSlpToBytes(labels, { slpVersion: "v3" });
  return loadSlp(bytes.slice().buffer, { openVideos: false });
}

/** A one-frame project with one user instance holding the sample columns. */
function setupProject() {
  useAppStore.setState(useAppStore.getInitialState());
  const skeleton = new Skeleton({ nodes: NODES, name: "s" });
  const video = makeVideo();
  const inst = userInstance(skeleton);
  inst.pointMetadata = sampleColumns();
  const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
  const labels = new Labels({ videos: [video], skeletons: [skeleton], labeledFrames: [lf] });
  useAppStore.getState().setLabels(labels, "project.slp");
  useAppStore.setState({ video, frameIdx: 0, labeledFrame: lf, skeleton });
  const ctx = new CommandContext();
  installSkeletonUndoInterceptor(ctx);
  return { ctx, labels, skeleton, video, lf, inst };
}

const KEYS = ["conf", "count", "ok", "tag", "onlyB"];

describe("skeleton edits move per-point metadata with the points", () => {
  beforeEach(() => useAppStore.setState(useAppStore.getInitialState()));

  it("AddNode: old nodes keep their values, the new node has none; saves; undo/redo", async () => {
    const { ctx, labels, inst } = setupProject();
    await ctx.execute(AddNodeCommand, { name: "e" });

    expect(inst.points.length).toBe(5);
    for (const key of KEYS) expect(byNode(inst, key)).toEqual({ ...expectedByNode(key), e: null });

    const back = await roundTrip(labels);
    const r = back.labeledFrames[0].instances[0];
    expect(r.skeleton.nodeNames).toEqual([...NODES, "e"]);
    for (const key of KEYS) expect(byNode(r, key)).toEqual({ ...expectedByNode(key), e: null });
    expect(r.pointMetadata.conf).toBeInstanceOf(Float64Array);

    expect(ctx.undo()).toBe(true);
    const undone = labels.labeledFrames[0].instances[0];
    expect(undone.points.length).toBe(4);
    for (const key of KEYS) expect(byNode(undone, key)).toEqual(expectedByNode(key));
    await roundTrip(labels);

    expect(ctx.redo()).toBe(true);
    const redone = labels.labeledFrames[0].instances[0];
    expect(redone.points.length).toBe(5);
    for (const key of KEYS) expect(byNode(redone, key)).toEqual({ ...expectedByNode(key), e: null });
    await roundTrip(labels);
  });

  it("DeleteNode: the node's values go with it, a key only it held is dropped; undo", async () => {
    const { ctx, labels, inst } = setupProject();
    await ctx.execute(DeleteNodeCommand, { nodeIdx: 1 }); // b

    expect(byNode(inst, "conf")).toEqual(withoutB(expectedByNode("conf")));
    expect(inst.pointMetadata.onlyB).toBeUndefined();

    const r = (await roundTrip(labels)).labeledFrames[0].instances[0];
    expect(r.skeleton.nodeNames).toEqual(["a", "c", "d"]);
    for (const key of ["conf", "count", "ok", "tag"]) {
      expect(byNode(r, key)).toEqual(withoutB(expectedByNode(key)));
    }
    expect(r.pointMetadata.onlyB).toBeUndefined();

    expect(ctx.undo()).toBe(true);
    const undone = labels.labeledFrames[0].instances[0];
    for (const key of KEYS) expect(byNode(undone, key)).toEqual(expectedByNode(key));
    await roundTrip(labels);
  });

  it("RenameNode keeps every value on the renamed node", async () => {
    const { ctx, labels } = setupProject();
    await ctx.execute(RenameNodeCommand, { nodeIdx: 0, newName: "a2" });
    const r = (await roundTrip(labels)).labeledFrames[0].instances[0];
    const { a, ...rest } = expectedByNode("tag");
    expect(byNode(r, "tag")).toEqual({ a2: a, ...rest });
  });

  it("Open Skeleton: reorder, link (rename), add and drop nodes; saves; undo", async () => {
    const { ctx, labels, inst } = setupProject();
    // New order d, A (linked to old a), e (new), c. b is dropped.
    const newSkeleton = new Skeleton({ nodes: ["d", "A", "e", "c"], name: "s2" });
    await ctx.execute(OpenSkeletonCommand, { newSkeleton, linkMap: new Map([["A", "a"]]) });

    const want = (key: string) => {
      const old = expectedByNode(key);
      return { d: old.d, A: old.a, e: null, c: old.c };
    };
    for (const key of ["conf", "count", "ok", "tag"]) expect(byNode(inst, key)).toEqual(want(key));
    expect(inst.pointMetadata.onlyB).toBeUndefined();

    const r = (await roundTrip(labels)).labeledFrames[0].instances[0];
    expect(r.skeleton.nodeNames).toEqual(["d", "A", "e", "c"]);
    for (const key of ["conf", "count", "ok", "tag"]) expect(byNode(r, key)).toEqual(want(key));

    expect(ctx.undo()).toBe(true);
    const undone = labels.labeledFrames[0].instances[0];
    for (const key of KEYS) expect(byNode(undone, key)).toEqual(expectedByNode(key));
    await roundTrip(labels);
  });

  it("a skeleton template and Delete Skeleton leave no per-point metadata; both save", async () => {
    const { ctx, labels } = setupProject();
    await ctx.execute(LoadSkeletonTemplateCommand, { templateId: Object.keys(SKELETON_TEMPLATES)[0] });
    expect(labels.labeledFrames[0].instances[0].pointMetadata).toEqual({});
    await roundTrip(labels);

    const second = setupProject();
    await second.ctx.execute(DeleteSkeletonCommand);
    expect(second.inst.pointMetadata).toEqual({});
    await roundTrip(second.labels);
  });
});

describe("a prediction becoming a user instance copies its per-point metadata", () => {
  function setupPrediction() {
    const project = setupProject();
    const pred = prediction(project.skeleton, 30);
    pred.pointMetadata = sampleColumns();
    pred.metadata = { model: "m1" };
    project.lf.instances = [pred];
    useAppStore.setState({ labeledFrame: project.lf, instance: null });
    return { ...project, pred };
  }

  /** The user instance holds a copy of the prediction's columns and metadata. */
  function expectCopied(user: Instance, pred: PredictedInstance) {
    expect(user).not.toBeInstanceOf(PredictedInstance);
    expect(user.fromPredicted).toBe(pred);
    expect(user.metadata).toEqual({ model: "m1" });
    for (const key of KEYS) {
      expect(byNode(user, key)).toEqual(expectedByNode(key));
      expect(user.pointMetadata[key]).not.toBe(pred.pointMetadata[key]);
    }
    expect(user.pointMetadata.conf).toBeInstanceOf(Float64Array);
  }

  async function expectSaved(labels: Labels) {
    const r = (await roundTrip(labels)).labeledFrames[0];
    const user = r.instances.find((i) => !(i instanceof PredictedInstance))!;
    for (const key of KEYS) expect(byNode(user, key)).toEqual(expectedByNode(key));
  }

  it("ConvertPredictionToInstance (double-click)", async () => {
    const { ctx, labels, lf, pred } = setupPrediction();
    await ctx.execute(ConvertPredictionToInstance, { instanceIdx: 0 });
    expectCopied(lf.userInstances[0], pred);
    await expectSaved(labels);
  });

  it("AddInstancesFromAllPredictions (accept the frame's predictions)", async () => {
    const { ctx, labels, lf, pred } = setupPrediction();
    await ctx.execute(AddInstancesFromAllPredictions);
    expectCopied(lf.userInstances[0], pred);
    await expectSaved(labels);
  });

  it("AcceptCorrectedPrediction (AI agent correction)", async () => {
    const { ctx, labels, lf, pred } = setupPrediction();
    await ctx.execute(AcceptCorrectedPrediction, { instance: pred, nodes: { 0: [5, 6] } });
    expectCopied(lf.userInstances[0], pred);
    await expectSaved(labels);
  });

  it("the prediction placement method and userInstanceFromPrediction", () => {
    const { skeleton, video, pred } = setupPrediction();
    expectCopied(placeInstance("prediction", skeleton, video, [pred], null), pred);
    expectCopied(userInstanceFromPrediction(pred), pred);
  });

  it("Copy / Paste onto another skeleton keeps the columns with the copied points", async () => {
    const { ctx, labels, inst } = setupProject();
    useAppStore.setState({ instance: inst });
    await ctx.execute(CopyInstance);
    const other = new Skeleton({ nodes: ["x", "y"], name: "other" });
    useAppStore.setState({ labels: new Labels({ videos: labels.videos, skeletons: [other] }), skeleton: other });
    await ctx.execute(PasteInstance);
    const pasted = useAppStore.getState().instance!;
    expect(pasted.points.length).toBe(4);
    // The points are copied in order, so the columns are too.
    expect(byNode(pasted, "tag")).toBeDefined();
  });
});

describe("the unify skeleton merge aligns both sides' per-point metadata", () => {
  it("base [a,b,c,d] and donor [c,a,e] merge onto the node union and save", async () => {
    const { ctx, labels, video } = setupProject();
    const donorSkel = new Skeleton({ nodes: ["c", "a", "e"], name: "donor" });
    const donorInst = userInstance(donorSkel, 40);
    donorInst.pointMetadata = {
      conf: new Float64Array([0.1, Number.NaN, 0.3]),
      side: ["dc", "da", "de"],
    };
    const donor = new Labels({
      videos: [makeVideo()],
      skeletons: [donorSkel],
      labeledFrames: [new LabeledFrame({ video: makeVideo(), frameIdx: 3, instances: [donorInst] })],
    });
    donor.labeledFrames[0].video = donor.videos[0];

    await ctx.execute(MergeConflictsCommand, { other: donor, resolutions: [], skeletonMode: "unify" });

    const unified = labels.skeletons[0].nodeNames;
    expect([...unified].sort()).toEqual(["a", "b", "c", "d", "e"]);
    const check = (l: Labels) => {
      const baseInst = l.find({ video: l.videos[0], frameIdx: 0 })[0].instances[0];
      const fromDonor = l.labeledFrames.find((f) => f.frameIdx === 3)!.instances[0];
      expect(byNode(baseInst, "tag")).toEqual({ ...expectedByNode("tag"), e: null });
      expect(byNode(baseInst, "onlyB")).toEqual({ ...expectedByNode("onlyB"), e: null });
      expect(byNode(fromDonor, "conf")).toEqual({ a: null, b: null, c: 0.1, d: null, e: 0.3 });
      expect(byNode(fromDonor, "side")).toEqual({ a: "da", b: null, c: "dc", d: null, e: "de" });
    };
    check(labels);
    expect(video).toBe(labels.videos[0]);
    check(await roundTrip(labels));

    // Undo puts the base back on its own skeleton, columns included.
    expect(ctx.undo()).toBe(true);
    const undone = labels.find({ video, frameIdx: 0 })[0].instances[0];
    for (const key of KEYS) expect(byNode(undone, key)).toEqual(expectedByNode(key));
    await roundTrip(labels);
  });
});

describe("the autosave journal keeps per-point metadata exactly", () => {
  it("round-trips every column kind, NaN and null gaps, and ±Infinity", () => {
    const md: PointMetadata = {
      f: new Float64Array([1, Number.NaN, 2.5, Infinity]),
      whole: new Float64Array([1, 2, 3, 4]),
      i: [1, null, 3, -4],
      mixed: [1, 2.5, undefined, Number.NaN],
      b: [true, false, null, true],
      s: ["x", "", null, "z"],
      inf: [-Infinity, 1.5, null, Infinity],
    };
    const json = JSON.parse(JSON.stringify(encodePointMetadata(md)));
    const out = decodePointMetadata(json, 4);
    expect(out.f).toBeInstanceOf(Float64Array);
    expect(Array.from(out.f)).toEqual([1, Number.NaN, 2.5, Infinity]);
    // A float column of whole numbers stays a Float64Array (it saves as float).
    expect(out.whole).toBeInstanceOf(Float64Array);
    expect(Array.from(out.whole)).toEqual([1, 2, 3, 4]);
    expect(out.i).toEqual([1, null, 3, -4]);
    expect(out.mixed).toEqual([1, 2.5, null, null]);
    expect(out.b).toEqual([true, false, null, true]);
    expect(out.s).toEqual(["x", "", null, "z"]);
    expect(out.inf).toEqual([-Infinity, 1.5, null, Infinity]);
  });

  it("drops a column that doesn't fit the instance instead of throwing", () => {
    const json = encodePointMetadata({ ok: [1, 2], bad: [1, 2, 3] });
    expect(decodePointMetadata(json, 2)).toEqual({ ok: [1, 2] });
    expect(decodePointMetadata({ junk: { k: "a", v: [1, "x"] } }, 2)).toEqual({});
  });

  it("a recovered frame keeps the columns and saves; older journals still replay", async () => {
    const { labels, lf, inst } = setupProject();
    const pred = prediction(inst.skeleton, 30);
    pred.pointMetadata = { p_vis: new Float64Array([0.9, 0.8, Number.NaN, 0.1]) };
    lf.instances.push(pred);
    const plain = userInstance(inst.skeleton, 60);
    lf.instances.push(plain);

    const delta = encodeFrameDelta(lf, buildBaseIndex(labels));
    // No `pm` for an instance without per-point metadata: journals of
    // ordinary projects don't grow.
    expect("pm" in delta.ins[2]).toBe(false);
    const { deltas } = decodeJournal(frameDeltaToRecord(delta));

    const base = new Labels({ videos: labels.videos, skeletons: labels.skeletons });
    applyDeltas(base, deltas);
    const [ru, rp, rplain] = base.labeledFrames[0].instances;
    for (const key of KEYS) expect(byNode(ru, key)).toEqual(expectedByNode(key));
    expect(rp.pointMetadata.p_vis).toBeInstanceOf(Float64Array);
    expect(Array.from(rp.pointMetadata.p_vis)).toEqual([0.9, 0.8, Number.NaN, 0.1]);
    expect(rplain.pointMetadata).toEqual({});

    const r = (await roundTrip(base)).labeledFrames[0].instances;
    for (const key of KEYS) expect(byNode(r[0], key)).toEqual(expectedByNode(key));
    expect(byNode(r[1], "p_vis")).toEqual({ a: 0.9, b: 0.8, c: null, d: 0.1 });

    // A journal written before `pm` existed restores without it.
    const old: FrameDelta = JSON.parse(JSON.stringify(delta));
    for (const ins of old.ins) delete ins.pm;
    const oldBase = new Labels({ videos: labels.videos, skeletons: labels.skeletons });
    applyDeltas(oldBase, [old]);
    expect(oldBase.labeledFrames[0].instances).toHaveLength(3);
    expect(oldBase.labeledFrames[0].instances[0].pointMetadata).toEqual({});
  });
});

describe("undo snapshots deep-copy per-point metadata", () => {
  it("an in-place edit of a live column after a command doesn't reach the undo state", async () => {
    const { ctx, labels, inst } = setupProject();
    useAppStore.setState({ instance: inst });
    await ctx.execute(ToggleNodeVisibility, { nodes: [{ instanceIdx: 0, nodeIdx: 0 }] });
    (inst.pointMetadata.conf as Float64Array)[0] = 99;
    (inst.pointMetadata.tag as Value[])[0] = "changed";

    expect(ctx.undo()).toBe(true);
    const undone = labels.labeledFrames[0].instances[0];
    expect(undone.pointMetadata.conf[0]).toBe(0.5);
    expect(undone.pointMetadata.tag[0]).toBe("ta");
    expect(undone.pointMetadata.conf).not.toBe(inst.pointMetadata.conf);
  });
});

describe("the AI agent's accept_predictions edit", () => {
  it("copies the prediction's per-point metadata to the user instance", async () => {
    const { registry } = await import("@/automation/tools");
    const { enabledLevels } = await import("@/automation/levels");
    const { loadFixtureWithOneInstance, predictionAt } = await import("./helpers/automationFixture");
    const { commandContext } = await import("@/commands/CommandContext");
    const project = loadFixtureWithOneInstance();
    commandContext.reset();
    const lf = project.labels.find({ video: project.video, frameIdx: 10 })[0];
    const pred = predictionAt(project.skeleton, 300, [0.9, 0.9, 0.9], 0.9);
    pred.pointMetadata = { p_vis: new Float64Array([0.9, Number.NaN, 0.4]), tag: ["n", null, "t"] };
    lf.instances.push(pred);

    const res = await registry.call("get_frame", { frame: 10 });
    const first = res.content.find((c) => c.type === "text");
    const text = first && first.type === "text" ? first.text : "";
    const predId = (JSON.parse(text).instances as { id: string }[])[1].id;
    await registry.call(
      "accept_predictions",
      { instances: [predId], reason: "synthetic" },
      { client: "test", levels: enabledLevels({ edit: true }) },
    );

    const user = lf.userInstances.find((u) => u.fromPredicted === pred)!;
    expect(byNode(user, "p_vis")).toEqual({ nose: 0.9, head: null, tail: 0.4 });
    expect(byNode(user, "tag")).toEqual({ nose: "n", head: null, tail: "t" });
    expect(user.pointMetadata.p_vis).not.toBe(pred.pointMetadata.p_vis);
    const r = (await roundTrip(project.labels)).find({ video: project.labels.videos[0], frameIdx: 10 })[0];
    const ru = r.userInstances.find((u) => byNode(u, "tag") !== undefined)!;
    expect(byNode(ru, "tag")).toEqual({ nose: "n", head: null, tail: "t" });
  });
});
