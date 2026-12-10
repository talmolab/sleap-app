/**
 * Regression tests against real `@talmolab/sleap-io.js@0.6.0-alpha.2` verifying
 * the explicit `markSavedToSource` contract and non-mutating byte serializers:
 *
 *  1. 2.x project -> hide/occlude a point -> `serializeLabelsDraft` autosave
 *     does NOT clear `pendingUpgradeFromV2` or mutate `_slpLayout` /
 *     `_sourceFormatId` -> Undo restores `"v2"` and in-place writability.
 *  2. Format 3.0 `keep` project -> non-source legacy-2.x copy via
 *     `saveSlpToBytes(..., { slpVersion: "v2", unlabeledAs: "absent" })` AND
 *     `saveSlpCopy(..., { slpVersion: "v2", unlabeledAs: "absent" })` does NOT
 *     downgrade subsequent default saves to 2.x.
 *  3. Category / identity link edit -> in-place gate refuses -> full save to
 *     source via `saveProjectAsSlp` calls `markSavedToSource` -> subsequent
 *     pose-only edit passes `checkInPlaceWritable` / `checkSidecarsUnchanged`.
 *  4. Failed disk writes (both plain `writeFile` and atomic `renameFile`, plus
 *     failed browser `writable.close()` and non-durable anchor downloads) NEVER
 *     call `markSavedToSource`, while durable browser File System Access saves
 *     DO call `markSavedToSource` after `writable.close()` succeeds.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import h5wasm from "h5wasm/node";
import {
  Category,
  Identity,
  Instance,
  LabeledFrame,
  Labels,
  Skeleton,
  Video,
  buildExpectedSidecars,
  buildLabelTableUpdate,
  buildMetadataJson,
  buildSuggestionsJson,
  buildTracksJson,
  buildVideoSignatures,
  checkInPlaceWritable,
  loadSlp,
  onDiskTablesFromFile,
  resolveSlpVersion,
  saveSlpToBytes,
  type OnDiskSidecars,
} from "@talmolab/sleap-io.js";
import { serializeLabelsDraft } from "@/lib/labelsDraft";
import { inspectProjectFormat, resetFormat3UpgradeTracking } from "@/lib/slpFormatStatus";
import { describeFormat3Drops } from "@/lib/slpAccess";
import { commandContext, ToggleNodeVisibility } from "@/commands";
import type { SlpFormatAnswer } from "@/stores/slpFormatStore";

// --- Platform / disk mocks (sleap-io.js itself is 100% REAL!) ----------------
let platformIsTauri = true;
let writeFileError: Error | null = null;
let renameFileError: Error | null = null;
let saveDialogPath: string | null = "/data/export.v2.slp";
const diskFiles = new Map<string, Uint8Array>();
const toastError = vi.fn();
const toastSuccess = vi.fn();
const toastInfo = vi.fn();

vi.mock("@/lib/notify", () => ({
  toast: Object.assign(vi.fn(), {
    info: toastInfo,
    success: toastSuccess,
    error: toastError,
    warning: vi.fn(),
  }),
}));

vi.mock("@/platform/index", () => ({
  get isTauri() {
    return platformIsTauri;
  },
  getPlatform: async () => ({
    isTauri: platformIsTauri,
    writeFile: async (path: string, bytes: Uint8Array) => {
      if (writeFileError) throw writeFileError;
      diskFiles.set(path, new Uint8Array(bytes));
    },
    showSaveDialog: async () => saveDialogPath,
  }),
}));

vi.mock("@/lib/nativeWrite", () => ({
  renameFile: async (from: string, to: string) => {
    if (renameFileError) throw renameFileError;
    const bytes = diskFiles.get(from);
    if (bytes) {
      diskFiles.set(to, bytes);
      diskFiles.delete(from);
    }
  },
  removeFile: async (path: string) => {
    diskFiles.delete(path);
  },
  copyFile: vi.fn(async () => {}),
  writeOpen: vi.fn(async () => {}),
  writeOpenAppend: vi.fn(async () => {}),
  writeAt: vi.fn(async () => {}),
  readAt: vi.fn(async () => new Uint8Array()),
  truncateFile: vi.fn(async () => {}),
  writeClose: vi.fn(async () => {}),
  withNativeWriteHandle: <T,>(work: () => Promise<T>) => work(),
}));

vi.mock("@/lib/nativeRange", () => ({
  fileSize: vi.fn(async () => 1000),
  readRange: vi.fn(),
}));

vi.mock("@/lib/saveLabelsInPlace", () => ({
  saveLabelsInPlace: vi.fn(async () => ({
    ok: false as const,
    reason: "simulated fallback to full save",
  })),
}));

const { useAppStore } = await import("@/stores/appStore");
const { useSlpFormatStore } = await import("@/stores/slpFormatStore");
const { saveProjectAsSlp, saveSlpCopy } = await import("@/lib/saveProject");

type LabelsInternals = Labels & {
  _slpLayout?: "v2" | "v3" | null;
  _sourceFormatId?: number | null;
  _loadedCategories?: string | null;
};

let tmpDir: string;
const activeUnsubs: Array<() => void> = [];

function answerNextPrompt(answer: SlpFormatAnswer): void {
  const unsub = useSlpFormatStore.subscribe((s) => {
    if (!s.prompt) return;
    unsub();
    queueMicrotask(() => useSlpFormatStore.getState().respond(answer));
  });
  activeUnsubs.push(unsub);
}

/**
 * Run sleap-io.js's real `checkInPlaceWritable` gate for `labels` against real
 * HDF5 `onDiskBytes` using the exact same `OnDiskSidecars` fields that
 * `saveLabelsInPlace.ts`'s `probeOnDisk` supplies (tracks, suggestions,
 * metadata, videos — relying on `labels._loadedCategories` and instance link
 * snapshots captured at load or via `markSavedToSource`).
 */
