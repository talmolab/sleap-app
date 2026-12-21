// Why: AI-assisted labeling (arXiv 2612.13460's workflow, through the connector) only saves time if the
// keypoint descriptions reach every AI app, unsure nodes are what the user looks at first, and batches
// arrive whole or not at all.
import { describe, it, expect, beforeEach } from "../../bun-test";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { Labels, Skeleton, SuggestionFrame, Video } from "@talmolab/sleap-io.js";
import { generateFramesToLabel, splitEvenly, spreadFrames } from "@/lib/aiReview";
import { hitGhostNode } from "@/canvas/newInstanceGhost";
import { useAiConnectorStore } from "@/stores/aiConnectorStore";
import { useAppStore } from "@/stores/appStore";
import { changeState, hiddenNodes, leastSure, pickedNodes, unsureNodes, useAiChangeStore } from "@/stores/aiChangeStore";
import { commandContext } from "@/commands/CommandContext";
import { registry } from "@/automation/tools";
import { findPrompt } from "@/automation/prompts";
import { enabledLevels } from "@/automation/levels";
import { AutomationError } from "@/automation/errors";
import { AI_LABELING_MODES, AiLabelingContent } from "@/components/panels/AiLabelingPanel";
import { AI_LABELING_PANEL_ID, decideFrameAndNext, handleAiReviewKey, neighbourFrame, startReview } from "@/lib/aiReview";
import { instanceGhost } from "@/hooks/useAiInstanceProposals";
import {
  protocolFor,
  protocolIn,
  protocolMarkdown,
  useLabelingProtocolStore,
} from "@/stores/labelingProtocolStore";
import { referenceFrames } from "@/automation/lookTools";
import { loadFixtureWithOneInstance } from "../helpers/automationFixture";

let project: ReturnType<typeof loadFixtureWithOneInstance>;
const SUGGEST = { client: "Claude", levels: enabledLevels({}) };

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

beforeEach(async () => {
  cleanup();
  project = loadFixtureWithOneInstance();
  commandContext.reset();
  useAiChangeStore.getState().clear();
  useAiChangeStore.getState().setThreshold(0.7);
  useLabelingProtocolStore.setState({ bySkeleton: {}, shareExamples: true });
  await Promise.resolve();
});

describe("labeling protocol", () => {
  it("is proposed, accepted, then returned by get_skeleton to every AI app", async () => {
    const out = json(
      await registry.call(
        "propose_labeling_protocol",
        { descriptions: { nose: "tip of the snout", tail: "base of the tail" }, notes: "Leave hidden parts unplaced.", reason: "as agreed" },
        SUGGEST,
      ),
    );
    expect(out.status).toBe("pending");
    // Nothing is kept until the user accepts.
    expect(json(await registry.call("get_skeleton", {})).skeletons[0].descriptions).toEqual({});
    const c = useAiChangeStore.getState().changes[0];
    expect(c.kind).toBe("protocol");
    expect(changeState(c)).toBe("pending");
    await useAiChangeStore.getState().accept(c.id);
    const sk = json(await registry.call("get_skeleton", {})).skeletons[0];
    expect(sk.descriptions).toEqual({ nose: "tip of the snout", tail: "base of the tail" });
    expect(sk.labeling_notes).toBe("Leave hidden parts unplaced.");
    // Kept in SLEAP's settings, not in the project file.
    expect(project.labels.provenance?.labeling_protocol).toBeUndefined();
  });

  it("refuses an unknown node, and changes only the nodes listed", async () => {
    expect(await code(() => registry.call("propose_labeling_protocol", { descriptions: { paw: "x" }, reason: "r" }, SUGGEST))).toBe("BAD_INPUT");
    useLabelingProtocolStore.getState().update(project.skeleton, { nose: "snout", head: "crown" });
    useLabelingProtocolStore.getState().update(project.skeleton, { head: "", tail: "tail base" });
    expect(protocolFor(project.skeleton).nodes).toEqual({ nose: "snout", tail: "tail base" });
  });

  it("is per skeleton, and survives a node being added", () => {
    useLabelingProtocolStore.getState().update(project.skeleton, { nose: "snout" }, "notes");
    const grown = { name: project.skeleton.name, nodeNames: [...project.skeleton.nodeNames, "paw"] };
    expect(protocolIn(useLabelingProtocolStore.getState().bySkeleton, grown)).toEqual({ nodes: { nose: "snout" }, notes: "notes" });
    const other = { name: "fly", nodeNames: ["nose"] };
    expect(protocolIn(useLabelingProtocolStore.getState().bySkeleton, other).nodes).toEqual({});
  });

  it("exports as a Markdown table in skeleton order, escaping pipes", () => {
    const md = protocolMarkdown({ name: "mouse", nodeNames: ["nose", "head", "tail"] }, { nodes: { nose: "tip | snout", tail: "base" }, notes: "Be careful." });
    expect(md).toBe(
      "# Labeling protocol: mouse\n\nBe careful.\n\n| Keypoint | Where it goes |\n|---|---|\n| nose | tip \\| snout |\n| head | — |\n| tail | base |\n",
    );
  });
});

