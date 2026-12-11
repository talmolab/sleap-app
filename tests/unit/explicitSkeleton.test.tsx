/**
 * No silent `skeletons[0]` (#99 item 4): exports that hold one skeleton ask
 * which, the labels package can be one skeleton, Merge into Project says where
 * each skeleton goes, and the training gate says what to do.
 */
import { describe, it, expect, beforeEach, beforeAll, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

vi.mock("@/lib/notify", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import { useAppStore } from "@/stores/appStore";
import { useChoiceStore } from "@/stores/choiceStore";
import {
  EACH_SKELETON,
  chooseExportSkeletons,
  exportableSkeletons,
  labelsToExport,
} from "@/lib/exportSkeletonChoice";
import { analysisFilename } from "@/lib/analysisExport";
import { describeSkeletonMergeDiff } from "@/lib/mergeProject";
import {
  countTrainingFrames,
  labelsForLevel,
  packageSkeletonParam,
} from "@/commands/exportPackageCommands";
import { SingleSkeletonGate, skeletonCopyName } from "@/components/panels/SingleSkeletonGate";
import { Labels, Skeleton } from "@talmolab/sleap-io.js";
import {
  makeDuplicateSkeletonProject,
  makeMouseSkeleton,
  makeTwoSkeletonProject,
  placedInstance,
} from "./multiSkeletonFixture";

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});
beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  useChoiceStore.setState({ request: null });
});
afterEach(() => cleanup());

/** Mice + pellets, with an unused leftover skeleton listed first. */
function withLeftover() {
  const p = makeTwoSkeletonProject();
  const leftover = new Skeleton({ nodes: ["x"], name: "skeleton" });
  p.labels.skeletons.unshift(leftover);
  return { ...p, leftover };
}

describe("exportableSkeletons / chooseExportSkeletons", () => {
  it("lists skeletons instances use, identical copies once", () => {
    const { labels, mouse, pellet } = withLeftover();
    expect(exportableSkeletons(labels)).toEqual([mouse, pellet]);
    expect(exportableSkeletons(makeDuplicateSkeletonProject().labels)).toHaveLength(1);
  });

  it("single skeleton: no prompt, export as before", async () => {
    const labels = new Labels({ skeletons: [makeMouseSkeleton()] });
    expect(await chooseExportSkeletons(labels, "Analysis CSV")).toEqual([]);
    expect(useChoiceStore.getState().request).toBeNull();
  });

  // The leftover first skeleton is what sleap-io.js would have used.
  it("one used skeleton next to an unused first one: that one, no prompt", async () => {
    const { labels, mouse, pellet } = withLeftover();
    for (const lf of labels.labeledFrames) lf.instances = lf.instances.filter((i) => i.skeleton === mouse);
    labels.skeletons = labels.skeletons.filter((s) => s !== pellet);
    expect(await chooseExportSkeletons(labels, "Analysis CSV")).toEqual([mouse]);
    expect(useChoiceStore.getState().request).toBeNull();
  });

  it("several: asks; one, each, or cancel", async () => {
    const { labels, mouse, pellet } = makeTwoSkeletonProject();
    let pending = chooseExportSkeletons(labels, "Analysis CSV");
    expect(useChoiceStore.getState().request?.options.map((o) => o.label)).toEqual([
      "mouse",
      "pellet",
      "Each skeleton",
    ]);
    // A stacked list with instance counts, not a row of wrapping buttons.
    const req = useChoiceStore.getState().request!;
    expect(req.layout).toBe("list");
    expect(req.options.map((o) => o.detail)).toEqual(["3 instances", "2 instances", "2 files, one per skeleton"]);
    expect(req.options.some((o) => o.primary)).toBe(false);
    useChoiceStore.getState().respond("1");
    expect(await pending).toEqual([pellet]);

    pending = chooseExportSkeletons(labels, "Analysis CSV");
    useChoiceStore.getState().respond(EACH_SKELETON);
    expect(await pending).toEqual([mouse, pellet]);

    pending = chooseExportSkeletons(labels, "Analysis CSV");
    useChoiceStore.getState().respond(null);
    expect(await pending).toBeNull();
  });

  it("a one-skeleton copy has only that skeleton first, and its instances", () => {
    const { labels, pellet } = makeTwoSkeletonProject();
    const only = labelsToExport(labels, pellet);
    expect(only.skeletons[0]).toBe(pellet);
    expect(only.labeledFrames.flatMap((lf) => lf.instances).every((i) => i.skeleton === pellet)).toBe(true);
    expect(only.videos).toBe(labels.videos);
  });

  it("tags analysis file names by skeleton", () => {
    const { labels, video } = makeTwoSkeletonProject();
    expect(analysisFilename("proj.slp", labels, video, "csv", "pellet")).toBe(
      "proj.000_arena.pellet.analysis.csv",
    );
    expect(analysisFilename("proj.slp", labels, video, "csv")).toBe("proj.000_arena.analysis.csv");
  });
});

