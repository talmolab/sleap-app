/**
 * Skeleton clutter cleanup (#99 items 1–2): find skeletons no instance uses and
 * identical copies, remove them only when asked (undoable), and keep a
 * template load from appending a second skeleton.
 */

import { describe, it, expect, beforeEach, vi } from "../bun-test";

const toastInfo = vi.fn();
vi.mock("@/lib/notify", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: toastInfo, warning: vi.fn() },
}));

import { CommandContext } from "@/commands/CommandContext";
import { useAppStore } from "@/stores/appStore";
import {
  AddSkeletonCommand,
  LoadSkeletonTemplateCommand,
  installSkeletonUndoInterceptor,
} from "@/commands/skeletonCommands";
import { RemoveUnusedSkeletonsCommand } from "@/commands/skeletonCleanupCommands";
import {
  applySkeletonCleanup,
  cleanupRemovalCount,
  planSkeletonCleanup,
  selectFromPlan,
  shouldOfferCleanupOnOpen,
  skeletonUse,
} from "@/lib/skeletonCleanup";
import {
  offerSkeletonCleanup,
  useSkeletonCleanupDialog,
} from "@/components/dialogs/SkeletonCleanupDialog";
import { Labels, PredictedInstance, Skeleton, loadSlp } from "@talmolab/sleap-io.js";
import fs from "node:fs";
import path from "node:path";
import {
  makeMouseSkeleton,
  makeTwoSkeletonProject,
  placedInstance,
} from "./multiSkeletonFixture";

/**
 * Mice + pellets (both used), plus clutter: an empty leftover "skeleton" and
 * an identical mouse copy holding one instance (old-file style).
 */
function makeClutteredProject() {
  const p = makeTwoSkeletonProject();
  const leftover = new Skeleton({ nodes: ["a", "b"], name: "skeleton" });
  const mouseCopy = makeMouseSkeleton();
  mouseCopy.name = "mouse copy";
  p.labels.skeletons.unshift(leftover); // legacy files often put it first
  p.labels.skeletons.push(mouseCopy);
  p.f10.instances.push(placedInstance(mouseCopy, [400, 400]));
  // A prediction of the pellet counts as use too.
  const pred = PredictedInstance.empty({ skeleton: p.pellet });
  p.f10.instances.push(pred);
  return { ...p, leftover, mouseCopy };
}

let ctx: CommandContext;
beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  ctx = new CommandContext();
  installSkeletonUndoInterceptor(ctx);
  toastInfo.mockClear();
  useSkeletonCleanupDialog.setState({ open: false });
});

describe("planSkeletonCleanup", () => {
  it("counts user and predicted instances per skeleton", () => {
    const { labels, mouse, pellet, leftover } = makeClutteredProject();
    const use = skeletonUse(labels);
    expect(use.get(mouse)).toEqual({ user: 3, predicted: 0 });
    expect(use.get(pellet)).toEqual({ user: 2, predicted: 1 });
    expect(use.get(leftover)).toEqual({ user: 0, predicted: 0 });
  });

  // Mice + pellets are both used: neither is clutter. Only the leftover and
  // the identical copy are.
  it("never lists a skeleton an instance uses, and folds identical copies", () => {
    const { labels, leftover, mouse, mouseCopy } = makeClutteredProject();
    const plan = planSkeletonCleanup(labels, null);
    expect(plan.unused).toEqual([leftover]);
    expect(plan.duplicates).toEqual([{ skeleton: mouseCopy, into: mouse, instances: 1 }]);
    expect(cleanupRemovalCount(plan)).toBe(2);
    expect(shouldOfferCleanupOnOpen(plan)).toBe(true);
  });

  it("finds nothing in a plain two-skeleton project", () => {
    const { labels } = makeTwoSkeletonProject();
    expect(cleanupRemovalCount(planSkeletonCleanup(labels, null))).toBe(0);
  });

  it("finds nothing with a single skeleton", () => {
    const labels = new Labels({ skeletons: [makeMouseSkeleton()] });
    expect(cleanupRemovalCount(planSkeletonCleanup(labels, null))).toBe(0);
  });

  // The active skeleton may have just been added (no instances yet).
  it("keeps the given skeleton even when nothing uses it", () => {
    const { labels, leftover } = makeClutteredProject();
    expect(planSkeletonCleanup(labels, leftover).unused).toEqual([]);
  });

  // A project being set up (skeletons, no labels yet) is never emptied and
  // isn't prompted on open.
  it("keeps one skeleton when nothing is labeled yet, and doesn't prompt", () => {
    const a = makeMouseSkeleton();
    const b = new Skeleton({ nodes: ["centroid"], name: "pellet" });
    const labels = new Labels({ skeletons: [a, b] });
    const plan = planSkeletonCleanup(labels, null);
    expect(plan.unused).toEqual([b]);
    expect(shouldOfferCleanupOnOpen(plan)).toBe(false);
  });

  it("applies only what the user ticked", () => {
    const { labels, leftover, mouseCopy, mouse } = makeClutteredProject();
    const plan = selectFromPlan(planSkeletonCleanup(labels, null), [mouseCopy]);
    const removed = applySkeletonCleanup(labels, plan);
    expect(removed).toEqual([mouseCopy]);
    expect(labels.skeletons).toContain(leftover);
    // The copy's instance now belongs to the kept mouse skeleton.
    expect(labels.labeledFrames[1].instances[2].skeleton).toBe(mouse);
  });
});

