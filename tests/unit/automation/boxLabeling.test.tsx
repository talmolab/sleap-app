// Why: AI apps can see, propose and edit bounding boxes. A proposal must change nothing until accepted, be all or
// nothing, take positions in a picture's pixels exactly, never invent a category without the user accepting it, and
// land as one undo step whose box is the same as one the user draws; the Box labeling panel is where it is reviewed.
import { describe, it, expect, beforeEach } from "../../bun-test";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { Category, PredictedBoundingBox, UserBoundingBox } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { boxPicked, changeState, useAiChangeStore, waitsOnCategory } from "@/stores/aiChangeStore";
import { commandContext } from "@/commands/CommandContext";
import { AddBbox } from "@/commands/bboxCommands";
import { registry } from "@/automation/tools";
import { enabledLevels } from "@/automation/levels";
import { AutomationError } from "@/automation/errors";
import { rememberRender } from "@/automation/render";
import { AiLabelingContent } from "@/components/panels/AiLabelingPanel";
import { AI_LABELING_PANEL_ID, boxReviewFrames, decideBoxFrameAndNext, handleAiReviewKey } from "@/lib/aiReview";
import { boxGhost } from "@/hooks/useAiBoxProposals";
import { loadFixtureWithOneInstance } from "../helpers/automationFixture";

let project: ReturnType<typeof loadFixtureWithOneInstance>;
const SUGGEST = { client: "Claude", levels: enabledLevels({}) };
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
const frameJson = async (f: number) => json(await registry.call("get_frame", { video: 0, frame: f }));
const changes = () => useAiChangeStore.getState().changes;

/** A remembered picture of video 0 `frameIdx`: 3x of the frame from (100, 50), 300×240 pixels. */
const picture = (frameIdx: number) =>
  rememberRender({
    labels: project.labels,
    flagId: `frame:v0:f${frameIdx}`,
    videoIdx: 0,
    frameIdx,
    instIdx: null,
    transform: { originX: 100, originY: 50, scale: 3, offsetX: 0, offsetY: 0 },
    width: 300,
    height: 240,
  });

/** Frame 10's instance spans (100, 100)–(130, 120); this box holds it. */
const AROUND_10: [number, number, number, number] = [90, 90, 140, 130];

beforeEach(async () => {
  cleanup();
  project = loadFixtureWithOneInstance();
  project.labels.categories = [
    new Category({ name: "mouse", metadata: { color: "#22c55e" } }),
    new Category({ name: "glare", metadata: { color: "#94a3b8", ignore: "true" } }),
  ];
  commandContext.reset();
  useAiChangeStore.getState().clear();
  useAiChangeStore.getState().setThreshold(0.7);
  useAiChangeStore.getState().setLabelingMode("pose");
  await Promise.resolve();
});

describe("looking at boxes", () => {
  it("get_frame lists each box with its id, corners, category, kind and linked instance", async () => {
    const lf = frame(10);
    lf.bboxes.push(new UserBoundingBox({ x1: 90, y1: 90, x2: 140, y2: 130, category: "mouse", instance: lf.instances[0] }));
    lf.bboxes.push(new PredictedBoundingBox({ x1: 300, y1: 300, x2: 320, y2: 330, score: 0.42, category: "glare" }));
    const out = await frameJson(10);
    expect(out.boxes).toHaveLength(2);
    expect(out.boxes[0]).toMatchObject({ kind: "user", box: [90, 90, 140, 130], rotation_degrees: 0, category: "mouse", instance: out.instances[0].id });
    expect(out.boxes[0].id).toMatch(/^v0:f10:b0:[0-9a-f]{6}$/);
    expect(out.boxes[1]).toMatchObject({ kind: "predicted", category: "glare", ignore_region: true, score: 0.42, instance: null });
  });

  it("get_session lists the box categories with their color and which marks ignore regions", async () => {
    frame(10).bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 10, y2: 10, category: "mouse" }));
    const out = json(await registry.call("get_session", {}));
    expect(out.box_categories).toEqual([
      { name: "mouse", color: "#22c55e", user_boxes: 1, predicted_boxes: 0 },
      { name: "glare", color: "#94a3b8", ignore_regions: true, user_boxes: 0, predicted_boxes: 0 },
    ]);
  });

  it("render_frame takes boxes in its schema", () => {
    const tool = registry.list(enabledLevels({})).find((t) => t.name === "render_frame");
    expect(tool?.inputSchema.properties?.boxes).toBeTruthy();
  });
});