describe("labels package: one skeleton", () => {
  it("counts and writes only the chosen skeleton's frames", () => {
    const { labels, pellet, video } = makeTwoSkeletonProject();
    // A mouse-only frame: not in the pellet package.
    const extra = labels.labeledFrames[0].constructor as new (o: object) => (typeof labels.labeledFrames)[number];
    const f20 = new extra({ video, frameIdx: 20 });
    f20.instances.push(placedInstance(labels.skeletons[0], [1, 1]));
    labels.labeledFrames.push(f20);
    expect(countTrainingFrames(labels)).toBe(3);
    const pkg = labelsForLevel(labelsToExport(labels, pellet), "training");
    expect(pkg.labeledFrames.map((lf) => lf.frameIdx)).toEqual([0, 10]);
    expect(pkg.skeletons).toEqual([pellet]);
  });

  it("accepts only a skeleton of the open project", () => {
    const { labels, pellet } = makeTwoSkeletonProject();
    const ctx = { state: { labels } } as never;
    expect(packageSkeletonParam(ctx, { skeleton: pellet })).toBe(pellet);
    expect(packageSkeletonParam(ctx, { skeleton: makeMouseSkeleton() })).toBeUndefined();
    expect(packageSkeletonParam(ctx, {})).toBeUndefined();
  });

  it("the dialog offers the skeletons and warns a training package needs one", async () => {
    const { labels } = makeTwoSkeletonProject();
    useAppStore.setState({ labels, exportPackageLevel: "training" });
    const { ExportPackageDialog } = await import("@/components/dialogs/ExportPackageDialog");
    render(<ExportPackageDialog open={true} onOpenChange={() => {}} />);
    expect(screen.getByTestId("pkg-skeleton-choice").textContent).toContain("All 2 skeletons");
    expect(screen.getByTestId("pkg-skeleton-training-note")).toBeTruthy();
  });

  it("no skeleton choice for one skeleton", async () => {
    const { labels } = makeDuplicateSkeletonProject();
    useAppStore.setState({ labels });
    const { ExportPackageDialog } = await import("@/components/dialogs/ExportPackageDialog");
    render(<ExportPackageDialog open={true} onOpenChange={() => {}} />);
    expect(screen.queryByTestId("pkg-skeleton-choice")).toBeNull();
  });
});

describe("Merge into Project with several skeletons", () => {
  it("says why Unify isn't offered and where each incoming skeleton goes", async () => {
    const base = makeTwoSkeletonProject().labels;
    const donor = makeTwoSkeletonProject().labels;
    const cage = new Skeleton({ nodes: ["a", "b"], name: "cage" });
    donor.skeletons.push(cage);
    donor.labeledFrames[0].instances.push(placedInstance(cage, [1, 1]));
    const match = await base.match(donor, { video: "basename", track: "name" });
    const diff = describeSkeletonMergeDiff(base, donor, match)!;
    expect(diff.canUnify).toBe(false);
    expect(diff.unifyUnavailable).toContain("this project has 2 skeletons");
    expect(diff.mapping).toEqual([
      { incoming: "mouse", project: "mouse" },
      { incoming: "pellet", project: "pellet" },
      { incoming: "cage", project: null },
    ]);
  });
});

describe("training gate", () => {
  it("lists skeletons, points to unused ones, offers one-skeleton copies", async () => {
    const { labels } = withLeftover();
    useAppStore.getState().setLabels(labels, "arena.slp");
    render(
      <SingleSkeletonGate feature="Training">
        <div>panel</div>
      </SingleSkeletonGate>,
    );
    const actions = await waitFor(() => screen.getByTestId("multi-skeleton-gate-actions"));
    expect(actions.textContent).toContain("skeleton — no instances");
    expect(actions.textContent).toContain("mouse — 3 instances");
    expect(screen.getByRole("button", { name: "Open Skeleton panel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save “mouse” only…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save “pellet” only…" })).toBeTruthy();
  });

  it("names one-skeleton copies after the project", () => {
    const { labels, pellet } = makeTwoSkeletonProject();
    expect(skeletonCopyName("/data/arena.pkg.slp", pellet, labels.skeletons)).toBe("arena.pellet.slp");
    expect(skeletonCopyName(null, pellet, labels.skeletons)).toBe("labels.pellet.slp");
  });
});

describe("ChoiceDialog list layout", () => {
  it("stacks one full-width button per option, with Cancel below", async () => {
    const { render, screen, fireEvent } = await import("@testing-library/react");
    const { ChoiceDialog } = await import("@/components/dialogs/ChoiceDialog");
    render(<ChoiceDialog />);
    const { choiceDialog } = await import("@/stores/choiceStore");
    const pending = choiceDialog({
      title: "Which skeleton?",
      message: "Pick one.",
      layout: "list",
      options: [
        { key: "a", label: "mouse", detail: "3 instances" },
        { key: "b", label: "pellet", detail: "2 instances" },
      ],
    });
    const group = await screen.findByRole("group", { name: "Which skeleton?" });
    expect(group.querySelectorAll("button")).toHaveLength(2);
    expect(group.textContent).toContain("3 instances");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /pellet/ }));
    expect(await pending).toBe("b");
  });
});