describe("the user's labeled frames as examples", () => {
  it("get_skeleton lists them while the user shares them, and none once they don't", async () => {
    expect(json(await registry.call("get_skeleton", {})).reference_frames).toEqual([
      { video: 0, frame: 10, user: 1 },
      { video: 0, frame: 20, user: 2 },
    ]);
    useLabelingProtocolStore.getState().setShareExamples(false);
    expect(json(await registry.call("get_skeleton", {})).reference_frames).toEqual([]);
  });

  it("picks a few, spread over every labeled frame in video then frame order, skipping prediction-only frames", () => {
    const [a, b] = [{ id: "a" }, { id: "b" }];
    const lf = (video: object, frameIdx: number, user = 1) => ({ video, frameIdx, userInstances: Array(user).fill({}) });
    const labels = {
      videos: [a, b],
      labeledFrames: [
        ...[30, 0, 10, 20, 40, 50].map((f) => lf(a, f)),
        lf(a, 5, 0),
        ...[0, 10, 20, 30, 40, 50].map((f) => lf(b, f, 2)),
      ],
    } as unknown as Parameters<typeof referenceFrames>[0];
    expect(referenceFrames(labels).map((f) => `${f.video}:${f.frame}`)).toEqual(["0:10", "0:30", "1:0", "1:20", "1:40"]);
    expect(referenceFrames(labels, 20)).toHaveLength(12);
  });

  it("the panel's checkbox, next to the labeling prompt, turns it off", () => {
    project.labels.suggestions = [new SuggestionFrame({ video: project.video, frameIdx: 50 })];
    render(<AiLabelingContent />);
    const box = screen.getByTestId("ai-share-examples");
    expect(box.textContent).toContain("looks at your 2 labeled frames to see how you place each keypoint");
    const input = box.querySelector("input")!;
    expect(input.checked).toBe(true);
    fireEvent.click(input);
    expect(useLabelingProtocolStore.getState().shareExamples).toBe(false);
    expect(input.checked).toBe(false);
    expect(box.textContent).toContain("Off: it goes by the keypoint names and descriptions alone");
  });

  it("with no labels of the user's yet, asks for a few first and goes to a suggested frame to label", () => {
    for (const lf of project.labels.labeledFrames) lf.instances.splice(0);
    project.labels.suggestions = [10, 50].map((f) => new SuggestionFrame({ video: project.video, frameIdx: f }));
    render(<AiLabelingContent />);
    expect(screen.queryByTestId("ai-share-examples")).toBeNull();
    expect(screen.getByTestId("ai-label-first").textContent).toContain("Label 3–5 frames yourself first");
    // The labeling prompt is still there: it's a nudge, not a gate.
    expect(screen.getByText("Copy labeling prompt")).toBeTruthy();
    fireEvent.click(screen.getByTestId("ai-label-first-go"));
    expect(useAppStore.getState().frameIdx).toBe(10);
  });

  it("records whether examples were offered on each pose; those made without are flagged and not accepted in bulk", async () => {
    const sure = { nose: 0.9, head: 0.9, tail: 0.9 };
    const propose = (frame: number) =>
      registry.call("propose_instance", { video: 0, frame, nodes: { nose: [10, 10], head: [20, 20], tail: [30, 30] }, confidence: sure, reason: "r" }, SUGGEST);
    await propose(50);
    useLabelingProtocolStore.getState().setShareExamples(false);
    await propose(60);
    const [withEx, without] = useAiChangeStore.getState().changes;
    expect(withEx.withExamples).toBe(true);
    expect(without.withExamples).toBe(false);

    act(() => useAppStore.getState().setFrameIdx(60));
    render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-no-examples")).toBeTruthy();
    fireEvent.click(screen.getByText("More"));
    expect(screen.getByTestId("ai-accept-sure").textContent).toContain("Accept 1 fully sure pose");
    expect(screen.getByTestId("ai-sure-without-examples").textContent).toContain("1 fully sure pose was made without your labeled frames");
    cleanup();
    act(() => useAppStore.getState().setFrameIdx(50));
    render(<AiLabelingContent />);
    expect(screen.queryByTestId("ai-no-examples")).toBeNull();
  });
});