describe("propose_boxes", () => {
  it("changes nothing until accepted; accepting adds the box as one undo step, linked like a drawn box", async () => {
    const out = json(
      await registry.call("propose_boxes", { boxes: [{ video: 0, frame: 10, box: AROUND_10, category: "mouse", confidence: 0.9 }], reason: "the mouse" }, SUGGEST),
    );
    expect(out.proposed).toHaveLength(1);
    expect(frame(10).bboxes).toHaveLength(0);
    const c = changes()[0];
    expect(c.kind).toBe("box");
    expect(c.boxConfidence).toBe(0.9);
    await useAiChangeStore.getState().accept(c.id, commandContext);
    const box = frame(10).bboxes[0];
    expect(box).toBeInstanceOf(UserBoundingBox);
    expect([box.x1, box.y1, box.x2, box.y2]).toEqual(AROUND_10);
    expect(box.category).toBe("mouse");
    expect(box.instance).toBe(frame(10).instances[0]);
    expect(commandContext.undoLabel).toBe('AI (says it\'s "Claude"): the mouse');
    // Undo takes it away and puts the proposal back for review.
    commandContext.undo();
    expect(frame(10).bboxes).toHaveLength(0);
    expect(changeState(changes()[0])).toBe("pending");
  });

  it("is all or nothing: an unknown category refuses every box and names it", async () => {
    let msg = "";
    try {
      await registry.call(
        "propose_boxes",
        {
          boxes: [
            { video: 0, frame: 10, box: AROUND_10, category: "mouse" },
            { video: 0, frame: 20, box: [0, 0, 50, 50], category: "rat" },
          ],
          reason: "x",
        },
        SUGGEST,
      );
    } catch (e) {
      msg = (e as Error).message;
      expect((e as AutomationError).code).toBe("BAD_INPUT");
    }
    expect(msg).toContain("boxes[1]");
    expect(msg).toContain('"rat"');
    expect(msg).toContain("mouse, glare");
    expect(changes()).toHaveLength(0);
  });

  it("refuses a frame out of range and a box too thin to draw, proposing none", async () => {
    expect(
      await code(() => registry.call("propose_boxes", { boxes: [{ video: 0, frame: 10, box: AROUND_10 }, { video: 0, frame: 500, box: AROUND_10 }], reason: "x" }, SUGGEST)),
    ).toBe("BAD_INPUT");
    expect(await code(() => registry.call("propose_boxes", { boxes: [{ video: 0, frame: 10, box: [10, 10, 11, 80] }], reason: "x" }, SUGGEST))).toBe("BAD_INPUT");
    expect(changes()).toHaveLength(0);
  });

  it("takes corners in a picture's pixels with render_id, converted exactly", async () => {
    const r = picture(30);
    await registry.call("propose_boxes", { boxes: [{ video: 0, frame: 30, box: [30, 30, 90, 90], render_id: r.renderId }], reason: "x" }, SUGGEST);
    const op = changes()[0].ops[0];
    expect(op.op === "add_box" && op.box).toEqual([110, 60, 130, 80]);
    // A picture of another frame would put the box in the wrong place.
    expect(await code(() => registry.call("propose_boxes", { boxes: [{ video: 0, frame: 31, box: [30, 30, 90, 90], render_id: r.renderId }], reason: "x" }, SUGGEST))).toBe(
      "BAD_INPUT",
    );
  });

  it("links the instance it names, which must be on the box's frame", async () => {
    const ids = (await frameJson(20)).instances.map((i: { id: string }) => i.id);
    await registry.call("propose_boxes", { boxes: [{ video: 0, frame: 20, box: [0, 0, 400, 400], instance: ids[1] }], reason: "x" }, SUGGEST);
    await useAiChangeStore.getState().accept(changes()[0].id, commandContext);
    expect(frame(20).bboxes[0].instance).toBe(frame(20).instances[1]);
    const other = (await frameJson(10)).instances[0].id;
    expect(await code(() => registry.call("propose_boxes", { boxes: [{ video: 0, frame: 20, box: [0, 0, 40, 40], instance: other }], reason: "x" }, SUGGEST))).toBe(
      "BAD_INPUT",
    );
  });

  it("a new category is its own proposal: its boxes wait for it, and go when it is rejected", async () => {
    const out = json(
      await registry.call(
        "propose_boxes",
        { boxes: [{ video: 0, frame: 10, box: AROUND_10, category: "pellet" }], new_categories: [{ name: "pellet" }], reason: "food" },
        SUGGEST,
      ),
    );
    expect(out.new_categories).toHaveLength(1);
    expect(out.proposed[0].waits_on_category).toBe("pellet");
    const cat = changes().find((c) => c.kind === "box_category")!;
    const box = changes().find((c) => c.kind === "box")!;
    expect(changeState(box)).toBe("pending");
    expect(waitsOnCategory(box)).toBe("pellet");
    expect(boxPicked(box, 0.7, {})).toBe(false);
    // Not before the user accepts the category.
    expect(await code(() => useAiChangeStore.getState().accept(box.id, commandContext))).toBe("BAD_INPUT");
    expect(project.labels.categories.map((c) => c.name)).toEqual(["mouse", "glare"]);
    await useAiChangeStore.getState().accept(cat.id, commandContext);
    expect(project.labels.categories.map((c) => c.name)).toEqual(["mouse", "glare", "pellet"]);
    expect(waitsOnCategory(box)).toBeNull();
    await useAiChangeStore.getState().accept(box.id, commandContext);
    expect(frame(10).bboxes[0].category).toBe("pellet");
    // Undo both: the category goes, and so its box waits again.
    commandContext.undo();
    commandContext.undo();
    expect(project.labels.categories.map((c) => c.name)).toEqual(["mouse", "glare"]);
    useAiChangeStore.getState().reject(cat.id);
    expect(changeState(changes().find((c) => c.kind === "box")!)).toBe("outdated");
  });

  it("asking twice for one new category proposes it once", async () => {
    const call = () =>
      registry.call("propose_boxes", { boxes: [{ video: 0, frame: 10, box: AROUND_10, category: "pellet" }], new_categories: [{ name: "pellet" }], reason: "x" }, SUGGEST);
    await call();
    await call();
    expect(changes().filter((c) => c.kind === "box_category")).toHaveLength(1);
  });

  it("propose_delete takes box ids too", async () => {
    frame(10).bboxes.push(new UserBoundingBox({ x1: 1, y1: 1, x2: 40, y2: 40, category: "mouse" }));
    const [b] = (await frameJson(10)).boxes;
    await registry.call("propose_delete", { boxes: [b.id], reason: "around nothing" }, SUGGEST);
    expect(frame(10).bboxes).toHaveLength(1);
    await useAiChangeStore.getState().accept(changes()[0].id, commandContext);
    expect(frame(10).bboxes).toHaveLength(0);
    expect(await code(() => registry.call("propose_delete", { reason: "x" }, SUGGEST))).toBe("BAD_INPUT");
  });
});

