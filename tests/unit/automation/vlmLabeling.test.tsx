// Why: AI-assisted labeling (arXiv 2612.13460's workflow, through the connector) only saves time if the
// keypoint descriptions reach every AI app, unsure nodes are what the user looks at first, batches arrive
// whole or not at all, and the accuracy test can't peek at the labels it scores against.
import { describe, it, expect, beforeEach } from "../../bun-test";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { canAcceptSureOnly, changeState, leastSure, unsureNodes, useAiChangeStore } from "@/stores/aiChangeStore";
import { commandContext } from "@/commands/CommandContext";
import { registry } from "@/automation/tools";
import { enabledLevels } from "@/automation/levels";
import { AutomationError } from "@/automation/errors";
import { AiChangesDialog, startReview } from "@/components/dialogs/AiChangesDialog";
import { nextPendingInstance } from "@/components/video/AiInstanceReviewBar";
import { instanceGhost, pendingInstancesOn } from "@/hooks/useAiInstanceProposals";
import {
  protocolFor,
  protocolIn,
  protocolMarkdown,
  useLabelingProtocolStore,
} from "@/stores/labelingProtocolStore";
import { isHiddenFromAi, spreadPick, useAccuracyTestStore } from "@/stores/accuracyTestStore";
import { animalSize, matchPoses, scoreAccuracy, type AiPose } from "@/lib/poseAccuracy";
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
  useLabelingProtocolStore.setState({ bySkeleton: {} });
  useAccuracyTestStore.getState().clear();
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

  it("'Sure nodes only' leaves the unsure ones unplaced, as one undo step", async () => {
    await propose({ nose: [10, 10], head: [20, 20], tail: [30, 30] }, { nose: 0.9, head: 0.8, tail: 0.2 });
    const c = useAiChangeStore.getState().changes[0];
    expect(canAcceptSureOnly(c, 0.7)).toBe(true);
    await useAiChangeStore.getState().accept(c.id, undefined, { onlySure: true });
    const inst = frame(50).instances[0];
    expect(inst.points[0].xy).toEqual([10, 10]);
    expect(inst.points[1].xy).toEqual([20, 20]);
    expect(Number.isNaN(inst.points[2].xy[0])).toBe(true);
    commandContext.undo();
    expect(frame(50)).toBeUndefined();
  });

  it("can't accept sure nodes only when every placed node is unsure", async () => {
    await propose({ nose: [10, 10] }, { nose: 0.1 });
    const c = useAiChangeStore.getState().changes[0];
    // So the button isn't offered.
    expect(canAcceptSureOnly(c, 0.7)).toBe(false);
    expect(await code(() => useAiChangeStore.getState().accept(c.id, undefined, { onlySure: true }))).toBe("BAD_INPUT");
    expect(changeState(c)).toBe("pending");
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

describe("reviewing proposals on the canvas", () => {
  it("lists the frame's pending instances and finds the next frame with one", async () => {
    for (const f of [30, 60, 90]) await registry.call("propose_instance", { video: 0, frame: f, nodes: { nose: [5, 5] }, reason: "r" }, SUGGEST);
    const changes = useAiChangeStore.getState().changes;
    expect(pendingInstancesOn(changes, project.video, 60).map((c) => c.frameIdx)).toEqual([60]);
    expect(nextPendingInstance(changes, project.video, 60)?.frameIdx).toBe(90);
    // Wraps to the first.
    expect(nextPendingInstance(changes, project.video, 90)?.frameIdx).toBe(30);
    useAiChangeStore.getState().reject(changes[1].id);
    expect(pendingInstancesOn(useAiChangeStore.getState().changes, project.video, 60)).toEqual([]);
  });

  it("draws a proposal's ghost with its node names, marking the unsure ones", async () => {
    await registry.call(
      "propose_instance",
      { video: 0, frame: 50, nodes: { nose: [10, 10], tail: [30, 30] }, confidence: { nose: 0.9, tail: 0.2 }, reason: "r" },
      SUGGEST,
    );
    const g = instanceGhost(useAiChangeStore.getState().changes[0], project.labels, project.video, 0.7);
    expect(g?.names).toEqual(["nose", "head", "tail"]);
    expect(g?.nodes).toEqual([{ x: 10, y: 10, unsure: false }, null, { x: 30, y: 30, unsure: true }]);
  });

  it("Review starts on the main frame at the first new instance; with none, it opens the list", async () => {
    await registry.call("propose_labeling_protocol", { descriptions: { nose: "snout" }, reason: "r" }, SUGGEST);
    startReview();
    expect(useAiChangeStore.getState().open).toBe(true);
    useAiChangeStore.getState().setOpen(false);
    for (const f of [70, 30]) await registry.call("propose_instance", { video: 0, frame: f, nodes: { nose: [5, 5] }, reason: "r" }, SUGGEST);
    startReview();
    expect(useAiChangeStore.getState().open).toBe(false);
    expect(useAppStore.getState().frameIdx).toBe(30);
  });

  it("the dialog accepts every fully sure new instance at once", async () => {
    await registry.call(
      "propose_instances",
      {
        instances: [
          { video: 0, frame: 50, nodes: { nose: [10, 10] }, confidence: { nose: 0.95 } },
          { video: 0, frame: 60, nodes: { nose: [10, 10] }, confidence: { nose: 0.3 } },
        ],
        reason: "r",
      },
      SUGGEST,
    );
    useAiChangeStore.getState().setOpen(true);
    render(<AiChangesDialog />);
    expect(screen.getAllByTestId("ai-change-unsure")).toHaveLength(1);
    const button = screen.getByTestId("ai-changes-accept-sure");
    expect(button.textContent).toBe("Accept 1 fully sure");
    await act(async () => {
      fireEvent.click(button);
    });
    expect(frame(50)?.instances).toHaveLength(1);
    expect(frame(60)).toBeUndefined();
  });
});

describe("accuracy scoring", () => {
  const mouse = { nodes: { nose: [0, 0] as [number, number], tail: [100, 0] as [number, number] } };

  it("scores within 10% of the animal's size as a hit", () => {
    expect(animalSize(mouse)).toBe(100);
    const r = scoreAccuracy([{ labeled: [mouse], ai: [{ nodes: { nose: [5, 0], tail: [120, 0] } }] }], ["nose", "tail"]);
    expect(r.overall).toMatchObject({ scored: 2, hits: 1, pck: 0.5 });
    expect(r.byNode.find((n) => n.node === "tail")?.medianErrorPx).toBe(20);
  });

  it("matches poses to animals by position, not order, and counts misses", () => {
    const far = { nodes: { nose: [500, 0] as [number, number], tail: [600, 0] as [number, number] } };
    const ai: AiPose[] = [{ nodes: { nose: [500, 0], tail: [600, 0] } }, { nodes: { nose: [0, 0], tail: null } }];
    // Labeled mouse 0 is AI pose 1, labeled mouse 1 is AI pose 0.
    expect(matchPoses([mouse, far], ai).sort((x, y) => x[0] - y[0])).toEqual([
      [0, 1],
      [1, 0],
    ]);
    const r = scoreAccuracy([{ labeled: [mouse, far], ai }, { labeled: [mouse], ai: null }], ["nose", "tail"]);
    expect(r.overall).toMatchObject({ scored: 4, hits: 3 });
    expect(r.byNode.find((n) => n.node === "tail")?.notPlaced).toBe(1);
    expect(r.framesWithoutAnswer).toBe(1);
    expect(r.animals).toEqual({ labeled: 2, found: 2, extra: 0 });
  });

  it("splits accuracy by the AI app's confidence", () => {
    const r = scoreAccuracy(
      [{ labeled: [mouse], ai: [{ nodes: { nose: [1, 0], tail: [150, 0] }, confidence: { nose: 0.9, tail: 0.2 } }] }],
      ["nose", "tail"],
      { sureThreshold: 0.7 },
    );
    expect(r.confidence?.sure).toEqual({ scored: 1, hits: 1, pck: 1 });
    expect(r.confidence?.unsure).toEqual({ scored: 1, hits: 0, pck: 0 });
  });

  it("spreads the picked frames over the labeled ones", () => {
    expect(spreadPick([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3)).toEqual([2, 6, 9]);
    expect(spreadPick([1, 2], 5)).toEqual([1, 2]);
  });
});

describe("accuracy test", () => {
  it("hides the test frames' poses from AI apps until it ends, then scores them", async () => {
    const [id10] = json(await registry.call("get_frame", { frame: 10 })).instances.map((i: { id: string }) => i.id);
    const start = json(await registry.call("start_accuracy_test", { frames: 5 }, SUGGEST));
    expect(start.frames.map((f: { frame: number }) => f.frame)).toEqual([10, 20]);
    expect(isHiddenFromAi(project.video, 10)).toBe(true);

    const seen = json(await registry.call("get_frame", { frame: 10 }));
    expect(seen.instances).toEqual([]);
    expect(seen.hidden).toContain("accuracy test");
    expect(await code(() => registry.call("render_frame", { frame: 10, instance: id10 }))).toBe("HIDDEN_FOR_TEST");

    // Frame 10: exact. Frame 20: one of two mice, nose off by a lot.
    await registry.call(
      "submit_test_poses",
      { test_id: start.test_id, video: 0, frame: 10, poses: [{ nodes: { nose: [100, 100], head: [110, 110], tail: [130, 120] } }] },
      SUGGEST,
    );
    await registry.call(
      "submit_test_poses",
      { test_id: start.test_id, video: 0, frame: 20, poses: [{ nodes: { nose: [300, 300], head: [110, 110], tail: [130, 120] } }] },
      SUGGEST,
    );
    expect(await code(() => registry.call("submit_test_poses", { test_id: start.test_id, video: 0, frame: 30, poses: [] }, SUGGEST))).toBe(
      "BAD_INPUT",
    );
    const report = json(await registry.call("finish_accuracy_test", { test_id: start.test_id }, SUGGEST));
    // 3 animals x 3 nodes labeled; 5 hits (frame 10's three, frame 20's head and tail).
    expect(report.overall.nodes_scored).toBe(9);
    expect(report.overall.pck).toBe(Math.round((5 / 9) * 1000) / 1000);
    expect(report.animals).toEqual({ labeled: 3, found: 2, extra: 0 });
    expect(isHiddenFromAi(project.video, 10)).toBe(false);
    expect(json(await registry.call("get_frame", { frame: 10 })).instances).toHaveLength(1);
    // Nothing in the project changed.
    expect(useAppStore.getState().hasChanges).toBe(false);
    expect(await code(() => registry.call("finish_accuracy_test", { test_id: start.test_id }, SUGGEST))).toBe("UNKNOWN_TEST");
  });

  it("stopping it shows the frames again", async () => {
    await registry.call("start_accuracy_test", {}, SUGGEST);
    useAccuracyTestStore.getState().stop();
    expect(isHiddenFromAi(project.video, 10)).toBe(false);
  });
});
