// Why: Edit tools change the user's labels directly and proposals change them once accepted; every change must be
// all-or-nothing, refuse stale ids, land as one undo step named after the AI agent, and undo cleanly.
import { describe, it, expect, beforeEach } from "../../bun-test";
import { Video } from "@talmolab/sleap-io.js";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { useProposalStore } from "@/stores/proposalStore";
import { changeState, useAiChangeStore } from "@/stores/aiChangeStore";
import { commandContext } from "@/commands/CommandContext";
import { registry } from "@/automation/tools";
import { enabledLevels } from "@/automation/levels";
import { AutomationError } from "@/automation/errors";
import { AiChangesDialog } from "@/components/dialogs/AiChangesDialog";
import { loadFixtureWithOneInstance, predictionAt } from "../helpers/automationFixture";

let project: ReturnType<typeof loadFixtureWithOneInstance>;
const EDIT = { client: "Cursor", levels: enabledLevels({ edit: true }) };

const json = (r: { content: { type: string; text?: string }[] }) => JSON.parse(r.content.find((c) => c.type === "text")!.text!);

async function code(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    return (e as AutomationError).code;
  }
  return null;
}

const frame = (f: number) => project.labels.find({ video: project.video, frameIdx: f })[0];
const ids = async (f: number) =>
  json(await registry.call("get_frame", { frame: f })).instances.map((i: { id: string }) => i.id) as string[];

beforeEach(async () => {
  useProposalStore.getState().clear();
  project = loadFixtureWithOneInstance();
  commandContext.reset();
  useAiChangeStore.getState().clear();
  await Promise.resolve();
});

