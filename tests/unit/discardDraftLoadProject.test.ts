/**
 * Opening a `.slp` after "Discard unsaved changes?" keeps the current
 * project's crash-recovery draft until the new project has replaced it.
 *
 * Before: the draft was removed when the user clicked Discard, so a load that
 * then failed (an unreadable or refused file) left the old edited project on
 * screen pointing at a deleted draft.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";

vi.mock("@/lib/notify", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
const realResolveVideos = await import("@/lib/resolveVideos");
vi.mock("@/lib/resolveVideos", () => ({
  ...realResolveVideos,
  resolveExternalVideos: vi.fn(async () => {}),
}));
vi.mock("@/platform/index", () => ({
  isTauri: false,
  consumeLastBrowserFileHandle: () => null,
  getPlatform: vi.fn(async () => ({ isTauri: false })),
}));
// Under bun the real reader reads no File objects: the read is stubbed, and
// fails when `failNext` is set.
let failNext = false;
vi.mock("@/lib/slpRead", () => ({
  loadSlp: vi.fn(async () => {
    if (failNext) throw new Error("not an HDF5 file");
    return { videos: [], skeletons: [], labeledFrames: [] };
  }),
  readSlpStreaming: vi.fn(),
}));

// Record draft removals (the rest of each module stays real).
const realDraft = await import("@/lib/labelsDraft");
const realManifest = await import("@/lib/draftManifest");
const { useAppStore } = await import("@/stores/appStore");
const removedWhileShowing: unknown[] = [];
const removeLabelsDraft = vi.fn(async () => {
  removedWhileShowing.push(useAppStore.getState().filename);
});
vi.mock("@/lib/labelsDraft", () => ({ ...realDraft, removeLabelsDraft }));
vi.mock("@/lib/draftManifest", () => ({ ...realManifest, deleteDraftEntry: vi.fn(async () => {}) }));

const { useConfirmStore } = await import("@/stores/confirmStore");
const { loadProjectFromFile, loadProjectFromPath } = await import("@/lib/loadProject");

const DRAFT = "sleap-draft-mine-1.slp";
let unsubscribe: () => void = () => {};

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  useAppStore.getState().setLabels({ videos: [], skeletons: [], labeledFrames: [] } as never, "mine.slp", "/p/mine.slp");
  useAppStore.getState().markChanged();
  useAppStore.setState({ labelsDraftPath: DRAFT });
  removeLabelsDraft.mockClear();
  removedWhileShowing.length = 0;
  failNext = false;
  unsubscribe = useConfirmStore.subscribe((s) => {
    if (s.request) s.respond(true); // the user clicks Discard
  });
});
afterEach(() => unsubscribe());

const readFile = async () => new Uint8Array(8);

describe("Discard, then opening a .slp", () => {
  it("a failed load (browser file) keeps the still-open project's draft", async () => {
    failNext = true;
    expect(await loadProjectFromFile(new File([new Uint8Array(8)], "broken.slp"))).toBe(false);
    expect(useAppStore.getState().filename).toBe("mine.slp");
    expect(useAppStore.getState().labelsDraftPath).toBe(DRAFT);
    expect(removeLabelsDraft).not.toHaveBeenCalled();
  });

  it("a failed load (desktop path) keeps the still-open project's draft", async () => {
    failNext = true;
    expect(await loadProjectFromPath("/p/broken.slp", readFile)).toBe(false);
    expect(useAppStore.getState().filename).toBe("mine.slp");
    expect(removeLabelsDraft).not.toHaveBeenCalled();
  });

  it("a successful load removes it, after the new project is in", async () => {
    expect(await loadProjectFromPath("/p/other.slp", readFile)).toBe(true);
    expect(removeLabelsDraft).toHaveBeenCalledWith(DRAFT);
    expect(removedWhileShowing).toEqual(["other.slp"]);

    useAppStore.getState().markChanged();
    useAppStore.setState({ labelsDraftPath: DRAFT });
    expect(await loadProjectFromFile(new File([new Uint8Array(8)], "third.slp"))).toBe(true);
    expect(removedWhileShowing).toEqual(["other.slp", "third.slp"]);
  });
});
