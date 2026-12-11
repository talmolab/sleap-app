/**
 * The Skeleton panel's template preview (legacy SLEAP parity): picking a
 * template in "Load template" shows what it looks like (its labeled example
 * image, name, description and nodes) and only a "Load" click applies it.
 */

import { describe, it, expect, beforeEach, beforeAll, vi } from "../bun-test";
import { render, screen, fireEvent, within, cleanup } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { Instance, LabeledFrame, Labels, Skeleton, Video } from "@talmolab/sleap-io.js";
import { SKELETON_TEMPLATES } from "@/lib/skeletonTemplates";

vi.mock("@/lib/notify", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

// Radix Select and Dialog need these in the DOM shim.
beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture ??= () => false;
  proto.setPointerCapture ??= () => {};
  proto.releasePointerCapture ??= () => {};
  proto.scrollIntoView ??= () => {};
});

function setupProject(nodeNames: string[]) {
  const skeleton = new Skeleton({ nodes: nodeNames, name: "current" });
  const labels = new Labels({ videos: [], skeletons: [skeleton] });
  useAppStore.getState().setLabels(labels, "test.slp");
  return skeleton;
}

async function renderPanel() {
  const { SkeletonPanel } = await import("@/components/panels/SkeletonPanel");
  render(<SkeletonPanel />);
}

/** Open the "Load template" select and pick the option with this label. */
function pickTemplate(label: string) {
  const trigger = screen
    .getAllByRole("combobox")
    .find((c) => c.textContent?.includes("Select skeleton template"))!;
  fireEvent.pointerDown(trigger, { button: 0 });
  fireEvent.keyDown(trigger, { key: "Enter" });
  const option = screen.getAllByRole("option").find((o) => o.textContent === label)!;
  fireEvent.keyDown(option, { key: "Enter" });
}

const preview = () => screen.queryByTestId("skeleton-template-preview");

describe("skeleton template preview", () => {
  beforeEach(() => {
    cleanup();
    useAppStore.setState(useAppStore.getInitialState());
  });

  it("shows nothing until a template is picked", async () => {
    setupProject([]);
    await renderPanel();
    expect(preview()).toBeNull();
  });

  it("previews a reference template's example image, nodes and description without loading it", async () => {
    const skeleton = setupProject([]);
    await renderPanel();

    pickTemplate(SKELETON_TEMPLATES.flies13.name);

    const card = preview()!;
    expect(card).not.toBeNull();
    const img = within(card).getByRole("img");
    expect(img.getAttribute("src")).toContain("skeleton-templates/flies13.png");
    expect(card.textContent).toContain(SKELETON_TEMPLATES.flies13.description);
    expect(card.textContent).toContain("13 nodes, 12 edges:");
    expect(card.textContent).toContain(SKELETON_TEMPLATES.flies13.nodes[0]);
    // A pick alone never changes the skeleton.
    expect(skeleton.nodes).toHaveLength(0);
  });

  it("shows no image for a template that has none, just its details", async () => {
    setupProject([]);
    await renderPanel();

    pickTemplate(SKELETON_TEMPLATES.custom.name);

    const card = preview()!;
    expect(within(card).queryByRole("img")).toBeNull();
    expect(card.textContent).toContain(SKELETON_TEMPLATES.custom.description);
  });

  it("loads the previewed template when Load is clicked", async () => {
    const skeleton = setupProject([]);
    await renderPanel();

    pickTemplate(SKELETON_TEMPLATES.mice_of.name);
    fireEvent.click(within(preview()!).getByRole("button", { name: "Load" }));

    expect(skeleton.nodes.map((n) => n.name)).toEqual(SKELETON_TEMPLATES.mice_of.nodes);
  });

  it("opens the reference dataset's example figure from the image and the Example button", async () => {
    setupProject([]);
    await renderPanel();

    pickTemplate(SKELETON_TEMPLATES.bees.name);
    const exampleDialog = () => screen.queryByTestId("skeleton-template-example");
    expect(exampleDialog()).toBeNull();

    fireEvent.click(within(preview()!).getByTitle("View the reference dataset's example"));
    const dialog = exampleDialog()!;
    expect(dialog).not.toBeNull();
    expect(within(dialog).getByRole("img").getAttribute("src")).toContain(
      "skeleton-templates/bees.example.jpg"
    );
    expect(dialog.textContent).toContain(SKELETON_TEMPLATES.bees.dataset!.description);

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(exampleDialog()).toBeNull();

    fireEvent.click(within(preview()!).getByRole("button", { name: "Example" }));
    expect(exampleDialog()).not.toBeNull();
  });

  it("loads the template from the example dialog's Load button", async () => {
    const skeleton = setupProject([]);
    await renderPanel();

    pickTemplate(SKELETON_TEMPLATES.gerbils.name);
    fireEvent.click(within(preview()!).getByRole("button", { name: "Example" }));
    const dialog = screen.getByTestId("skeleton-template-example");
    fireEvent.click(within(dialog).getByRole("button", { name: "Load" }));

    expect(screen.queryByTestId("skeleton-template-example")).toBeNull();
    expect(skeleton.nodes.map((n) => n.name)).toEqual(SKELETON_TEMPLATES.gerbils.nodes);
  });

  it("offers no example for a template without a reference dataset", async () => {
    setupProject([]);
    await renderPanel();

    pickTemplate(SKELETON_TEMPLATES.custom.name);
    expect(within(preview()!).queryByRole("button", { name: "Example" })).toBeNull();
  });

  // #99: instances depend on the skeleton, so replacing it asks first (and
  // offers adding the template as a new skeleton instead).
  it("still asks before replacing a skeleton instances use", async () => {
    const skeleton = setupProject(["a", "b"]);
    const labels = useAppStore.getState().labels!;
    const video = new Video({ filename: "v.mp4", openBackend: false });
    labels.videos.push(video);
    const lf = new LabeledFrame({ video, frameIdx: 0 });
    lf.instances.push(Instance.empty({ skeleton }));
    labels.labeledFrames.push(lf);
    await renderPanel();

    pickTemplate(SKELETON_TEMPLATES.bees.name);
    fireEvent.click(within(preview()!).getByRole("button", { name: "Load" }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(dialog.textContent).toContain("1 instance uses");
    expect(within(dialog).getByRole("button", { name: "Add as new skeleton" })).toBeTruthy();
    expect(skeleton.nodes.map((n) => n.name)).toEqual(["a", "b"]);
  });

  // #99: nothing uses the skeleton, so the template replaces it in place
  // (no prompt, no second skeleton appended).
  it("replaces an unused skeleton in place without asking", async () => {
    const skeleton = setupProject(["a", "b"]);
    await renderPanel();

    pickTemplate(SKELETON_TEMPLATES.bees.name);
    fireEvent.click(within(preview()!).getByRole("button", { name: "Load" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useAppStore.getState().labels!.skeletons).toEqual([skeleton]);
    expect(skeleton.nodes.length).toBe(21);
  });
});
