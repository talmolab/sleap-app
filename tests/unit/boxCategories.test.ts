/**
 * Box categories and ignore regions (#659): the project's category catalog
 * (sleap-io's `Labels.categories`, saved in the .slp), its commands and undo,
 * colors and ignore boxes on the canvas, what a detector trains on, box QC,
 * and boxes around poses under sleap-nn 0.4's point rule.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import yaml from "js-yaml";
import {
  Category,
  Instance,
  LabeledFrame,
  Labels,
  PredictedBoundingBox,
  Skeleton,
  UserBoundingBox,
  Video,
  loadSlp,
  saveSlpToBytes,
} from "@talmolab/sleap-io.js";
import { CommandContext } from "@/commands/CommandContext";
import {
  AddBbox,
  AddBoxCategory,
  RemoveBoxCategory,
  RenameBoxCategory,
  SetBoxCategoryColor,
  SetIgnoreBoxCategory,
} from "@/commands/bboxCommands";
import { useAppStore } from "@/stores/appStore";
import {
  categoryColor,
  CATEGORY_PALETTE,
  detectorClassesFromBoxes,
  ignoreCategory,
  isCrowdBox,
  projectCategories,
  rotatedUserBoxCount,
} from "@/lib/boxCategories";
import { bboxColor, bboxCaption, buildRenderedBboxes, IGNORE_BBOX_COLOR, UNTRACKED_BBOX_COLOR } from "@/canvas/BboxRenderer";
import { derivePoseBboxes, drawnBoxCoverage, poseBoxesUseLabeledPoints } from "@/lib/poseBboxes";
import { runLabelQc } from "@/lib/analyze/labelQc";
import { useTrainingStore, applyHyperparamsToYaml } from "@/stores/trainingStore";
import { BASELINE_PROFILES } from "@/lib/trainingProfiles";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

function project() {
  const sk = new Skeleton({ nodes: ["a", "b"], name: "s" });
  const video = new Video({ filename: "/v/main.mp4", backendMetadata: { shape: [10, 480, 640, 1] }, openBackend: false });
  const inst = Instance.fromArray([[10, 10], [40, 30]], sk);
  const lf = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
  lf.bboxes.push(new UserBoundingBox({ x1: 5, y1: 5, x2: 45, y2: 35, category: "mouse", instance: inst }));
  lf.bboxes.push(new UserBoundingBox({ x1: 100, y1: 100, x2: 200, y2: 150, category: "cage" }));
  lf.bboxes.push(new PredictedBoundingBox({ x1: 6, y1: 6, x2: 44, y2: 34, score: 0.9, category: "mouse" }));
  const labels = new Labels({ labeledFrames: [lf], skeletons: [sk], videos: [video] });
  return { labels, lf, inst, video, sk };
}

describe("project categories", () => {
  it("lists the catalog first, then categories boxes name", () => {
    const { labels } = project();
    labels.categories = [new Category({ name: "pup", metadata: { color: "#123456" } })];
    expect(projectCategories(labels)).toEqual(["pup", "mouse", "cage"]);
    expect(categoryColor(labels, "pup")).toBe("#123456");
    expect(CATEGORY_PALETTE).toContain(categoryColor(labels, "cage"));
  });

  it("keeps an unstored category's color when the list changes", () => {
    const { labels } = project();
    const before = categoryColor(labels, "cage");
    labels.categories = [new Category({ name: "pup" }), new Category({ name: "fly" })];
    expect(categoryColor(labels, "cage")).toBe(before);
  });

  it("derives a detector's classes from the drawn boxes, without the ignore category", () => {
    const { labels, lf } = project();
    expect(detectorClassesFromBoxes(labels)).toEqual(["mouse", "cage"]);
    labels.categories = [new Category({ name: "cage", metadata: { ignore: "true" } })];
    expect(ignoreCategory(labels)).toBe("cage");
    expect(detectorClassesFromBoxes(labels)).toEqual(["mouse"]);
    lf.bboxes.push(new UserBoundingBox({ x1: 0, y1: 0, x2: 9, y2: 9 }));
    expect(detectorClassesFromBoxes(labels)).toEqual(["mouse", "object"]);
  });

  it("spots crowd and rotated boxes", () => {
    const { labels, lf } = project();
    expect(isCrowdBox(new UserBoundingBox({ x1: 0, y1: 0, x2: 1, y2: 1, metadata: { iscrowd: 1 } }))).toBe(true);
    expect(rotatedUserBoxCount(labels)).toBe(0);
    lf.bboxes[0].angle = 0.3;
    expect(rotatedUserBoxCount(labels)).toBe(1);
  });

  it("saves the catalog with colors and the ignore mark in the .slp", async () => {
    const { labels } = project();
    labels.categories = [new Category({ name: "mouse", metadata: { color: "#ff0000" } }), new Category({ name: "cage", metadata: { ignore: "true" } })];
    const back = await loadSlp(await saveSlpToBytes(labels), { openVideos: false });
    expect(back.categories.map((c) => [c.name, c.metadata])).toEqual([["mouse", { color: "#ff0000" }], ["cage", { ignore: "true" }]]);
    expect(ignoreCategory(back)).toBe("cage");
  });
});

describe("category commands", () => {
  let ctx: CommandContext;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
    ctx = new CommandContext();
  });
  function setup() {
    const p = project();
    const store = useAppStore.getState();
    store.setLabels(p.labels, "t.slp");
    store.setVideo(p.video);
    store.setFrameIdx(0);
    store.setLabeledFrame(p.lf);
    return p;
  }

  it("renames a name the catalog lists several times (Python-written files) everywhere", async () => {
    const { labels } = setup();
    labels.categories = [
      new Category({ name: "mouse", metadata: { color: "#ff8800" } }),
      new Category({ name: "mouse" }),
      new Category({ name: "mouse" }),
    ];
    await ctx.execute(RenameBoxCategory, { from: "mouse", to: "rat" });
    expect(labels.categories.map((c) => c.name)).toEqual(["rat"]);
    expect(projectCategories(labels)).not.toContain("mouse");
    expect(categoryColor(labels, "rat")).toBe("#ff8800");
  });

  it("gives each added category a color no other category shows", async () => {
    const { labels } = setup();
    for (const name of ["pup", "fly", "rat"]) await ctx.execute(AddBoxCategory, { name });
    const colors = projectCategories(labels).map((c) => categoryColor(labels, c));
    expect(new Set(colors).size).toBe(colors.length);
  });

  it("adds, recolors and marks ignore, each undoable", async () => {
    const { labels } = setup();
    await ctx.execute(AddBoxCategory, { name: "pup" });
    expect(labels.categories.map((c) => c.name)).toEqual(["pup"]);
    await ctx.execute(SetBoxCategoryColor, { name: "pup", color: "#00ff00" });
    expect(categoryColor(labels, "pup")).toBe("#00ff00");
    await ctx.execute(SetIgnoreBoxCategory, { name: "cage" });
    expect(ignoreCategory(labels)).toBe("cage");
    await ctx.execute(SetIgnoreBoxCategory, { name: "pup" });
    expect(labels.categories.filter((c) => c.metadata.ignore === "true").map((c) => c.name)).toEqual(["pup"]);
    expect(ctx.undo()).toBe(true);
    expect(ignoreCategory(labels)).toBe("cage");
    expect(ctx.undo()).toBe(true);
    expect(ignoreCategory(labels)).toBeNull();
    expect(ctx.undo()).toBe(true);
    expect(labels.categories.find((c) => c.name === "pup")?.metadata.color).not.toBe("#00ff00");
  });

  it("renames a category on every box, merges onto an existing one, and undoes", async () => {
    const { labels, lf } = setup();
    labels.categories = [new Category({ name: "mouse" }), new Category({ name: "rat" })];
    await ctx.execute(RenameBoxCategory, { from: "mouse", to: "mus" });
    expect(lf.bboxes.map((b) => b.category)).toEqual(["mus", "cage", "mus"]);
    expect(labels.categories.map((c) => c.name)).toEqual(["mus", "rat"]);
    await ctx.execute(RenameBoxCategory, { from: "mus", to: "rat" });
    expect(lf.bboxes.map((b) => b.category)).toEqual(["rat", "cage", "rat"]);
    expect(labels.categories.map((c) => c.name)).toEqual(["rat"]);
    expect(ctx.undo()).toBe(true);
    expect(labels.categories.map((c) => c.name)).toEqual(["mus", "rat"]);
    expect(useAppStore.getState().labeledFrame?.bboxes.map((b) => b.category)).toEqual(["mus", "cage", "mus"]);
  });

  it("removes a category, clearing its boxes", async () => {
    const { labels } = setup();
    await ctx.execute(AddBoxCategory, { name: "cage" });
    await ctx.execute(RemoveBoxCategory, { name: "cage", clearBoxes: true });
    expect(labels.categories).toHaveLength(0);
    expect(useAppStore.getState().labeledFrame?.bboxes[1].category).toBe("");
  });

  it("gives drawn boxes the chosen category", async () => {
    setup();
    useAppStore.getState().set("defaultBboxCategory", "pup");
    // The Box tool passes the default category; AddBbox stores it.
    await ctx.execute(AddBbox, { x1: 1, y1: 1, x2: 30, y2: 30, category: useAppStore.getState().defaultBboxCategory ?? "" });
    expect(useAppStore.getState().labeledFrame?.bboxes.at(-1)?.category).toBe("pup");
  });
});

describe("boxes on the canvas", () => {
  it("colors untracked boxes by category and ignore boxes grey, dash-captioned", () => {
    const base = { index: 0, isPredicted: false, colorPredicted: true, colorTarget: "track", track: null, tracks: [], palette: "standard" };
    expect(bboxColor({ ...base, categoryColor: [1, 2, 3] })).toEqual([1, 2, 3]);
    expect(bboxColor(base)).toEqual(UNTRACKED_BBOX_COLOR);
    expect(bboxColor({ ...base, categoryColor: [1, 2, 3], isIgnore: true })).toEqual(IGNORE_BBOX_COLOR);
    const { lf } = project();
    const rendered = buildRenderedBboxes(lf.bboxes, { toImage: (x, y) => [x, y], colorFor: () => [0, 0, 0], ignoreCategory: "cage" });
    expect(rendered.map((r) => r.isIgnore)).toEqual([false, true, false]);
    expect(bboxCaption(rendered[1])).toBe("cage (ignore)");
  });
});

describe("training on categories", () => {
  it("counts coverage without ignore boxes or categories a fixed-class detector skips", () => {
    const { labels, lf, sk } = project();
    lf.instances.push(Instance.fromArray([[100, 100], [150, 140]], sk));
    // Two poses, two drawn boxes (mouse + cage): fully boxed.
    expect(drawnBoxCoverage(labels).partlyBoxed).toBe(0);
    expect(drawnBoxCoverage(labels, { ignoreCategory: "cage" }).partlyBoxed).toBe(1);
    expect(drawnBoxCoverage(labels, { classes: ["mouse"] }).partlyBoxed).toBe(1);
  });

  it("writes ignore regions for DETR only", () => {
    const load = (f: string) => {
      const p = BASELINE_PROFILES.find((x) => x.filename === f)!;
      return useTrainingStore.getState().parseYamlConfig(p.content, p.filename, "bbox")!;
    };
    const detr = load("baseline.bbox_detr.yaml");
    const doc = yaml.load(applyHyperparamsToYaml(detr.content, { ...detr.hyperparams, ignoreBoxCategory: "cage", ignoreBoxMinCover: 0.7 })) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect([doc.data_config.ignore_box_category, doc.data_config.ignore_box_min_cover]).toEqual(["cage", 0.7]);
    const cn = load("baseline.bbox_centernet.yaml");
    const cnDoc = yaml.load(applyHyperparamsToYaml(cn.content, { ...cn.hyperparams, ignoreBoxCategory: "cage" })) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect("ignore_box_category" in cnDoc.data_config).toBe(false);
  });

  it("leaves ignore boxes out of box QC", () => {
    const { labels, lf } = project();
    const kinds = (l: Labels) => runLabelQc(l).filter((f) => f.kind.startsWith("bbox_")).map((f) => [f.kind, (f as { bboxIdx?: number }).bboxIdx]);
    // A 1 px wide cage box is degenerate.
    lf.bboxes[1].x2 = 101;
    expect(kinds(labels)).toContainEqual(["bbox_degenerate", 1]);
    labels.categories = [new Category({ name: "cage", metadata: { ignore: "true" } })];
    expect(kinds(labels).some(([, idx]) => idx === 1)).toBe(false);
  });
});

describe("boxes around poses (sleap-nn 0.4 rule)", () => {
  it("counts labeled hidden points in an SLP 3.0 file only", () => {
    const { lf, sk } = project();
    lf.bboxes.length = 0;
    const inst = Instance.fromArray([[10, 10], [40, 30]], sk);
    inst.points[1].visible = false;
    inst.points[1].labeled = true;
    lf.instances = [inst];
    const visibleOnly = derivePoseBboxes(lf, { padding: 0 });
    expect(visibleOnly).toHaveLength(0); // one visible point: no extent
    const withLabeled = derivePoseBboxes(lf, { padding: 0, labeledPoints: true });
    expect(withLabeled[0].box.xyxy).toEqual([10, 10, 40, 30]);
    expect(withLabeled[0].box).toBeInstanceOf(UserBoundingBox);
    expect(poseBoxesUseLabeledPoints({ sourceFormat: { formatId: 3.0 } })).toBe(true);
    expect(poseBoxesUseLabeledPoints({ sourceFormat: null })).toBe(false);
  });
});