describe("confidence on proposed instances", () => {
  const propose = (nodes: Record<string, [number, number] | null>, confidence?: Record<string, number>, frame = 50) =>
    registry.call("propose_instance", { video: 0, frame, nodes, confidence, reason: "new mouse" }, SUGGEST);

  it("marks nodes below the threshold (or with no confidence) as unsure", async () => {
    await propose({ nose: [10, 10], head: [20, 20], tail: [30, 30] }, { nose: 0.9, head: 0.4 });
    const c = useAiChangeStore.getState().changes[0];
    expect(unsureNodes(c, 0.7)).toEqual(["head", "tail"]);
    expect(leastSure(c)).toBe(0);
    expect(unsureNodes(c, 0.3)).toEqual(["tail"]);
  });

  it("refuses confidence for a node it doesn't place, or out of 0–1", async () => {
    expect(await code(() => propose({ nose: [10, 10] }, { tail: 0.5 }))).toBe("BAD_INPUT");
    expect(await code(() => propose({ nose: [10, 10] }, { nose: 1.5 }))).toBe("BAD_INPUT");
    expect(useAiChangeStore.getState().changes).toHaveLength(0);
  });

  it("starts with the sure nodes picked; accepting places only the picked ones, as one undo step", async () => {
    await propose({ nose: [10, 10], head: [20, 20], tail: [30, 30] }, { nose: 0.9, head: 0.8, tail: 0.2 });
    const c = useAiChangeStore.getState().changes[0];
    expect(pickedNodes(c, 0.7, {})).toEqual(["nose", "head"]);
    // The user unpicks head and picks the unsure tail.
    useAiChangeStore.getState().setPicked(c, "head", false);
    useAiChangeStore.getState().setPicked(c, "tail", true);
    const keep = pickedNodes(c, 0.7, useAiChangeStore.getState().picks);
    expect(keep).toEqual(["nose", "tail"]);
    await useAiChangeStore.getState().accept(c.id, undefined, { nodes: keep });
    const inst = frame(50).instances[0];
    expect(inst.points[0].xy).toEqual([10, 10]);
    expect(Number.isNaN(inst.points[1].xy[0])).toBe(true);
    expect(inst.points[2].xy).toEqual([30, 30]);
    commandContext.undo();
    expect(frame(50)).toBeUndefined();
  });

  it("can't accept with no node picked", async () => {
    await propose({ nose: [10, 10] }, { nose: 0.1 });
    const c = useAiChangeStore.getState().changes[0];
    expect(pickedNodes(c, 0.7, {})).toEqual([]);
    expect(await code(() => useAiChangeStore.getState().accept(c.id, undefined, { nodes: [] }))).toBe("BAD_INPUT");
    expect(changeState(c)).toBe("pending");
  });
});

describe("hidden keypoints (a best guess at a part the AI app can't see)", () => {
  const propose = (hidden?: unknown, frame = 50) =>
    registry.call(
      "propose_instance",
      { video: 0, frame, nodes: { nose: [10, 10], head: [20, 20], tail: [30, 30] }, confidence: { nose: 0.9, head: 0.9, tail: 0.4 }, hidden, reason: "r" },
      SUGGEST,
    );

  it("are placed with their position but marked not visible when accepted", async () => {
    await propose(["tail"]);
    const c = useAiChangeStore.getState().changes[0];
    expect(hiddenNodes(c)).toEqual(["tail"]);
    await useAiChangeStore.getState().accept(c.id, undefined, { nodes: ["nose", "head", "tail"] });
    const inst = frame(50).userInstances[0];
    const [nose, , tail] = inst.points;
    expect(nose.visible).toBe(true);
    expect(tail.visible).toBe(false);
    expect([...tail.xy]).toEqual([30, 30]);
  });

  it("must be nodes the pose places", async () => {
    expect(await code(() => propose(["paw"]))).toBe("BAD_INPUT");
    expect(await code(() => propose("tail"))).toBe("BAD_INPUT");
    await registry.call("propose_instance", { video: 0, frame: 50, nodes: { nose: [10, 10], tail: null }, hidden: [], reason: "r" }, SUGGEST);
    expect(await code(() => registry.call("propose_instance", { video: 0, frame: 50, nodes: { nose: [10, 10], tail: null }, hidden: ["tail"], reason: "r" }, SUGGEST))).toBe(
      "BAD_INPUT",
    );
  });

  it("the review's eye flips a node between hidden and visible before accepting", async () => {
    await propose(["tail"]);
    const c = useAiChangeStore.getState().changes[0];
    act(() => useAppStore.getState().setFrameIdx(50));
    render(<AiLabelingContent />);
    const eyes = screen.getAllByTestId("ai-node-hidden");
    expect(eyes.map((e) => e.getAttribute("aria-pressed"))).toEqual(["false", "false", "true"]);
    act(() => fireEvent.click(eyes[2]));
    expect(hiddenNodes(useAiChangeStore.getState().changes[0])).toEqual([]);
    act(() => fireEvent.click(screen.getAllByTestId("ai-node-hidden")[0]));
    expect(hiddenNodes(useAiChangeStore.getState().changes[0])).toEqual(["nose"]);
    await useAiChangeStore.getState().accept(c.id, undefined, { nodes: ["nose", "head", "tail"] });
    expect(frame(50).userInstances[0].points.map((p) => p.visible)).toEqual([false, true, true]);
  });

  it("show on the ghost", async () => {
    await propose(["tail"]);
    const c = useAiChangeStore.getState().changes[0];
    const g = instanceGhost(c, project.labels, project.video, 0.7);
    expect(g?.nodes.map((n) => !!n?.hidden)).toEqual([false, false, true]);
  });
});