async function checkInPlaceAgainstBytes(labels: Labels, onDiskBytes: Uint8Array) {
  await h5wasm.ready;
  const filePath = join(tmpDir, `probe-${Date.now()}-${Math.random().toString(16).slice(2)}.slp`);
  writeFileSync(filePath, onDiskBytes);
  const onDiskLabels = await loadSlp(onDiskBytes, { openVideos: false });
  const h5 = new h5wasm.File(filePath, "r");
  try {
    const tables = onDiskTablesFromFile(h5);
    const onDiskSidecars: OnDiskSidecars = {
      tracksJson: buildTracksJson(onDiskLabels.tracks),
      suggestionsJson: buildSuggestionsJson(onDiskLabels.suggestions, onDiskLabels.videos),
      metadataJson: buildMetadataJson(onDiskLabels),
      videos: buildVideoSignatures(onDiskLabels.videos),
    };
    const newMetadataJson = buildMetadataJson(labels);
    const metadataChanged = onDiskSidecars.metadataJson !== newMetadataJson;
    const update = buildLabelTableUpdate(
      labels,
      metadataChanged ? { metadataJson: newMetadataJson } : {},
    );
    const expected = buildExpectedSidecars(labels);
    return checkInPlaceWritable(update, tables, {
      onDisk: onDiskSidecars,
      expected,
    });
  } finally {
    h5.close();
  }
}

async function makeLoadedV2Project() {
  const skeleton = new Skeleton({ nodes: ["head", "tail"], name: "mouse" });
  const video = new Video({
    filename: "/data/movie.mp4",
    backendMetadata: { shape: [20, 64, 64, 1] },
    openBackend: false,
  });
  const inst = new Instance({
    skeleton,
    points: [
      { xy: [10, 20], visible: true, complete: true },
      { xy: [30, 40], visible: true, complete: true },
    ],
  });
  const seed = new Labels({
    videos: [video],
    skeletons: [skeleton],
    labeledFrames: [new LabeledFrame({ video, frameIdx: 0, instances: [inst] })],
  });
  const v2Bytes = await saveSlpToBytes(seed, { slpVersion: "v2" });
  const labels = (await loadSlp(v2Bytes, { openVideos: false })) as LabelsInternals;
  const store = useAppStore.getState();
  store.setLabels(labels, "proj.slp", "/data/proj.slp");
  store.setVideo(labels.videos[0]);
  store.setLabeledFrame(labels.labeledFrames[0]);
  diskFiles.set("/data/proj.slp", v2Bytes);
  return { labels, v2Bytes };
}