// tests/fixtures/multi_skeleton_clutter.slp: mice + pellets (one pellet a
// prediction), an unused leftover "skeleton" first, and an identical
// "mouse copy" holding one instance — read back from disk.
describe("on-disk fixture", () => {
  it("finds the leftover and the copy, never mice or pellets", async () => {
    const bytes = fs.readFileSync(path.join(import.meta.dir, "..", "fixtures", "multi_skeleton_clutter.slp"));
    const labels = await loadSlp(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      { openVideos: false },
    );
    expect(labels.skeletons.map((s) => s.name)).toEqual(["skeleton", "mouse", "pellet", "mouse copy"]);
    const plan = planSkeletonCleanup(labels, null);
    expect(plan.unused.map((s) => s.name)).toEqual(["skeleton"]);
    expect(plan.duplicates.map((d) => [d.skeleton.name, d.into.name])).toEqual([["mouse copy", "mouse"]]);
    expect(plan.use.get(labels.skeletons[2])).toEqual({ user: 2, predicted: 1 });
  });
});

describe("RemoveUnusedSkeletonsCommand", () => {
  it("removes the chosen skeletons in one undoable step", async () => {
    const { labels, leftover, mouse, mouseCopy, pellet } = makeClutteredProject();
    useAppStore.getState().setLabels(labels, "old.slp");
    expect(useAppStore.getState().skeleton).toBe(leftover);

    await ctx.execute(RemoveUnusedSkeletonsCommand, { skeletons: [leftover, mouseCopy] });
    expect(labels.skeletons).toEqual([mouse, pellet]);
    expect(labels.labeledFrames[1].instances[2].skeleton).toBe(mouse);
    // The removed active skeleton falls back to one that's left.
    expect(useAppStore.getState().skeleton).toBe(mouse);
    expect(useAppStore.getState().hasChanges).toBe(true);

    ctx.undo();
    const live = useAppStore.getState().labels!;
    expect(live.skeletons.map((s) => s.name)).toEqual(["skeleton", "mouse", "pellet", "mouse copy"]);
    expect(live.labeledFrames[1].instances[2].skeleton).toBe(mouseCopy);

    ctx.redo();
    expect(live.skeletons.map((s) => s.name)).toEqual(["mouse", "pellet"]);
  });

  // A skeleton that gained instances after the dialog opened stays.
  it("re-checks: a skeleton used by now is left alone", async () => {
    const { labels, leftover, f0 } = makeClutteredProject();
    useAppStore.getState().setLabels(labels, "old.slp");
    f0.instances.push(placedInstance(leftover, [5, 5]));
    await ctx.execute(RemoveUnusedSkeletonsCommand, { skeletons: [leftover] });
    expect(labels.skeletons).toContain(leftover);
  });
});

describe("offer on open", () => {
  it("toasts once per opened project, naming what would go", () => {
    const { labels } = makeClutteredProject();
    expect(offerSkeletonCleanup(labels)).toBe(true);
    expect(toastInfo).toHaveBeenCalledTimes(1);
    const [title, opts] = toastInfo.mock.calls[0] as unknown as [string, { description: string }];
    expect(title).toBe("2 unneeded skeletons in this project");
    expect(opts.description).toContain("“skeleton”");
    expect(opts.description).toContain("“mouse copy”");
    // Same project again: no second offer.
    expect(offerSkeletonCleanup(labels)).toBe(false);
    expect(toastInfo).toHaveBeenCalledTimes(1);
  });

  it("opens the dialog directly with the dev switch", () => {
    localStorage.setItem("sleap.dev.skeletonCleanupOffer", "dialog");
    try {
      const { labels } = makeClutteredProject();
      offerSkeletonCleanup(labels);
      expect(toastInfo).not.toHaveBeenCalled();
      expect(useSkeletonCleanupDialog.getState().open).toBe(true);
      expect(useSkeletonCleanupDialog.getState().keepActive).toBe(false);
    } finally {
      localStorage.removeItem("sleap.dev.skeletonCleanupOffer");
    }
  });

  it("doesn't offer for intended mice + pellets", () => {
    expect(offerSkeletonCleanup(makeTwoSkeletonProject().labels)).toBe(false);
    expect(toastInfo).not.toHaveBeenCalled();
  });
});

describe("templates replace instead of appending (#99 item 2)", () => {
  it("replaces an unused skeleton in place", async () => {
    const { labels, leftover } = makeClutteredProject();
    useAppStore.getState().setLabels(labels, "old.slp");
    const before = labels.skeletons.length;
    await ctx.execute(LoadSkeletonTemplateCommand, { templateId: "fly32" });
    expect(labels.skeletons.length).toBe(before);
    expect(leftover.nodes.length).toBe(32);
  });

  it("adds a template as a new skeleton, leaving the old one's instances", async () => {
    const { labels, mouse } = makeTwoSkeletonProject();
    useAppStore.getState().setLabels(labels, "two.slp");
    await ctx.execute(AddSkeletonCommand, { name: "fly", templateId: "fly32" });
    const fly = labels.skeletons[2];
    expect(fly.name).toBe("fly");
    expect(fly.nodes.length).toBe(32);
    expect(useAppStore.getState().skeleton).toBe(fly);
    expect(mouse.nodes.length).toBe(3);
    expect(labels.labeledFrames[0].instances[0].points.length).toBe(3);
    ctx.undo();
    expect(useAppStore.getState().labels!.skeletons.length).toBe(2);
  });
});