describe("box edit tools", () => {
  it("are off until the user turns Edit on", async () => {
    expect(registry.list(enabledLevels({})).some((t) => t.name === "add_box")).toBe(false);
    expect(registry.list(EDIT.levels).some((t) => t.name === "add_box")).toBe(true);
  });

  it("add_box makes the same box the Box tool draws, as one undo step", async () => {
    const out = json(await registry.call("add_box", { video: 0, frame: 10, box: [140, 130, 90, 90], category: "mouse", reason: "box it" }, EDIT));
    expect(out.box).toMatch(/^v0:f10:b0:/);
    const ai = frame(10).bboxes[0];
    // Linked to the one pose it encloses, as a drawn box is.
    expect(ai.instance).toBe(frame(10).instances[0]);
    commandContext.undo();
    expect(frame(10).bboxes).toHaveLength(0);
    // The Box tool's own path, on the same frame.
    useAppStore.getState().setFrameIdx(10);
    useAppStore.getState().setLabeledFrame(frame(10));
    await commandContext.execute(AddBbox, { x1: 90, y1: 90, x2: 140, y2: 130, instance: frame(10).instances[0], category: "mouse" });
    const drawn = frame(10).bboxes[0];
    expect(ai.constructor).toBe(drawn.constructor);
    expect([ai.x1, ai.y1, ai.x2, ai.y2, ai.category, ai.angle]).toEqual([drawn.x1, drawn.y1, drawn.x2, drawn.y2, drawn.category, drawn.angle]);
    expect(drawn.instance).toBe(frame(10).instances[0]);
    expect(ai.track).toBe(drawn.track);
  });

  it("add_box with new_category adds the category in the same undo step", async () => {
    await registry.call("add_box", { video: 0, frame: 10, box: AROUND_10, category: "pellet", new_category: true, reason: "x" }, EDIT);
    expect(project.labels.categories.map((c) => c.name)).toContain("pellet");
    commandContext.undo();
    expect(project.labels.categories.map((c) => c.name)).toEqual(["mouse", "glare"]);
    expect(frame(10)?.bboxes.length ?? 0).toBe(0);
    expect(await code(() => registry.call("add_box", { video: 0, frame: 10, box: AROUND_10, category: "pellet", reason: "x" }, EDIT))).toBe("BAD_INPUT");
  });

  it("set_box moves, recategorizes and unlinks; a stale id is refused", async () => {
    await registry.call("add_box", { video: 0, frame: 10, box: AROUND_10, category: "mouse", reason: "x" }, EDIT);
    const [b] = (await frameJson(10)).boxes;
    await registry.call("set_box", { box: b.id, corners: [80, 80, 150, 140], category: "glare", instance: null, reason: "y" }, EDIT);
    const box = frame(10).bboxes[0];
    expect([box.x1, box.y1, box.x2, box.y2, box.category, box.instance]).toEqual([80, 80, 150, 140, "glare", null]);
    // The id named the box as it was.
    expect(await code(() => registry.call("set_box", { box: b.id, category: "mouse", reason: "z" }, EDIT))).toBe("UNKNOWN_BOX");
    commandContext.undo();
    expect([frame(10).bboxes[0].x1, frame(10).bboxes[0].category]).toEqual([90, "mouse"]);
  });

  it("set_box refuses a predicted box; delete_boxes removes any", async () => {
    frame(10).bboxes.push(new PredictedBoundingBox({ x1: 1, y1: 1, x2: 40, y2: 40, score: 0.5 }));
    const [b] = (await frameJson(10)).boxes;
    expect(await code(() => registry.call("set_box", { box: b.id, category: "mouse", reason: "x" }, EDIT))).toBe("BAD_INPUT");
    await registry.call("delete_boxes", { boxes: [b.id], reason: "false positive" }, EDIT);
    expect(frame(10).bboxes).toHaveLength(0);
    commandContext.undo();
    expect(frame(10).bboxes).toHaveLength(1);
  });

  it("batch takes box edits", async () => {
    await registry.call(
      "batch",
      {
        edits: [
          { op: "add_box", video: 0, frame: 10, box: AROUND_10, category: "mouse" },
          { op: "add_box", video: 0, frame: 40, box: [0, 0, 20, 20], category: "glare", instance: null },
        ],
        reason: "two boxes",
      },
      EDIT,
    );
    expect(frame(10).bboxes).toHaveLength(1);
    expect(frame(40).bboxes[0].category).toBe("glare");
    commandContext.undo();
    expect(frame(10).bboxes).toHaveLength(0);
  });
});