async function makeLoadedV3Project() {
  const skeleton = new Skeleton({ nodes: ["head", "tail"], name: "mouse" });
  const video = new Video({
    filename: "/data/movie.mp4",
    backendMetadata: { shape: [20, 64, 64, 1] },
    openBackend: false,
  });
  const inst = new Instance({
    skeleton,
    points: [
      { xy: [10, 20], visible: true, complete: true },
      { xy: [NaN, NaN], visible: false, complete: false, labeled: false },
    ],
  });
  inst.metadata = { annotator: "alice" };
  const seed = new Labels({
    videos: [video],
    skeletons: [skeleton],
    labeledFrames: [new LabeledFrame({ video, frameIdx: 0, instances: [inst] })],
  });
  const v3Bytes = await saveSlpToBytes(seed, { slpVersion: "v3" });
  const labels = (await loadSlp(v3Bytes, { openVideos: false })) as LabelsInternals;
  const store = useAppStore.getState();
  store.setLabels(labels, "proj_v3.slp", "/data/proj_v3.slp");
  store.setVideo(labels.videos[0]);
  store.setLabeledFrame(labels.labeledFrames[0]);
  diskFiles.set("/data/proj_v3.slp", v3Bytes);
  return { labels, v3Bytes };
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "slp-alpha2-test-"));
  platformIsTauri = true;
  writeFileError = null;
  renameFileError = null;
  saveDialogPath = "/data/export.v2.slp";
  diskFiles.clear();
  useAppStore.setState(useAppStore.getInitialState());
  useSlpFormatStore.setState({
    prompt: null,
    saveSlpCopyDialogOpen: false,
    saveSlpCopyInitialVersion: "auto",
  });
  toastError.mockClear();
  toastSuccess.mockClear();
  toastInfo.mockClear();
});

