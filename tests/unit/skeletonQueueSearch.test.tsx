/**
 * "Skeletons to train" on a project with many skeletons: a search box, and
 * Select all / Select none acting on the skeletons the search shows. Short
 * lists (3 or fewer) look as before.
 */
import { describe, it, expect, afterEach, beforeAll } from "../bun-test";
import { mock } from "bun:test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import type { Skeleton } from "@talmolab/sleap-io.js";
import { SkeletonQueueSection } from "@/components/panels/SkeletonQueueSection";
import type { SkeletonQueueEntry } from "@/lib/skeletonTrainingQueue";

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(() => cleanup());

function entry(name: string, modelType = "top_down", problem: string | null = null): SkeletonQueueEntry {
  return {
    skeleton: {} as Skeleton,
    name,
    tag: name,
    nodeCount: 3,
    modelType,
    userInstances: 5,
    userFrames: 5,
    problem,
    warning: null,
  };
}

const MANY = [
  entry("mouse"),
  entry("pellet", "centroid"),
  entry("mouse_pup"),
  entry("lever", "centroid"),
  entry("broken", "top_down", "No labels."),
];

function show(entries: SkeletonQueueEntry[], unpicked: string[] = []) {
  const onSetPicked = mock((_tags: string[], _picked: boolean) => {});
  render(
    <SkeletonQueueSection
      entries={entries}
      unpicked={new Set(unpicked)}
      onToggle={() => {}}
      onSetPicked={onSetPicked}
      onMove={() => {}}
      settingsTag={entries[0].tag}
      onShowSettings={() => {}}
      startedFrom={null}
      queue={null}
      disabled={false}
      workerFile={false}
    />,
  );
  return onSetPicked;
}

describe("Skeletons to train: search and select all / none", () => {
  it("has no search box for 3 skeletons", () => {
    show(MANY.slice(0, 3));
    expect(screen.queryByTestId("skeleton-queue-search")).toBeNull();
    expect(screen.queryByTestId("skeleton-queue-select-all")).toBeNull();
    // "Settings for" stays a plain select.
    expect(screen.getByTestId("skeleton-settings-select")).toBeTruthy();
  });

  it("filters the list by name or model type", () => {
    show(MANY);
    const search = screen.getByTestId("skeleton-queue-search");
    fireEvent.change(search, { target: { value: "mouse" } });
    expect(screen.getByTestId("skeleton-queue-mouse")).toBeTruthy();
    expect(screen.getByTestId("skeleton-queue-mouse_pup")).toBeTruthy();
    expect(screen.queryByTestId("skeleton-queue-pellet")).toBeNull();
    fireEvent.change(search, { target: { value: "centroid" } });
    expect(screen.getByTestId("skeleton-queue-pellet")).toBeTruthy();
    expect(screen.getByTestId("skeleton-queue-lever")).toBeTruthy();
    expect(screen.queryByTestId("skeleton-queue-mouse")).toBeNull();
    fireEvent.change(search, { target: { value: "zebra" } });
    expect(screen.getByTestId("skeleton-queue-no-match")).toBeTruthy();
  });

  it("keeps training positions and disables reordering while searching", () => {
    show(MANY, ["mouse"]);
    fireEvent.change(screen.getByTestId("skeleton-queue-search"), { target: { value: "lever" } });
    // pellet 1, mouse_pup 2, lever 3 (mouse is unticked).
    expect(screen.getByTestId("skeleton-queue-position-lever").textContent).toBe("3");
    expect((screen.getByLabelText("Move lever up") as HTMLButtonElement).disabled).toBe(true);
  });

  it("Select all / none act on the skeletons the search shows, skipping ones that can't train", () => {
    const onSetPicked = show(MANY);
    fireEvent.click(screen.getByTestId("skeleton-queue-select-none"));
    expect(onSetPicked).toHaveBeenLastCalledWith(["mouse", "pellet", "mouse_pup", "lever"], false);
    fireEvent.change(screen.getByTestId("skeleton-queue-search"), { target: { value: "mouse" } });
    fireEvent.click(screen.getByTestId("skeleton-queue-select-all"));
    expect(onSetPicked).toHaveBeenLastCalledWith(["mouse", "mouse_pup"], true);
    fireEvent.change(screen.getByTestId("skeleton-queue-search"), { target: { value: "broken" } });
    expect((screen.getByTestId("skeleton-queue-select-all") as HTMLButtonElement).disabled).toBe(true);
  });

  it("makes 'Settings for' a searchable picker with 4+ ticked skeletons", () => {
    show(MANY);
    expect(screen.queryByTestId("skeleton-settings-select")).toBeNull();
    expect(screen.getByTestId("skeleton-settings-picker").textContent).toContain("mouse");
  });
});
