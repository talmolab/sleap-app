/**
 * "Discard unsaved changes?" must not delete the current project's
 * crash-recovery draft until a new project has actually replaced it.
 *
 * Before: the draft was removed as soon as the user clicked Discard. When the
 * open then failed (every video unreadable), the old edited project stayed on
 * screen with `hasChanges` set and `labelsDraftPath` pointing at a deleted
 * draft, and autosave kept appending deltas to a draft with no base.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { Labels, Video } from "@talmolab/sleap-io.js";
import type { PickedVideoFile } from "@/lib/resolveVideos";

vi.mock("@/lib/notify", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));

// Record draft removals (the rest of each module stays real).
const realDraft = await import("@/lib/labelsDraft");
const realManifest = await import("@/lib/draftManifest");
const { useAppStore } = await import("@/stores/appStore");
const removed: { path: string; labelsAtRemoval: unknown }[] = [];
const removeLabelsDraft = vi.fn(async (path: string) => {
  removed.push({ path, labelsAtRemoval: useAppStore.getState().labels });
});
const deleteDraftEntry = vi.fn(async () => {});
vi.mock("@/lib/labelsDraft", () => ({ ...realDraft, removeLabelsDraft }));
vi.mock("@/lib/draftManifest", () => ({ ...realManifest, deleteDraftEntry }));

const { useConfirmStore } = await import("@/stores/confirmStore");
const { askDiscardUnsavedWork, confirmDiscardUnsavedWork } = await import("@/lib/unsavedGuard");
const { openMediaAsProject } = await import("@/lib/openMedia");

const DRAFT = "sleap-draft-mine-1.slp";
let current: Labels;
let unsubscribe: () => void = () => {};

/** An edited, autosaved project is open; the user will click Discard. */
beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  current = new Labels();
  useAppStore.getState().setLabels(current, "mine.slp", "/p/mine.slp");
  useAppStore.getState().markChanged();
  useAppStore.setState({ labelsDraftPath: DRAFT });
  removed.length = 0;
  removeLabelsDraft.mockClear();
  deleteDraftEntry.mockClear();
  unsubscribe = useConfirmStore.subscribe((s) => {
    if (s.request) s.respond(true);
  });
});
afterEach(() => unsubscribe());

/** The standalone-video path, opening every name except those in `fail`. */
function addVideo(fail: boolean) {
  return vi.fn(async (labels: Labels, picked: PickedVideoFile) => {
    if (fail) return null;
    const video = new Video({ filename: picked.absPath ?? picked.file.name, openBackend: false });
    video.shape = [4, 4, 4, 1];
    labels.addVideo(video);
    return video;
  }) as never;
}

describe("Discard, then a quick open that fails", () => {
  it("keeps the still-open project's draft", async () => {
    const res = await openMediaAsProject(["/v/a.mp4", "/v/b.mp4"], { addVideo: addVideo(true) });
    expect(res.outcome).toBe("failed");
    const s = useAppStore.getState();
    expect(s.labels).toBe(current);
    expect(s.hasChanges).toBe(true);
    expect(s.labelsDraftPath).toBe(DRAFT);
    expect(removeLabelsDraft).not.toHaveBeenCalled();
    expect(deleteDraftEntry).not.toHaveBeenCalled();
  });

  it("removes it once the opened video has replaced the project", async () => {
    const res = await openMediaAsProject(["/v/a.mp4"], { addVideo: addVideo(false) });
    expect(res.outcome).toBe("opened");
    expect(removed).toHaveLength(1);
    expect(removed[0]!.path).toBe(DRAFT);
    // Removed after the new project was in, never while the old one showed.
    expect(removed[0]!.labelsAtRemoval).not.toBe(current);
    expect(deleteDraftEntry).toHaveBeenCalledWith(DRAFT);
  });
});

describe("askDiscardUnsavedWork / confirmDiscardUnsavedWork", () => {
  it("asking removes nothing; the returned function removes the draft once", async () => {
    const removeDraft = await askDiscardUnsavedWork("Opening a video");
    expect(removeDraft).not.toBeNull();
    expect(removeLabelsDraft).not.toHaveBeenCalled();
    removeDraft!();
    removeDraft!();
    expect(removeLabelsDraft).toHaveBeenCalledTimes(1);
    expect(removeLabelsDraft).toHaveBeenCalledWith(DRAFT);
  });

  it("confirmDiscardUnsavedWork still removes the draft at once, as its callers expect", async () => {
    expect(await confirmDiscardUnsavedWork("Creating a new project")).toBe(true);
    expect(removeLabelsDraft).toHaveBeenCalledWith(DRAFT);
    expect(deleteDraftEntry).toHaveBeenCalledWith(DRAFT);
  });

  it("Cancel keeps everything", async () => {
    unsubscribe();
    unsubscribe = useConfirmStore.subscribe((s) => {
      if (s.request) s.respond(false);
    });
    expect(await askDiscardUnsavedWork("Opening a video")).toBeNull();
    expect(await confirmDiscardUnsavedWork("Opening a video")).toBe(false);
    expect(removeLabelsDraft).not.toHaveBeenCalled();
  });
});