afterEach(() => {
  while (activeUnsubs.length) activeUnsubs.pop()!();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("sleap-io.js 0.6.0-alpha.2 source-state & format-lifecycle regressions", () => {
  it("2.x project -> hide/occlude point -> serializeLabelsDraft autosave leaves pendingUpgradeFromV2/_slpLayout/_sourceFormatId untouched -> Undo restores v2 and in-place writability", async () => {
    const { labels, v2Bytes } = await makeLoadedV2Project();
    resetFormat3UpgradeTracking(labels);

    const initialLayout = labels._slpLayout;
    const initialSourceFormatId = labels._sourceFormatId;
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
    expect(inspectProjectFormat(labels)?.pillLabel).toBe("SLP 2.x");
    expect(inspectProjectFormat(labels)?.pendingUpgradeFromV2).toBe(false);

    // Hide/occlude node 1 (visible -> occluded, keeping finite coordinates [30, 40]).
    await commandContext.execute(ToggleNodeVisibility, {
      nodes: [{ instanceIdx: 0, nodeIdx: 1 }],
    });

    const occludedStatus = inspectProjectFormat(labels)!;
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v3");
    expect(occludedStatus.willWriteFormat3).toBe(true);
    expect(occludedStatus.pendingUpgradeFromV2).toBe(true);
    expect(occludedStatus.pillLabel).toBe("SLP 3.0 (pending save)");
    expect(occludedStatus.summary.occludedPoints).toBe(1);
    expect(describeFormat3Drops(occludedStatus.summary)).toContain(
      "1 occluded node (1 in user instances): hidden coordinates are cleared on load by default in SLP 2.x",
    );

    // Autosave draft serializes SLP 3.0 bytes WITHOUT mutating source layout/format state!
    const draftBytes = await serializeLabelsDraft(labels);
    expect(draftBytes.byteLength).toBeGreaterThan(0);
    const draftReloaded = await loadSlp(draftBytes, { openVideos: false });
    expect(draftReloaded.sourceFormat?.formatId).toBe(3);

    expect(labels._slpLayout).toBe(initialLayout);
    expect(labels._sourceFormatId).toBe(initialSourceFormatId);
    const statusAfterAutosave = inspectProjectFormat(labels)!;
    expect(statusAfterAutosave.pendingUpgradeFromV2).toBe(true);
    expect(statusAfterAutosave.pillLabel).toBe("SLP 3.0 (pending save)");

    // Undo restores the point to visible -> project cleanly reverts to SLP 2.x
    // and remains in-place writable against the original on-disk 2.x file!
    expect(commandContext.undo()).toBe(true);
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
    expect(labels._slpLayout).toBe(initialLayout);
    expect(labels._sourceFormatId).toBe(initialSourceFormatId);
    const statusAfterUndo = inspectProjectFormat(labels)!;
    expect(statusAfterUndo.willWriteFormat3).toBe(false);
    expect(statusAfterUndo.pendingUpgradeFromV2).toBe(false);
    expect(statusAfterUndo.pillLabel).toBe("SLP 2.x");

    const gate = await checkInPlaceAgainstBytes(labels, v2Bytes);
    expect(gate).toEqual({ ok: true });
  });

  it("Format 3.0 keep project -> non-source legacy-2.x copy does NOT downgrade subsequent default saves to 2.x", async () => {
    const { labels } = await makeLoadedV3Project();
    expect(labels.sourceFormat?.access).toBe("keep");
    expect(labels._sourceFormatId).toBe(3);
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v3");

    // 1. Direct non-source legacy-2.x serialization via saveSlpToBytes.
    const v2CopyBytes = await saveSlpToBytes(labels, {
      slpVersion: "v2",
      unlabeledAs: "absent",
    });
    const v2CopyLoaded = await loadSlp(v2CopyBytes, { openVideos: false });
    expect(v2CopyLoaded.sourceFormat).toBeNull();

    // Must NOT mutate layout or downgrade subsequent auto saves.
    expect(labels._slpLayout).not.toBe("v2");
    expect(labels._sourceFormatId).toBe(3);
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v3");

    // 2. App-level non-source legacy-2.x export via saveSlpCopy.
    saveDialogPath = "/data/proj_v3.v2.slp";
    const exportedPath = await saveSlpCopy(labels, "proj_v3.slp", {
      slpVersion: "v2",
      unlabeledAs: "absent",
    });
    expect(exportedPath).toBe("/data/proj_v3.v2.slp");
    const exportedLoaded = await loadSlp(diskFiles.get("/data/proj_v3.v2.slp")!, {
      openVideos: false,
    });
    expect(exportedLoaded.sourceFormat).toBeNull();

    // Subsequent default save STILL targets and writes format 3.0!
    expect(labels._slpLayout).not.toBe("v2");
    expect(labels._sourceFormatId).toBe(3);
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v3");

    const subsequentDefaultBytes = await saveSlpToBytes(labels);
    const subsequentReloaded = await loadSlp(subsequentDefaultBytes, {
      openVideos: false,
    });
    expect(subsequentReloaded.sourceFormat?.formatId).toBe(3);
    expect(subsequentReloaded.labeledFrames[0].instances[0].metadata).toEqual({
      annotator: "alice",
    });
  });

  it("category & identity edits refuse in-place until full save calls markSavedToSource, after which pose-only edits pass checkInPlaceWritable", async () => {
    const { labels, v3Bytes } = await makeLoadedV3Project();

    // Baseline: unchanged loaded file passes the in-place gate.
    expect(await checkInPlaceAgainstBytes(labels, v3Bytes)).toEqual({ ok: true });

    // Edit category catalog AND assign category + identity on the instance.
    const cat = new Category({ name: "grooming", metadata: { color: "blue" } });
    const id = new Identity({ name: "mouse-A" });
    labels.categories.push(cat);
    labels.identities.push(id);
    const inst = labels.labeledFrames[0].instances[0];
    inst.category = "grooming";
    inst.identity = id;

    // Before full save, in-place gate MUST refuse (categories / links changed).
    const preSaveGate = await checkInPlaceAgainstBytes(labels, v3Bytes);
    expect(preSaveGate.ok).toBe(false);

    // Full save to source writes new bytes AND calls markSavedToSource(labels).
    await saveProjectAsSlp(labels, "proj_v3.slp");
    expect(toastError).not.toHaveBeenCalled();
    const savedBytes = diskFiles.get("/data/proj_v3.slp")!;
    expect(savedBytes).toBeDefined();

    // Subsequent pose-only edit on the same Labels instance now passes
    // checkSidecarsUnchanged / checkInPlaceWritable against the saved file!
    inst.points[0].xy = [15, 25];
    const postSaveGate = await checkInPlaceAgainstBytes(labels, savedBytes);
    expect(postSaveGate).toEqual({ ok: true });
  });

  it("failed disk write (writeFile or atomic renameFile) does NOT call markSavedToSource", async () => {
    // Case A: plain writeFile failure on 2.x -> 3.0 occluded upgrade save.
    const { labels: v2Labels } = await makeLoadedV2Project();
    resetFormat3UpgradeTracking(v2Labels);
    v2Labels.labeledFrames[0].instances[0].points[1].visible = false;
    expect(inspectProjectFormat(v2Labels)?.pendingUpgradeFromV2).toBe(true);

    const prevLayout = v2Labels._slpLayout;
    const prevFormatId = v2Labels._sourceFormatId;
    writeFileError = new Error("ENOSPC disk full");
    answerNextPrompt("upgrade-v3");
    await saveProjectAsSlp(v2Labels, "proj.slp");

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(v2Labels._slpLayout).toBe(prevLayout);
    expect(v2Labels._sourceFormatId).toBe(prevFormatId);
    expect(inspectProjectFormat(v2Labels)?.pendingUpgradeFromV2).toBe(true);
    expect(inspectProjectFormat(v2Labels)?.pillLabel).toBe("SLP 3.0 (pending save)");

    // Case B: atomic renameFile failure on embedded project after category edit
    // must NOT update `_loadedCategories`, so checkInPlaceWritable still refuses.
    writeFileError = null;
    renameFileError = new Error("EACCES rename failed");
    const { labels: v3Labels, v3Bytes } = await makeLoadedV3Project();
    // Simulate small embedded video so saveProjectAsSlp uses writeSlpBytesAtomic.
    Object.defineProperty(v3Labels.videos[0], "hasEmbeddedImages", {
      value: true,
      configurable: true,
    });
    const prevLoadedCats = v3Labels._loadedCategories;
    v3Labels.categories.push(new Category({ name: "rearing" }));

    await saveProjectAsSlp(v3Labels, "proj_v3.slp");
    expect(toastError).toHaveBeenCalledTimes(2);
    expect(v3Labels._loadedCategories).toBe(prevLoadedCats);

    // Strip the simulated embedded flag so buildVideoSignatures matches v3Bytes
    // and verify the category check STILL refuses in-place.
    Object.defineProperty(v3Labels.videos[0], "hasEmbeddedImages", {
      value: false,
      configurable: true,
    });
    const gateAfterFailedAtomic = await checkInPlaceAgainstBytes(v3Labels, v3Bytes);
    expect(gateAfterFailedAtomic.ok).toBe(false);
  });

  it("browser File System Access durable save calls markSavedToSource only after writable.close() succeeds; anchor download does NOT", async () => {
    platformIsTauri = false;
    const origPicker = (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    try {
      // 1. Non-Chromium anchor download (no showSaveFilePicker): durable=false -> NO markSavedToSource.
      delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
      URL.createObjectURL = () => "blob:mock";
      URL.revokeObjectURL = () => {};
      const { labels: anchorLabels } = await makeLoadedV2Project();
      resetFormat3UpgradeTracking(anchorLabels);
      anchorLabels.labeledFrames[0].instances[0].points[1].visible = false;
      useAppStore.getState().set("projectPath", null);

      await saveProjectAsSlp(anchorLabels, "proj.slp");
      expect(anchorLabels._slpLayout).not.toBe("v3");
      expect(inspectProjectFormat(anchorLabels)?.pendingUpgradeFromV2).toBe(true);

      // 2. Chromium File System Access handle whose writable.close() fails -> NO markSavedToSource.
      let closeError: Error | null = new Error("quota exceeded");
      const mockHandle = {
        name: "proj.slp",
        queryPermission: async () => "granted" as PermissionState,
        requestPermission: async () => "granted" as PermissionState,
        createWritable: async () => ({
          write: async () => {},
          close: async () => {
            if (closeError) throw closeError;
          },
        }),
      } as unknown as FileSystemFileHandle;

      (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = async () =>
        mockHandle;

      const { labels: browserLabels } = await makeLoadedV2Project();
      resetFormat3UpgradeTracking(browserLabels);
      browserLabels.labeledFrames[0].instances[0].points[1].visible = false;
      useAppStore.getState().set("projectPath", null);
      useAppStore.getState().set("projectFileHandle", null);

      await saveProjectAsSlp(browserLabels, "proj.slp", /* forceDialog */ true);
      expect(toastError).toHaveBeenCalled();
      expect(browserLabels._slpLayout).not.toBe("v3");
      expect(inspectProjectFormat(browserLabels)?.pendingUpgradeFromV2).toBe(true);

      // 3. Chromium File System Access save succeeds -> markSavedToSource runs!
      closeError = null;
      toastError.mockClear();
      await saveProjectAsSlp(browserLabels, "proj.slp", /* forceDialog */ true);
      expect(toastError).not.toHaveBeenCalled();
      expect(browserLabels._slpLayout).toBe("v3");
      expect(browserLabels._sourceFormatId).toBe(3);
      expect(inspectProjectFormat(browserLabels)?.pendingUpgradeFromV2).toBe(false);
      expect(inspectProjectFormat(browserLabels)?.pillLabel).toBe("SLP 3.0");
    } finally {
      if (origPicker === undefined) {
        delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
      } else {
        (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = origPicker;
      }
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});
