/**
 * Thin integration test for the DESKTOP (Tauri) branch of the debounced labels
 * auto-save (labelsAutosave.ts). It asserts the CONTROL FLOW + the one design
 * invariant that distinguishes desktop from browser: a desktop draft write is a
 * pure crash-recovery net, so it must NEVER mark the project clean
 * (`hasChanges` stays true — ⌘S owns the disk file). The actual disk write +
 * manifest are covered by tauriDraft/tauriDraftManifest; here `@/lib/tauriDraft`
 * is mocked so we exercise wiring, not I/O.
 *
 * Follows the repo's bun-test mock caveat: mock BEFORE importing the module under
 * test, which is imported dynamically (statically it would bind to the real one).
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import type { Labels } from "@talmolab/sleap-io.js";

let draftPathToMint = "/appdata/sleap-drafts/sleap-draft-train-abc.slp";
const newTauriDraftPathMock = vi.fn(async () => draftPathToMint);
const recordTauriDraftSaveMock = vi.fn(async () => {});

// isTauri drives the runtime branch — force the desktop path.
vi.mock("@/lib/platform", () => ({
  isTauri: true,
  isMac: false,
  modKey: "Ctrl",
}));
vi.mock("@/lib/tauriDraft", () => ({
  newTauriDraftPath: newTauriDraftPathMock,
  recordTauriDraftSave: recordTauriDraftSaveMock,
  // Imported by labelsAutosave for the incremental path (ON by default now). The
  // dirty tests mark the tracker structural so the first tick does a `full` write
  // (→ recordTauriDraftSave via writeBase), then truncates the journal + backs up
  // the base — all mocked here so we exercise wiring, not I/O.
  makeTauriJournalStore: vi.fn(() => ({
    appendRecords: vi.fn(async () => {}),
    readAll: vi.fn(async () => new Uint8Array(0)),
    size: vi.fn(async () => 0),
    truncate: vi.fn(async () => {}),
  })),
  backupTauriBase: vi.fn(async () => {}),
}));
// Defensive: keep any transitive toast importer off the real toaster.
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const { maybeAutosaveLabelsDraft } = await import("@/lib/labelsAutosave");
const { useAppStore } = await import("@/stores/appStore");
const { dirtyFrameTracker } = await import("@/lib/autosaveDirty");
const {
  markDiskRangeBackedLabels,
  markRangeBackendsInvalidated,
  retireDiskRangeBackends,
} = await import("@/lib/rangeReadGuard");

/** Minimal fake Labels — the Tauri autosave only truthy-checks `labels` and
 *  hands it to the (mocked) recorder; `.videos` is read only by the real
 *  recorder, which is mocked out here. */
function fakeLabels(): Labels {
  return { videos: [] } as unknown as Labels;
}

function callArg(
  m: { mock: { calls: unknown[][] } },
  call: number,
  idx: number,
): unknown {
  return m.mock.calls[call][idx];
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  draftPathToMint = "/appdata/sleap-drafts/sleap-draft-train-abc.slp";
  newTauriDraftPathMock.mockClear();
  recordTauriDraftSaveMock.mockClear();
  dirtyFrameTracker.clear();
});

