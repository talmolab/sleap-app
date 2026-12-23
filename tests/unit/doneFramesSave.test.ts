/**
 * Done-for marks (doneFrames.ts) through the app's own Save: a project opened
 * from a 2.x file that gains marks can't be patched in place (sleap-io.js's
 * real gate refuses), asks once to upgrade, saves as SLP 3.0, and reopens
 * with the marks. sleap-io.js is real; only the disk is mocked.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "../bun-test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import h5wasm from "h5wasm/node";
import {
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
  saveSlpToBytes,
} from "@talmolab/sleap-io.js";
import type { SlpFormatAnswer } from "@/stores/slpFormatStore";

const diskFiles = new Map<string, Uint8Array>();
const toastError = vi.fn();

vi.mock("@/lib/notify", () => ({
  toast: Object.assign(vi.fn(), { info: vi.fn(), success: vi.fn(), error: toastError, warning: vi.fn() }),
}));
vi.mock("@/platform/index", () => ({
  isTauri: true,
  getPlatform: async () => ({
    isTauri: true,
    writeFile: async (path: string, bytes: Uint8Array) => void diskFiles.set(path, new Uint8Array(bytes)),
    showSaveDialog: async () => null,
  }),
}));
// The in-place patch path needs native file handles; its gate is checked
// directly below with sleap-io.js's real `checkInPlaceWritable`.
vi.mock("@/lib/saveLabelsInPlace", () => ({
  saveLabelsInPlace: vi.fn(async () => ({ ok: false as const, reason: "test: full save" })),
}));

const { useAppStore } = await import("@/stores/appStore");
const { useSlpFormatStore } = await import("@/stores/slpFormatStore");
const { saveProjectAsSlp } = await import("@/lib/saveProject");
const { inspectProjectFormat, describeFormat3Features } = await import("@/lib/slpFormatStatus");
const { CommandContext } = await import("@/commands/CommandContext");
const { SetFrameDone } = await import("@/commands/editCommands");
const commandContext = new CommandContext();
const { readDoneMarks } = await import("@/lib/doneFrames");

const tmpDir = mkdtempSync(join(tmpdir(), "sleap-app-done-"));
afterAll(() => rmSync(tmpDir, { recursive: true, force: true }));

function answerNextPrompt(answer: SlpFormatAnswer): void {
  const unsub = useSlpFormatStore.subscribe((s) => {
    if (!s.prompt) return;
    unsub();
    queueMicrotask(() => useSlpFormatStore.getState().respond(answer));
  });
}

/** sleap-io.js's real in-place gate for `labels` against the file `onDiskBytes`. */
async function inPlaceGate(labels: Labels, onDiskBytes: Uint8Array) {
  await h5wasm.ready;
  const filePath = join(tmpDir, `probe-${Math.random().toString(16).slice(2)}.slp`);
  writeFileSync(filePath, onDiskBytes);
  const onDiskLabels = await loadSlp(onDiskBytes, { openVideos: false });
  const h5 = new h5wasm.File(filePath, "r");
  try {
    const newMetadataJson = buildMetadataJson(labels);
    const onDisk = {
      tracksJson: buildTracksJson(onDiskLabels.tracks),
      suggestionsJson: buildSuggestionsJson(onDiskLabels.suggestions, onDiskLabels.videos),
      metadataJson: buildMetadataJson(onDiskLabels),
      videos: buildVideoSignatures(onDiskLabels.videos),
    };
    const update = buildLabelTableUpdate(
      labels,
      onDisk.metadataJson !== newMetadataJson ? { metadataJson: newMetadataJson } : {},
    );
    return checkInPlaceWritable(update, onDiskTablesFromFile(h5), { onDisk, expected: buildExpectedSidecars(labels) });
  } finally {
    h5.close();
  }
}

beforeEach(() => {
  diskFiles.clear();
  toastError.mockClear();
  useAppStore.setState(useAppStore.getInitialState());
  useSlpFormatStore.setState({ prompt: null });
  commandContext.reset();
});

describe("done-for marks through the app's Save", () => {
  it("a 2.x project gaining marks saves as 3.0 and reopens with them", async () => {
    const mouse = new Skeleton({ nodes: ["head", "tail"], name: "mouse" });
    const pellet = new Skeleton({ nodes: ["centroid"], name: "pellet" });
    const video = new Video({ filename: "/data/movie.mp4", backendMetadata: { shape: [20, 64, 64, 1] }, openBackend: false });
    const inst = new Instance({
      skeleton: mouse,
      points: [
        { xy: [10, 20], visible: true, complete: true },
        { xy: [30, 40], visible: true, complete: true },
      ],
    });
    const seed = new Labels({
      videos: [video],
      skeletons: [mouse, pellet],
      labeledFrames: [new LabeledFrame({ video, frameIdx: 0, instances: [inst] })],
    });
    const v2Bytes = await saveSlpToBytes(seed, { slpVersion: "v2" });
    const labels = await loadSlp(v2Bytes, { openVideos: false });
    const store = useAppStore.getState();
    store.setLabels(labels, "proj.slp", "/data/proj.slp");
    store.setVideo(labels.videos[0]);
    store.setLabeledFrame(labels.labeledFrames[0]);
    useAppStore.setState({ frameIdx: 0, skeleton: labels.skeletons[0] });
    diskFiles.set("/data/proj.slp", v2Bytes);

    // Frame 0: done for the mouse and for the pellet (none there); frame 5: done for the pellet.
    await commandContext.execute(SetFrameDone, { kind: "skeleton", name: "mouse" });
    await commandContext.execute(SetFrameDone, { kind: "skeleton", name: "pellet" });
    useAppStore.setState({ frameIdx: 5, labeledFrame: null });
    await commandContext.execute(SetFrameDone, { kind: "skeleton", name: "pellet" });

    // The 2.x file can't take frame metadata in place.
    expect((await inPlaceGate(labels, v2Bytes)).ok).toBe(false);
    // The upgrade question says it in words, not by the key.
    const status = inspectProjectFormat(labels);
    expect(status?.pendingUpgradeFromV2).toBe(true);
    expect(describeFormat3Features(status!.summary)).toContain("Frames marked done for a skeleton or box category");

    answerNextPrompt("upgrade-v3");
    await saveProjectAsSlp(labels, "proj.slp");
    expect(toastError).not.toHaveBeenCalled();
    const saved = diskFiles.get("/data/proj.slp")!;
    const back = await loadSlp(saved, { openVideos: false });
    expect(back.sourceFormat?.formatId).toBe(3);
    const frames = new Map(back.labeledFrames.map((f) => [f.frameIdx, f]));
    expect(readDoneMarks(frames.get(0))).toEqual({ skeletons: ["mouse", "pellet"], categories: [] });
    expect(readDoneMarks(frames.get(5))).toEqual({ skeletons: ["pellet"], categories: [] });
    expect(frames.get(5)!.instances.length).toBe(0);
  });
});