describe("Box labeling panel", () => {
  const proposeTwo = () =>
    registry.call(
      "propose_boxes",
      {
        boxes: [
          { video: 0, frame: 20, box: [90, 90, 140, 130], category: "mouse", confidence: 0.95 },
          { video: 0, frame: 20, box: [290, 90, 340, 130], category: "mouse", confidence: 0.3, reason: "half hidden" },
          { video: 0, frame: 30, box: [10, 10, 60, 60], category: "glare", confidence: 0.9 },
        ],
        reason: "boxes",
      },
      SUGGEST,
    );

  it("reviews a frame: unsure boxes start unticked; Accept selected adds the ticked ones as one undo step and drops the rest", async () => {
    await proposeTwo();
    useAiChangeStore.getState().setLabelingMode("boxes");
    useAppStore.getState().setFrameIdx(20);
    render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-labeling-mode").textContent).toContain("Box labeling");
    expect(screen.getByTestId("ai-box-review-status").textContent).toContain("2 frames to review");
    const keep = screen.getAllByTestId("ai-box-keep") as HTMLInputElement[];
    expect(keep.map((k) => k.checked)).toEqual([true, false]);
    await act(async () => {
      fireEvent.click(screen.getByTestId("ai-box-accept-next"));
    });
    expect(frame(20).bboxes).toHaveLength(1);
    expect(frame(20).bboxes[0].x1).toBe(90);
    expect(changes().filter((c) => c.status === "rejected")).toHaveLength(1);
    // On to the next frame with boxes.
    expect(useAppStore.getState().frameIdx).toBe(30);
    commandContext.undo();
    expect(frame(20)?.bboxes.length ?? 0).toBe(0);
    expect(boxReviewFrames(changes()).map((f) => f.frameIdx)).toEqual([20, 30]);
  });

  it("changing a box's category and ticking an unsure one is what gets accepted", async () => {
    await proposeTwo();
    useAiChangeStore.getState().setLabelingMode("boxes");
    useAppStore.getState().setFrameIdx(20);
    render(<AiLabelingContent />);
    const [, second] = screen.getAllByTestId("ai-box-keep");
    fireEvent.click(second);
    fireEvent.change(screen.getAllByTestId("ai-box-category")[1], { target: { value: "glare" } });
    await act(async () => {
      await decideBoxFrameAndNext("accept");
    });
    expect(frame(20).bboxes.map((b) => b.category)).toEqual(["mouse", "glare"]);
  });

  it("Reject all drops the frame's boxes; A works while the panel is open in Box labeling", async () => {
    await proposeTwo();
    useAiChangeStore.getState().setLabelingMode("boxes");
    useAppStore.setState({ sidebarOpenPanels: [AI_LABELING_PANEL_ID] });
    useAppStore.getState().setFrameIdx(20);
    await act(async () => {
      await decideBoxFrameAndNext("reject");
    });
    expect(frame(20)?.bboxes.length ?? 0).toBe(0);
    expect(useAppStore.getState().frameIdx).toBe(30);
    expect(handleAiReviewKey("accept")).toBe(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(frame(30).bboxes[0].category).toBe("glare");
  });

  it("shows a new category to accept, and the canvas draws its boxes dashed in that color", async () => {
    await registry.call(
      "propose_boxes",
      { boxes: [{ video: 0, frame: 10, box: AROUND_10, category: "pellet" }], new_categories: [{ name: "pellet", color: "#ff0000" }], reason: "x" },
      SUGGEST,
    );
    useAiChangeStore.getState().setLabelingMode("boxes");
    render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-box-category-proposal").textContent).toContain('"pellet"');
    expect((screen.getByTestId("ai-box-keep") as HTMLInputElement).disabled).toBe(true);
    const box = changes().find((c) => c.kind === "box")!;
    const g = boxGhost(box, project.labels, project.video, 0.7, {});
    expect(g).toMatchObject({ color: "#ff0000", picked: false, rect: AROUND_10 });
    expect(g?.caption).toContain("pellet (new)");
    await act(async () => {
      fireEvent.click(screen.getByTestId("ai-box-category-accept"));
    });
    expect((screen.getByTestId("ai-box-keep") as HTMLInputElement).disabled).toBe(false);
  });

  it("with nothing to review, offers the box labeling prompt", () => {
    useAiChangeStore.getState().setLabelingMode("boxes");
    render(<AiLabelingContent />);
    expect(screen.getByTestId("ai-box-review-empty").textContent).toContain("Copy box labeling prompt");
  });
});