describe("Edit tools", () => {
  it("are hidden and refused while the user has Edit off", async () => {
    const levels = enabledLevels({ edit: false });
    expect(registry.list(levels).some((t) => t.name === "set_nodes")).toBe(false);
    const [id] = await ids(10);
    expect(await code(() => registry.call("set_nodes", { instance: id, nodes: { nose: [1, 2] }, reason: "x" }, { levels }))).toBe("LEVEL_OFF");
  });

  it("set_nodes moves nodes as one undo step named after the AI agent", async () => {
    const [id] = await ids(10);
    const out = json(await registry.call("set_nodes", { instance: id, nodes: { nose: [50, 60], tail: null }, reason: "nose was on the ear" }, EDIT));
    expect(out.done).toEqual([`Move 2 node(s) of ${id}`]);
    const inst = frame(10).instances[0];
    expect(inst.points[0].xy).toEqual([50, 60]);
    expect(inst.points[2].visible).toBe(false);
    expect(commandContext.undoLabel).toBe('AI (says it\'s "Cursor"): nose was on the ear');
    commandContext.undo();
    expect(frame(10).instances[0].points[0].xy).toEqual([100, 100]);
    expect(frame(10).instances[0].points[2].visible).toBe(true);
  });

  // Why: a batch is all or nothing, and one Undo takes all of it back — including a frame it created.
  it("batch applies several edits as one step, and undo removes a frame it made", async () => {
    const [a, b] = await ids(20);
    const out = json(
      await registry.call(
        "batch",
        {
          edits: [
            { op: "add_instance", video: 0, frame: 50, nodes: { nose: [10, 10], head: [20, 20] }, track: "mouse-a" },
            { op: "set_track", instance: a, track: "mouse-a" },
            { op: "delete_instances", instances: [b] },
          ],
          reason: "label frame 50",
        },
        EDIT,
      ),
    );
    expect(out.done).toHaveLength(3);
    expect(frame(50).instances).toHaveLength(1);
    expect(frame(50).instances[0].track?.name).toBe("mouse-a");
    expect(frame(20).instances).toHaveLength(1);
    expect(frame(20).instances[0].track?.name).toBe("mouse-a");
    expect(project.labels.tracks.map((t) => t.name)).toEqual(["mouse-a"]);
    commandContext.undo();
    expect(frame(50)).toBeUndefined();
    expect(frame(20).instances).toHaveLength(2);
    expect(useAppStore.getState().labels!.tracks).toHaveLength(0);
  });

  // Why: an all-frames undo copy per AI call ran big projects out of memory (#487 measured seconds and
  // hundreds of MB per step); undo keeps only the frames the edit touched, and still undoes and redoes cleanly.
  it("undo keeps only the touched frames, and undo/redo restore them", async () => {
    const [a, b] = await ids(20);
    await registry.call(
      "batch",
      {
        edits: [
          { op: "add_instance", video: 0, frame: 50, nodes: { nose: [10, 10] } },
          { op: "delete_instances", instances: [b] },
          { op: "set_nodes", instance: a, nodes: { nose: [5, 6] } },
        ],
        reason: "x",
      },
      EDIT,
    );
    const stack = (commandContext as unknown as { undoStack: { allFrames: unknown; editedFrames: { frameIdx: number }[] }[] }).undoStack;
    const step = stack[stack.length - 1];
    expect(step.allFrames).toBeNull();
    expect(step.editedFrames.map((f) => f.frameIdx).sort((x, y) => x - y)).toEqual([20, 50]);
    const before = project.labels.labeledFrames.length;
    commandContext.undo();
    expect(frame(50)).toBeUndefined();
    expect(frame(20).instances).toHaveLength(2);
    expect(frame(10).instances.length).toBeGreaterThan(0);
    commandContext.redo();
    expect(frame(50).instances).toHaveLength(1);
    expect(frame(20).instances).toHaveLength(1);
    expect(frame(20).instances[0].points[0].xy).toEqual([5, 6]);
    expect(project.labels.labeledFrames.length).toBe(before);
  });

  // Why: a batch edit gets its single tool's checks — a string "false" must not mark a frame negative, a number must not become a track.
  it("batch checks each edit's fields like the single tools", async () => {
    const [a] = await ids(20);
    const call = (edits: unknown[]) => code(() => registry.call("batch", { edits, reason: "x" }, EDIT));
    expect(await call([{ op: "mark_negative", video: 0, frame: 70, negative: "false" }])).toBe("BAD_INPUT");
    expect(await call([{ op: "set_track", instance: a, track: 5 }])).toBe("BAD_INPUT");
    expect(await call([{ op: "set_nodes", instance: a }])).toBe("BAD_INPUT");
    expect(await call([{ op: "delete_instances", instances: [a], extra: 1 }])).toBe("BAD_INPUT");
    expect(frame(70)).toBeUndefined();
    expect(project.labels.tracks).toHaveLength(0);
    // add_instance may still say "no track" with null.
    await registry.call("batch", { edits: [{ op: "add_instance", video: 0, frame: 50, nodes: { nose: [10, 10] }, track: null }], reason: "x" }, EDIT);
    expect(frame(50).instances).toHaveLength(1);
  });

  // Why: each edit was checked against the project before the batch, so a batch could leave a "no animals" frame with
  // animals on it, and was refused where its own earlier edits made it fine.
  it("batch judges each edit by what the ones before it leave", async () => {
    const batch = (...edits: unknown[]) => code(() => registry.call("batch", { edits, reason: "x" }, EDIT));
    const add = (f: number) => ({ op: "add_instance", video: 0, frame: f, nodes: { nose: [10, 10] } });
    const neg = (f: number, negative: boolean) => ({ op: "mark_negative", video: 0, frame: f, negative });
    expect(await batch(neg(70, true), add(70))).toBe("BAD_INPUT");
    expect(await batch(add(70), neg(70, true))).toBe("BAD_INPUT");
    expect(frame(70)).toBeUndefined();
    const all = await ids(20);
    expect(await batch({ op: "delete_instances", instances: all.slice(0, 1) }, neg(20, true))).toBe("BAD_INPUT");
    expect(frame(20).instances).toHaveLength(2);

    expect(await batch({ op: "delete_instances", instances: all }, neg(20, true))).toBeNull();
    expect([frame(20).isNegative, frame(20).instances.length]).toEqual([true, 0]);
    expect(await batch(neg(20, false), add(20))).toBeNull();
    expect([frame(20).isNegative, frame(20).instances.length]).toEqual([false, 1]);
    // Emptying a frame and labeling it again in one batch must not lose the new label.
    expect(await batch({ op: "delete_instances", instances: await ids(20) }, add(20))).toBeNull();
    expect(frame(20).instances).toHaveLength(1);
  });

  // Why: an AI agent could make a track with a name of any length.
  it("limits track names", async () => {
    const [a] = await ids(20);
    const long = "x".repeat(101);
    expect(await code(() => registry.call("set_track", { instance: a, track: long, reason: "x" }, EDIT))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("batch", { edits: [{ op: "set_track", instance: a, track: long }], reason: "x" }, EDIT))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("propose_track_fix", { op: "assign", instances: [a], track: long, reason: "x" }, {}))).toBe("BAD_INPUT");
    await registry.call("set_track", { instance: a, track: "x".repeat(100), reason: "x" }, EDIT);
    await registry.call("set_track", { instance: a, track: null, reason: "x" }, EDIT);
  });

  it("changes nothing when any edit in a call is bad or stale", async () => {
    const [a] = await ids(20);
    const before = JSON.stringify(frame(20).instances.map((i) => i.points.map((p) => p.xy)));
    expect(
      await code(() =>
        registry.call("batch", { edits: [{ op: "set_nodes", instance: a, nodes: { nose: [1, 1] } }, { op: "delete_instances", instances: ["v0:f20:i9:abcdef"] }], reason: "x" }, EDIT),
      ),
    ).toBe("UNKNOWN_INSTANCE");
    expect(await code(() => registry.call("set_nodes", { instance: a, nodes: { snout: [1, 1] }, reason: "x" }, EDIT))).toBe("BAD_INPUT");
    expect(JSON.stringify(frame(20).instances.map((i) => i.points.map((p) => p.xy)))).toBe(before);
    expect(commandContext.undoLabel).toBeNull();
    // An id from before an edit no longer works once that pose changed.
    await registry.call("set_nodes", { instance: a, nodes: { nose: [5, 5] }, reason: "x" }, EDIT);
    expect(await code(() => registry.call("set_nodes", { instance: a, nodes: { nose: [6, 6] }, reason: "x" }, EDIT))).toBe("UNKNOWN_INSTANCE");
  });

  it("accept_predictions, add_instance's id, and mark_negative_frame", async () => {
    frame(10).instances.push(predictionAt(project.skeleton, 300, [0.9, 0.9, 0.9], 0.9));
    const pred = (await ids(10))[1];
    expect(pred).toMatch(/:p0:/);
    await registry.call("accept_predictions", { instances: [pred], reason: "looks right" }, EDIT);
    expect(frame(10).userInstances).toHaveLength(2);
    expect(frame(10).predictedInstances).toHaveLength(0);

    const added = json(await registry.call("add_instance", { video: 0, frame: 60, nodes: { head: [40, 40] }, reason: "missed mouse" }, EDIT));
    expect(added.instance).toMatch(/^v0:f60:i0:/);

    expect(await code(() => registry.call("mark_negative_frame", { video: 0, frame: 10, negative: true, reason: "x" }, EDIT))).toBe("BAD_INPUT");
    await registry.call("mark_negative_frame", { video: 0, frame: 70, negative: true, reason: "empty arena" }, EDIT);
    expect(frame(70).isNegative).toBe(true);
    expect(await code(() => registry.call("add_instance", { video: 0, frame: 70, nodes: { head: [1, 1] }, reason: "x" }, EDIT))).toBe("BAD_INPUT");
  });
});

