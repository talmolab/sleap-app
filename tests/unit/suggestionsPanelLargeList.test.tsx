/**
 * The Suggestions panel on a project with many suggestions (#711): scrubbing
 * and dragging keypoints must not redo work for every suggestion.
 *
 * happy-dom has no layout, so windowing runs on the panel's default viewport
 * and row heights; the window math itself is covered by virtualWindow.test.ts.
 */

import { describe, it, expect, beforeEach, beforeAll, vi } from "../bun-test";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { SuggestionsPanel } from "@/components/panels/SuggestionsPanel";
import {
  Instance,
  LabeledFrame,
  Labels,
  Skeleton,
  Video,
  type SuggestionFrame,
} from "@talmolab/sleap-io.js";

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

const TOTAL = 600;

/** Render the panel on a project suggesting frames 0, 10, 20, … of one video. */
function renderPanel() {
  const skeleton = new Skeleton({ nodes: ["a"], name: "test" });
  const video = new Video({
    filename: "test.mp4",
    backendMetadata: { shape: [TOTAL * 10, 480, 640, 3] },
    openBackend: false,
  });
  const labels = new Labels({ videos: [video], skeletons: [skeleton] });
  labels.suggestions = Array.from(
    { length: TOTAL },
    (_, i) => ({ video, frameIdx: i * 10 }) as SuggestionFrame
  );
  useAppStore.getState().setLabels(labels, "test.slp");
  useAppStore.getState().setVideo(video);
  render(<SuggestionsPanel />);
  return { labels, video, skeleton };
}

const rows = () =>
  Array.from(
    document.querySelectorAll<HTMLElement>("tbody tr:not([aria-hidden])")
  );
const rowFrame = (row: HTMLElement) =>
  Number(row.querySelectorAll("td")[1].textContent);
const highlighted = () =>
  rows()
    .filter((r) => r.className.includes("border-l-orange-500"))
    .map(rowFrame);

describe("SuggestionsPanel with many suggestions (#711)", () => {
  beforeEach(() => {
    cleanup();
    useAppStore.setState(useAppStore.getInitialState());
  });

  it("renders only the rows in view but counts them all", () => {
    renderPanel();
    expect(rows().length).toBeGreaterThan(0);
    expect(rows().length).toBeLessThan(60);
    expect(screen.getByText(`${TOTAL} suggestions`)).toBeInTheDocument();
    expect(screen.getByText(`0/${TOTAL} labeled (0.0%)`)).toBeInTheDocument();
  });

  it("scrolling brings later rows in, and clicking one goes to its frame", () => {
    renderPanel();
    expect(rows().map(rowFrame)).not.toContain(3000);

    const box = document.querySelector<HTMLElement>(
      '[data-tutorial="suggestions-table"]'
    )!;
    box.scrollTop = 300 * 18; // row 300 at the default row height
    fireEvent.scroll(box);

    const row = rows().find((r) => rowFrame(r) === 3000);
    expect(row).toBeDefined();
    fireEvent.click(row!);
    expect(useAppStore.getState().frameIdx).toBe(3000);
  });

  it("the highlight follows the current frame", () => {
    renderPanel();
    expect(highlighted()).toEqual([0]);
    act(() => useAppStore.getState().setFrameIdx(20));
    expect(highlighted()).toEqual([20]);
    act(() => useAppStore.getState().setFrameIdx(21)); // not a suggestion
    expect(highlighted()).toEqual([]);
  });

  it("frame changes and drag ticks don't rescan the suggestions; an edit does", () => {
    const { labels, video, skeleton } = renderPanel();
    const find = vi.spyOn(labels, "find");

    act(() => useAppStore.getState().setFrameIdx(25));
    // overlayVersion ticks on every animation frame of a node drag.
    act(() => useAppStore.getState().bumpOverlayVersion());
    expect(find.mock.calls.length).toBeLessThan(10); // the store's own lookups

    act(() => {
      const lf = new LabeledFrame({ video, frameIdx: 10 });
      lf.instances.push(Instance.empty({ skeleton }));
      labels.labeledFrames.push(lf);
      useAppStore.getState().markChanged();
    });
    expect(screen.getByText(`1/${TOTAL} labeled (0.2%)`)).toBeInTheDocument();
  });

  it("shows a relinked video's new name", () => {
    const { video } = renderPanel();
    act(() => {
      video.filename = "/data/moved.mp4";
      useAppStore.getState().markVideoUpdated();
    });
    expect(screen.getAllByText("moved.mp4").length).toBe(rows().length);
  });
});