describe("maybeAutosaveLabelsDraft — desktop (Tauri) branch", () => {
  it("does nothing when the project is not dirty", async () => {
    useAppStore.setState({
      labels: fakeLabels(),
      hasChanges: false,
      isLoading: false,
      projectPath: null,
      filename: "train.slp",
    });
    await maybeAutosaveLabelsDraft();
    expect(recordTauriDraftSaveMock).not.toHaveBeenCalled();
  });

  it("does nothing while a load/save is in progress", async () => {
    useAppStore.setState({
      labels: fakeLabels(),
      hasChanges: true,
      isLoading: true,
      projectPath: null,
      filename: "train.slp",
    });
    await maybeAutosaveLabelsDraft();
    expect(recordTauriDraftSaveMock).not.toHaveBeenCalled();
  });

  it("saves a draft when dirty WITHOUT marking the project clean", async () => {
    useAppStore.setState({
      labels: fakeLabels(),
      hasChanges: true,
      isLoading: false,
      projectPath: null, // null → skips the source-snapshot stat (no Tauri fs)
      filename: "train.slp",
      labelsDraftPath: null,
    });
    dirtyFrameTracker.markStructural(); // a real change → first tick writes a full base

    await maybeAutosaveLabelsDraft();

    // Minted a new draft path and recorded the draft.
    expect(newTauriDraftPathMock).toHaveBeenCalledTimes(1);
    expect(recordTauriDraftSaveMock).toHaveBeenCalledTimes(1);
    expect(callArg(recordTauriDraftSaveMock, 0, 1)).toMatchObject({
      draftPath: draftPathToMint,
      projectPath: null,
      displayName: "train.slp",
    });
    // Committed the draft path so continued edits + a later ⌘S target it.
    expect(useAppStore.getState().labelsDraftPath).toBe(draftPathToMint);
    // THE KEY INVARIANT: desktop draft is only a net → still dirty vs disk.
    expect(useAppStore.getState().hasChanges).toBe(true);
  });

  it("writes no draft and no journal for a project opened View only (SLP format 3.0)", async () => {
    const viewOnly = {
      videos: [],
      sourceFormat: { formatId: 3, access: "view", summary: {}, labelsPath: "/data/x.slp" },
    } as unknown as Labels;
    useAppStore.setState({
      labels: viewOnly,
      hasChanges: true,
      isLoading: false,
      projectPath: null,
      filename: "x.slp",
      labelsDraftPath: null,
    });
    dirtyFrameTracker.markStructural();

    await maybeAutosaveLabelsDraft();

    expect(newTauriDraftPathMock).not.toHaveBeenCalled();
    expect(recordTauriDraftSaveMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().labelsDraftPath).toBeNull();

    // The same project opened for editing does get its draft.
    useAppStore.setState({
      labels: { ...viewOnly, sourceFormat: { formatId: 3, access: "edit", summary: {}, labelsPath: "/data/x.slp" } } as unknown as Labels,
    });
    await maybeAutosaveLabelsDraft();
    expect(recordTauriDraftSaveMock).toHaveBeenCalledTimes(1);
  });

  it("reuses an already-minted draft path instead of minting a new one", async () => {
    const existing = "/appdata/sleap-drafts/sleap-draft-existing-xyz.slp";
    useAppStore.setState({
      labels: fakeLabels(),
      hasChanges: true,
      isLoading: false,
      projectPath: null,
      filename: "train.slp",
      labelsDraftPath: existing,
    });
    dirtyFrameTracker.markStructural(); // a real change → first tick writes a full base

    await maybeAutosaveLabelsDraft();

    expect(newTauriDraftPathMock).not.toHaveBeenCalled();
    expect(callArg(recordTauriDraftSaveMock, 0, 1)).toMatchObject({
      draftPath: existing,
    });
    expect(useAppStore.getState().labelsDraftPath).toBe(existing);
  });

  it("skips autosave (and does not re-arm) when labels have invalidated range backends", async () => {
    const invalidated = fakeLabels();
    markRangeBackendsInvalidated(invalidated);
    useAppStore.setState({
      labels: invalidated,
      hasChanges: true,
      isLoading: false,
      projectPath: "/data/big.pkg.slp",
      filename: "big.pkg.slp",
      labelsDraftPath: null,
    });
    dirtyFrameTracker.markStructural();
    const reArm = vi.fn();

    await maybeAutosaveLabelsDraft(reArm);

    expect(newTauriDraftPathMock).not.toHaveBeenCalled();
    expect(recordTauriDraftSaveMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().labelsDraftPath).toBeNull();
    expect(reArm).not.toHaveBeenCalled();

    // Also skipped when a live video holds an already-retired streaming reader.
    const fakeReader = { close: async () => {}, getDatasetValue: async () => ({ value: new Uint8Array() }) };
    const withRetiredReader = {
      videos: [{ filename: "/data/big2.pkg.slp", hasEmbeddedImages: true, backend: { h5file: fakeReader } }],
    } as unknown as Labels;
    markDiskRangeBackedLabels(withRetiredReader, "/data/big2.pkg.slp");
    await retireDiskRangeBackends(withRetiredReader);
    useAppStore.setState({
      labels: withRetiredReader,
      hasChanges: true,
      isLoading: false,
      projectPath: "/data/big2.pkg.slp",
      filename: "big2.pkg.slp",
      labelsDraftPath: null,
    });

    await maybeAutosaveLabelsDraft(reArm);

    expect(newTauriDraftPathMock).not.toHaveBeenCalled();
    expect(recordTauriDraftSaveMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().labelsDraftPath).toBeNull();
    expect(reArm).not.toHaveBeenCalled();
  });
});