describe("change proposals", () => {
  it("propose_instance waits for the user; Accept applies it as one named undo step", async () => {
    const out = json(
      await registry.call("propose_instance", { video: 0, frame: 50, nodes: { nose: [10, 10] }, reason: "unlabeled animal" }, { client: "Codex" }),
    );
    expect(out).toMatchObject({ status: "pending" });
    expect(frame(50)).toBeUndefined();
    const listed = json(await registry.call("list_proposals", {})).proposals;
    expect(listed[0]).toMatchObject({ proposal_id: out.proposal_id, kind: "instance", status: "pending", suggested_by: "Codex" });
    await useAiChangeStore.getState().accept(out.proposal_id);
    expect(frame(50).instances).toHaveLength(1);
    expect(commandContext.undoLabel).toBe('AI (says it\'s "Codex"): unlabeled animal');
    expect(await code(() => useAiChangeStore.getState().accept(out.proposal_id))).toBe("NOT_PENDING");
  });

  // Why: a proposal about instances the user changed since must not be applied to the new poses.
  it("goes outdated when its instances change, and can be rejected", async () => {
    const [a, b] = await ids(20);
    const swap = json(await registry.call("propose_track_fix", { op: "swap", instances: [a, b], reason: "ids swapped" }, {}));
    const del = json(await registry.call("propose_delete", { instances: [b], reason: "duplicate" }, {}));
    expect(await code(() => registry.call("propose_track_fix", { op: "swap", instances: [a], reason: "x" }, {}))).toBe("BAD_INPUT");
    frame(20).instances[0].points[0].xy = [0, 0];
    const st = useAiChangeStore.getState();
    expect(changeState(st.changes.find((c) => c.id === swap.proposal_id)!)).toBe("outdated");
    expect(await code(() => st.accept(swap.proposal_id))).toBe("OUTDATED");
    st.reject(del.proposal_id);
    expect(json(await registry.call("list_proposals", { status: "rejected" })).proposals).toHaveLength(1);
    expect(frame(20).instances).toHaveLength(2);
  });

  // Why: a proposal named its video by number; removing or adding a video in between applied it to another video.
  it("follows its video when videos move, and is outdated once the video is gone", async () => {
    const { labels, video } = project;
    const other = () => new Video({ filename: "other.mp4", openBackend: false, backendMetadata: { shape: [100, 480, 640, 1] } });
    const [a, b] = await ids(20);
    const add = json(await registry.call("propose_instance", { video: 0, frame: 50, nodes: { nose: [10, 10] }, reason: "r" }, {}));
    const del = json(await registry.call("propose_delete", { instances: [b], reason: "r" }, {}));
    const swap = json(await registry.call("propose_track_fix", { op: "swap", instances: [a, b], reason: "r" }, {}));
    const st = useAiChangeStore.getState();
    const change = (id: string) => useAiChangeStore.getState().changes.find((c) => c.id === id)!;

    const before = other();
    labels.videos.unshift(before);
    expect(changeState(change(add.proposal_id))).toBe("pending");
    expect(json(await registry.call("list_proposals", {})).proposals[0]).toMatchObject({ video: 1, will: [expect.stringContaining("video 1 frame 50")] });
    await st.accept(add.proposal_id);
    expect(labels.find({ video: before })).toHaveLength(0);
    expect(labels.find({ video, frameIdx: 50 })[0].instances).toHaveLength(1);
    await st.accept(del.proposal_id);
    expect(frame(20).instances).toHaveLength(1);

    const gone = json(await registry.call("propose_instance", { video: 1, frame: 60, nodes: { nose: [10, 10] }, reason: "r" }, {}));
    labels.removeVideo(video);
    labels.videos.push(other());
    expect(labels.videos).toHaveLength(2);
    for (const id of [gone.proposal_id, swap.proposal_id]) {
      expect(changeState(change(id))).toBe("outdated");
      expect(await code(() => st.accept(id))).toBe("OUTDATED");
    }
    expect(labels.labeledFrames).toHaveLength(0);
  });

  it("propose_frames_to_label adds to the suggestions list once accepted", async () => {
    const out = json(await registry.call("propose_frames_to_label", { video: 0, frames: [5, 7, 5], reason: "unusual poses" }, {}));
    expect(out.will).toEqual(["Add 2 frame(s) of video 0 to the suggestions list"]);
    await useAiChangeStore.getState().accept(out.proposal_id);
    expect(project.labels.suggestions.map((s) => s.frameIdx)).toEqual([5, 7]);
    // Nothing left to add: it still says which video it's about.
    const again = json(await registry.call("propose_frames_to_label", { video: 0, frames: [5], reason: "x" }, {}));
    const listed = json(await registry.call("list_proposals", {})).proposals;
    expect(listed.find((p: { proposal_id: string }) => p.proposal_id === again.proposal_id).video).toBe(0);
    commandContext.undo();
    expect(useAppStore.getState().labels!.suggestions).toHaveLength(0);
  });

  it("the review dialog shows a pending change and accepts it", async () => {
    json(await registry.call("propose_instance", { video: 0, frame: 50, nodes: { nose: [10, 10] }, reason: "unlabeled mouse" }, { client: "Codex" }));
    act(() => useAiChangeStore.getState().setOpen(true));
    render(<AiChangesDialog />);
    expect(screen.getByText("unlabeled mouse")).toBeTruthy();
    expect(screen.getByText(/by AI \(says it's "Codex"\)/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(frame(50).instances).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    cleanup();
  });
});