describe("the labeling prompt", () => {
  const text = () => findPrompt("label-suggested-frames")!.text({});
  it("checks the keypoint descriptions and its assumptions with the user before labeling", () => {
    expect(text()).toContain("Before labeling anything, check with me how you'll place each keypoint");
    expect(text()).toContain("whose left and right");
    expect(text()).toContain("Don't label until I've confirmed.");
  });
  it("asks for a best guess at hidden keypoints, marked hidden, and leaves out only what it can't estimate", () => {
    expect(text()).toContain("place your best guess and list it in hidden");
    expect(text()).toContain("Leave a keypoint out only when you can't estimate it at all.");
  });
});

describe("propose_instances", () => {
  it("makes one proposal per instance, across frames", async () => {
    const out = json(
      await registry.call(
        "propose_instances",
        {
          instances: [
            { video: 0, frame: 50, nodes: { nose: [10, 10] }, confidence: { nose: 0.9 } },
            { video: 0, frame: 60, nodes: { nose: [11, 11] }, reason: "second mouse" },
          ],
          reason: "suggested frames",
        },
        SUGGEST,
      ),
    );
    expect(out.proposed).toHaveLength(2);
    const [a, b] = useAiChangeStore.getState().changes;
    expect([a.frameIdx, b.frameIdx]).toEqual([50, 60]);
    expect(a.reason).toBe("suggested frames");
    expect(b.reason).toBe("second mouse");
    expect(a.confidence).toEqual({ nose: 0.9 });
  });

  it("is all or nothing, and says which one failed", async () => {
    let msg = "";
    try {
      await registry.call(
        "propose_instances",
        { instances: [{ video: 0, frame: 50, nodes: { nose: [10, 10] } }, { video: 0, frame: 500, nodes: { nose: [1, 1] } }], reason: "r" },
        SUGGEST,
      );
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("instances[1]");
    expect(useAiChangeStore.getState().changes).toHaveLength(0);
  });
});

describe("setting up a project for AI labeling", () => {
  /** A new project: one video, an empty skeleton (as File ▸ New makes). */
  const emptyProject = () => {
    const video = new Video({ filename: "clip.mp4", openBackend: false, backendMetadata: { shape: [100, 480, 640, 1] } });
    const labels = new Labels({ videos: [video], skeletons: [new Skeleton({ nodes: [], name: "skeleton" })] });
    useAppStore.getState().setLabels(labels, undefined);
    useAppStore.getState().setVideo(video);
    return labels;
  };
  const SKELETON = {
    nodes: [{ name: "snout", description: "tip of the nose" }, { name: "ear_left" }, { name: "ear_right" }, { name: "tail_base", description: "where the tail starts" }],
    edges: [
      ["snout", "ear_left"],
      ["snout", "ear_right"],
      ["snout", "tail_base"],
    ],
    symmetries: [["ear_left", "ear_right"]],
    notes: "Leave hidden ears unplaced.",
    reason: "As agreed",
  };

  it("propose_skeleton is only for a project with no skeleton yet", async () => {
    expect(await code(() => registry.call("propose_skeleton", SKELETON, SUGGEST))).toBe("BAD_INPUT");
  });

  it("refuses a skeleton whose edges name unknown nodes, or a node twice", async () => {
    emptyProject();
    expect(await code(() => registry.call("propose_skeleton", { ...SKELETON, edges: [["snout", "paw"]] }, SUGGEST))).toBe("BAD_INPUT");
    expect(await code(() => registry.call("propose_skeleton", { ...SKELETON, nodes: [{ name: "a" }, { name: "a" }] }, SUGGEST))).toBe("BAD_INPUT");
    expect(useAiChangeStore.getState().changes).toHaveLength(0);
  });

  it("accepting it creates the skeleton (one undo step) and saves its descriptions", async () => {
    const labels = emptyProject();
    render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-banner-skeleton")).toBeTruthy();
    await act(async () => {
      await registry.call("propose_skeleton", SKELETON, SUGGEST);
    });
    // The proposal replaces the banner until it's decided.
    expect(screen.queryByTestId("ai-banner-skeleton")).toBeNull();
    expect(screen.getByTestId("ai-skeleton-proposal").textContent).toContain("snout: tip of the nose");
    await act(async () => {
      fireEvent.click(screen.getByText("Accept"));
      await new Promise((r) => setTimeout(r, 50));
    });
    const sk = labels.skeletons[0];
    expect(sk.nodeNames).toEqual(["snout", "ear_left", "ear_right", "tail_base"]);
    expect(sk.edgeIndices).toEqual([
      [0, 1],
      [0, 2],
      [0, 3],
    ]);
    expect(sk.symmetryNames).toEqual([["ear_left", "ear_right"]]);
    expect(protocolFor(sk)).toEqual({ nodes: { snout: "tip of the nose", tail_base: "where the tail starts" }, notes: "Leave hidden ears unplaced." });
    // Now there's a skeleton: the frames banner takes over.
    expect(screen.getByTestId("ai-banner-frames")).toBeTruthy();
    commandContext.undo();
    expect(labels.skeletons[0].nodes).toHaveLength(0);
  });

  it("a skeleton proposal goes out of date once the project has nodes", async () => {
    const labels = emptyProject();
    await registry.call("propose_skeleton", SKELETON, SUGGEST);
    labels.skeletons[0].nodes = [new (await import("@talmolab/sleap-io.js")).Node("x")];
    expect(changeState(useAiChangeStore.getState().changes[0])).toBe("outdated");
  });

  it("Generate frames spreads them over the videos, skipping ones already suggested", async () => {
    expect(splitEvenly(20, 3)).toEqual([7, 7, 6]);
    expect(splitEvenly(20, 1)).toEqual([20]);
    project.labels.suggestions = [new SuggestionFrame({ video: project.video, frameIdx: 0 })];
    expect(await generateFramesToLabel()).toBe(20);
    expect(project.labels.suggestions).toHaveLength(21);
    expect(new Set(project.labels.suggestions.map((s) => s.frameIdx)).size).toBe(21);
  });

  it("spreads frames evenly at first, then into the middle of the widest gaps", () => {
    expect(spreadFrames(100, [], 4)).toEqual([0, 25, 50, 75]);
    // A second batch: the last frame (the widest gap, to the end), then halfway between the first batch.
    expect(spreadFrames(100, [0, 25, 50, 75], 4)).toEqual([12, 37, 62, 99]);
    // Never a frame that's taken, and stops when there's no gap left.
    expect(spreadFrames(5, [0, 1, 2, 3, 4], 3)).toEqual([]);
    expect(spreadFrames(3, [], 10)).toEqual([0, 1, 2]);
  });

  it("clicking Generate twice fills the gaps instead of picking the next frames", async () => {
    project.labels.suggestions = [];
    project.labels.labeledFrames = [];
    expect(await generateFramesToLabel(4)).toBe(4);
    expect(project.labels.suggestions.map((s) => s.frameIdx)).toEqual([0, 25, 50, 75]);
    expect(await generateFramesToLabel(4)).toBe(4);
    expect(project.labels.suggestions.map((s) => s.frameIdx).sort((a, b) => a - b)).toEqual([0, 12, 25, 37, 50, 62, 75, 99]);
  });

  it("descriptions aren't borrowed from another skeleton that only shares its name", () => {
    useLabelingProtocolStore.getState().update({ name: "skeleton", nodeNames: ["node_0", "node_1"] }, { node_0: "snout" }, "old notes");
    expect(protocolIn(useLabelingProtocolStore.getState().bySkeleton, { name: "skeleton", nodeNames: ["head", "torso"] })).toEqual({
      nodes: {},
      notes: "",
    });
  });
});

describe("correcting a proposal before accepting", () => {
  it("moving a node puts it where the user put it, keeps it, and makes it no longer unsure", async () => {
    await registry.call(
      "propose_instance",
      { video: 0, frame: 50, nodes: { nose: [10, 10], tail: [30, 30] }, confidence: { nose: 0.95, tail: 0.3 }, reason: "r" },
      SUGGEST,
    );
    const id = useAiChangeStore.getState().changes[0].id;
    expect(unsureNodes(useAiChangeStore.getState().changes[0], 0.7)).toEqual(["tail"]);
    useAiChangeStore.getState().moveProposalNode(id, "tail", [42, 41]);
    const c = useAiChangeStore.getState().changes[0];
    expect(c.edited).toEqual(["tail"]);
    expect(unsureNodes(c, 0.7)).toEqual([]);
    expect(pickedNodes(c, 0.7, {})).toEqual(["nose", "tail"]);
    await useAiChangeStore.getState().accept(id, undefined, { nodes: pickedNodes(c, 0.7, {}) });
    expect(frame(50).instances[0].points[2].xy).toEqual([42, 41]);
  });

  it("a moved node joins hand-picked nodes too", async () => {
    await registry.call("propose_instance", { video: 0, frame: 50, nodes: { nose: [10, 10], tail: [30, 30] }, reason: "r" }, SUGGEST);
    const c0 = useAiChangeStore.getState().changes[0];
    useAiChangeStore.getState().setPicked(c0, "tail", false);
    useAiChangeStore.getState().moveProposalNode(c0.id, "tail", [35, 35]);
    expect(pickedNodes(useAiChangeStore.getState().changes[0], 0.7, useAiChangeStore.getState().picks)).toEqual(["nose", "tail"]);
  });

  it("finds the proposed node under the pointer, nearest first", () => {
    const ghost = {
      id: "c9",
      names: ["nose", "head", "tail"],
      edges: [] as Array<[number, number]>,
      nodes: [{ x: 10, y: 10, unsure: false }, null, { x: 14, y: 10, unsure: true }],
    };
    expect(hitGhostNode([ghost], 13, 10, 5)).toEqual({ id: "c9", node: "tail" });
    expect(hitGhostNode([ghost], 9, 10, 5)).toEqual({ id: "c9", node: "nose" });
    expect(hitGhostNode([ghost], 40, 40, 5)).toBeNull();
  });
});

describe("reviewing frame by frame", () => {
  const proposeOn = async (frames: number[]) => {
    for (const f of frames) {
      await registry.call(
        "propose_instance",
        { video: 0, frame: f, nodes: { nose: [5, 5], tail: [9, 9] }, confidence: { nose: 0.9, tail: 0.3 }, reason: "r" },
        SUGGEST,
      );
    }
  };
  const at = (f: number) => ({ video: project.video, frameIdx: f });

  it("goes to the next and previous frame with proposals, wrapping", async () => {
    await proposeOn([30, 60, 90]);
    const changes = useAiChangeStore.getState().changes;
    expect(neighbourFrame(changes, at(60), 1)?.frameIdx).toBe(90);
    expect(neighbourFrame(changes, at(90), 1)?.frameIdx).toBe(30);
    expect(neighbourFrame(changes, at(30), -1)?.frameIdx).toBe(90);
    expect(neighbourFrame(changes, at(45), 1)?.frameIdx).toBe(60);
  });

  it("Accept & next keeps each animal's picked nodes and goes on; one with none picked is dropped", async () => {
    await proposeOn([30, 30, 60]);
    const [a, b] = useAiChangeStore.getState().changes;
    // b: unpick its only sure node, so nothing is left.
    useAiChangeStore.getState().setPicked(b, "nose", false);
    useAppStore.getState().setFrameIdx(30);
    expect(await decideFrameAndNext("accept")).toBe(true);
    expect(frame(30).instances).toHaveLength(1);
    expect(Number.isNaN(frame(30).instances[0].points[2].xy[0])).toBe(true); // unsure tail left unplaced
    const now = useAiChangeStore.getState().changes;
    expect(changeState(now.find((c) => c.id === a.id)!)).toBe("accepted");
    expect(changeState(now.find((c) => c.id === b.id)!)).toBe("rejected");
    expect(useAppStore.getState().frameIdx).toBe(60);
    expect(await decideFrameAndNext("reject")).toBe(true);
    expect(frame(60)).toBeUndefined();
  });

  it("Accept & next is one undo step, and ⌘Z brings the frame's poses back for review (Redo accepts them again)", async () => {
    await proposeOn([30, 30, 60]);
    useAppStore.getState().setFrameIdx(30);
    await decideFrameAndNext("accept");
    expect(frame(30).instances).toHaveLength(2);
    const ids = useAiChangeStore.getState().changes.slice(0, 2).map((c) => c.id);
    const state = () => useAiChangeStore.getState().changes.filter((c) => ids.includes(c.id)).map((c) => changeState(c));
    expect(state()).toEqual(["accepted", "accepted"]);
    commandContext.undo();
    expect(frame(30)).toBeUndefined();
    expect(state()).toEqual(["pending", "pending"]);
    expect(neighbourFrame(useAiChangeStore.getState().changes, at(60), 1)?.frameIdx).toBe(30);
    commandContext.redo();
    expect(frame(30).instances).toHaveLength(2);
    expect(state()).toEqual(["accepted", "accepted"]);
  });

  it("an undone pose can be accepted or rejected again, and editing an accepted one doesn't bring it back", async () => {
    await proposeOn([30]);
    const id = useAiChangeStore.getState().changes[0].id;
    const get = () => useAiChangeStore.getState().changes.find((c) => c.id === id)!;
    await useAiChangeStore.getState().accept(id);
    // Moving a node of the label it made: still accepted.
    frame(30).instances[0].points[0].xy = [99, 99];
    expect(changeState(get())).toBe("accepted");
    commandContext.undo();
    expect(changeState(get())).toBe("pending");
    useAiChangeStore.getState().reject(id);
    expect(changeState(get())).toBe("rejected");
  });

  it("tells the AI app where its proposals are reviewed", async () => {
    const out = json(await registry.call("propose_instance", { video: 0, frame: 50, nodes: { nose: [5, 5] }, reason: "r" }, SUGGEST));
    expect(out.message).toContain("the AI labeling panel");
    const frames = json(await registry.call("propose_frames_to_label", { video: 0, frames: [70], reason: "r" }, SUGGEST));
    expect(frames.message).toContain("AI suggested changes");
  });

  it("A / X work only with the AI labeling panel open and proposals on the frame", async () => {
    await proposeOn([30]);
    useAppStore.getState().setFrameIdx(30);
    useAppStore.setState({ sidebarOpenPanels: [] });
    expect(handleAiReviewKey("accept")).toBe(false);
    useAppStore.setState({ sidebarOpenPanels: [AI_LABELING_PANEL_ID] });
    expect(handleAiReviewKey("reject")).toBe(true);
    await Promise.resolve();
    expect(handleAiReviewKey("reject")).toBe(false);
  });

  it("Review opens the panel at the first frame with proposals", async () => {
    await proposeOn([70, 30]);
    useAppStore.getState().setFrameIdx(10);
    startReview();
    expect(useAppStore.getState().frameIdx).toBe(30);
    expect(useAppStore.getState().sidebarOpenPanels).toContain(AI_LABELING_PANEL_ID);
  });

  it("draws a proposal's ghost with its node names, unpicked and pointed-at nodes marked", async () => {
    await proposeOn([50]);
    const c = useAiChangeStore.getState().changes[0];
    const g = instanceGhost(c, project.labels, project.video, 0.7, { picks: {}, hover: { id: c.id, node: "nose" } });
    expect(g?.names).toEqual(["nose", "head", "tail"]);
    expect(g?.nodes).toEqual([{ x: 5, y: 5, unsure: false, picked: true, hover: true }, null, { x: 9, y: 9, unsure: true, picked: false }]);
  });
});

describe("AI labeling panel", () => {
  it("starts in Pose labeling, the first kind in its dropdown", () => {
    expect(AI_LABELING_MODES.map((m) => m.label)).toEqual(["Pose labeling", "Segmentation (boxes → SAM)", "Box labeling"]);
    render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-labeling-mode").textContent).toContain("Pose labeling");
  });

  it("with no frames to label, shows the frames banner; Generate adds them and the prompt appears", async () => {
    const { unmount } = render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-banner-frames")).toBeTruthy();
    expect(screen.queryByTestId("ai-banner-skeleton")).toBeNull();
    expect(screen.queryByText("Copy labeling prompt")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId("ai-generate-frames"));
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(project.labels.suggestions).toHaveLength(20);
    expect(screen.queryByTestId("ai-banner-frames")).toBeNull();
    expect(screen.getByText("Copy labeling prompt")).toBeTruthy();
    unmount();
    // Frame 10 is labeled already; 50 and 60 aren't.
    project.labels.suggestions = [];
    project.labels.suggestions = [10, 50, 60].map((f) => new SuggestionFrame({ video: project.video, frameIdx: f }));
    render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-review-empty").textContent).toContain("2 suggested frames to label");
    expect(screen.getByText("Copy labeling prompt")).toBeTruthy();
  });

  it("says when the AI app is working", () => {
    useAiConnectorStore.setState({ activity: { claude: { label: "Claude", lastSeen: Date.now() } } });
    const { unmount } = render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-working").textContent).toBe("Claude is working…");
    unmount();
    useAiConnectorStore.setState({ activity: { claude: { label: "Claude", lastSeen: Date.now() - 120_000 } } });
    render(<AiLabelingContent />);
    expect(screen.queryByTestId("ai-working")).toBeNull();
    useAiConnectorStore.setState({ activity: {} });
  });

  it("shows a node the user moved as moved, not by its confidence", async () => {
    await registry.call(
      "propose_instance",
      { video: 0, frame: 50, nodes: { nose: [10, 10], tail: [30, 30] }, confidence: { nose: 0.95, tail: 0.3 }, reason: "r" },
      SUGGEST,
    );
    useAppStore.getState().setFrameIdx(50);
    const c = useAiChangeStore.getState().changes[0];
    useAiChangeStore.getState().moveProposalNode(c.id, "tail", [33, 31]);
    render(<AiLabelingContent />);
    expect(screen.getAllByTestId("ai-node").map((r) => r.textContent)).toEqual(["nose0.95", "tailmoved"]);
    expect((screen.getAllByTestId("ai-node").map((r) => r.querySelector("input")!) as HTMLInputElement[]).map((b) => b.checked)).toEqual([true, true]);
  });

  it("lists each animal's keypoints with confidence, and Accept & next places the checked ones", async () => {
    await registry.call(
      "propose_instances",
      {
        instances: [
          { video: 0, frame: 50, nodes: { nose: [10, 10], tail: [30, 30] }, confidence: { nose: 0.95, tail: 0.3 } },
          { video: 0, frame: 60, nodes: { nose: [10, 10] }, confidence: { nose: 0.9 } },
        ],
        reason: "r",
      },
      SUGGEST,
    );
    useAppStore.getState().setFrameIdx(50);
    render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-review-status").textContent).toContain("2 frames to review");
    const rows = screen.getAllByTestId("ai-node");
    expect(rows.map((r) => r.textContent)).toEqual(["nose0.95", "tail0.30"]);
    const boxes = screen.getAllByTestId("ai-node").map((r) => r.querySelector("input")!) as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    // Keep the unsure tail too.
    fireEvent.click(boxes[1]);
    await act(async () => {
      fireEvent.click(screen.getByTestId("ai-accept-next"));
    });
    expect(frame(50).instances[0].points[2].xy).toEqual([30, 30]);
    expect(useAppStore.getState().frameIdx).toBe(60);
    expect(screen.getByTestId("ai-review-status").textContent).toContain("1 frame to review");
  });

  it("the animal's checkbox keeps all its keypoints or none, and shows half-ticked for some", async () => {
    await registry.call(
      "propose_instances",
      {
        instances: [
          { video: 0, frame: 50, nodes: { nose: [10, 10], tail: [30, 30] }, confidence: { nose: 0.95, tail: 0.3 } },
          { video: 0, frame: 50, nodes: { nose: [100, 100], tail: [130, 130] }, confidence: { nose: 0.9, tail: 0.9 } },
        ],
        reason: "r",
      },
      SUGGEST,
    );
    useAppStore.getState().setFrameIdx(50);
    render(<AiLabelingContent />);
    const [first, second] = screen.getAllByTestId("ai-animal-keep") as HTMLInputElement[];
    // First: nose kept, unsure tail not → half-ticked.
    expect([first.checked, first.indeterminate]).toEqual([false, true]);
    fireEvent.click(first);
    expect([first.checked, first.indeterminate]).toEqual([true, false]);
    // Second: drop the whole animal.
    expect(second.checked).toBe(true);
    fireEvent.click(second);
    expect(second.checked).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByTestId("ai-accept-next"));
    });
    expect(frame(50).instances).toHaveLength(1);
    expect(frame(50).instances[0].points[2].xy).toEqual([30, 30]);
    const states = useAiChangeStore.getState().changes.map((c) => changeState(c));
    expect(states).toEqual(["accepted", "rejected"]);
  });

  it("shows proposed descriptions to accept at the top", async () => {
    await registry.call("propose_labeling_protocol", { descriptions: { nose: "tip of the snout" }, reason: "r" }, SUGGEST);
    render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-protocol-proposal").textContent).toContain("tip of the snout");
    await act(async () => {
      fireEvent.click(screen.getByText("Accept"));
    });
    expect(screen.queryByTestId("ai-protocol-proposal")).toBeNull();
    expect(protocolFor(project.skeleton).nodes).toEqual({ nose: "tip of the snout" });
  });

  it("keeps the threshold and keypoint descriptions under More", async () => {
    render(<AiLabelingContent />);
    expect(screen.queryByTestId("ai-more")).toBeNull();
    fireEvent.click(screen.getByText("More"));
    expect(screen.getByTestId("ai-more").textContent).toContain("Keypoint descriptions");
    expect(screen.getByTestId("ai-threshold")).toBeTruthy();
  });
});
