/**
 * `saveLabelsInPlace` against real files, with the real sleap-io.js gate and
 * in-place writer, for SLP format 3.0 files that keep their skeletons in the
 * `/skeletons_json` dataset and for 2.x files that keep them in the `/metadata`
 * `json` attribute:
 *  (a) a pose-only edit saves in place and leaves `/skeletons_json` as it was;
 *  (b) a node renamed to a same-length or shorter name saves in place: the
 *      dataset keeps its size, NUL-padded, and the rename reads back;
 *  (c) an added node outgrows the dataset, so the save refuses before writing
 *      anything and the caller falls back to a full re-save;
 *  (d) a 2.x file still saves a rename in place through the attribute.
 *
 * Only the app's native seams are replaced: the range reader and the write
 * worker are thin adapters over h5wasm on the same file (the worker runs the
 * same writer as `writeLabelTablesInPlace`, kept in lockstep in sleap-io.js),
 * and the native file handles are not used.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "../bun-test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import h5wasm from "h5wasm/node";
import * as sio from "@talmolab/sleap-io.js";

let lastProbedPath = "";

/** The range reader, over h5wasm on the file `fileSize` was last asked about. */
class H5wasmStreamingFile {
  private file: InstanceType<typeof h5wasm.File> | null = null;
  async openRange() {
    await h5wasm.ready;
    this.file = new h5wasm.File(lastProbedPath, "r");
  }
  keys(): string[] {
    return this.file!.keys();
  }
  async getKeys(path: string): Promise<string[]> {
    const g = this.file!.get(path) as { keys?: () => string[] } | null;
    if (!g || typeof g.keys !== "function") throw new Error(`not a group: ${path}`);
    return g.keys();
  }
  async getDatasetMeta(path: string) {
    const ds = this.file!.get(path) as { shape?: number[]; dtype?: unknown; metadata?: unknown };
    if (!ds) throw new Error(`Dataset not found: ${path}`);
    return { shape: ds.shape, dtype: ds.dtype, metadata: ds.metadata };
  }
  async getDatasetValue(path: string, slice?: Array<[number, number] | []>) {
    const ds = this.file!.get(path) as {
      value: unknown;
      dtype: unknown;
      shape: number[];
      slice: (r: Array<[number, number] | []>) => unknown;
    };
    if (!ds) throw new Error(`Dataset not found: ${path}`);
    return { value: slice ? ds.slice(slice) : ds.value, shape: ds.shape, dtype: ds.dtype };
  }
  async getAttrs(path: string): Promise<Record<string, unknown>> {
    const obj = this.file!.get(path) as { attrs: Record<string, { value: unknown }> };
    const out: Record<string, unknown> = {};
    for (const [k, a] of Object.entries(obj.attrs)) out[k] = a.value;
    return out;
  }
  async close() {
    this.file?.close();
    this.file = null;
  }
}

/** The write worker, running sleap-io.js's in-place writer on the file. */
class H5wasmStreamingWriter {
  private path = "";
  async openWrite(_sink: unknown, path: string) {
    await h5wasm.ready;
    this.path = path;
  }
  async updateLabelsInPlace(update: sio.LabelTableUpdate) {
    const file = new h5wasm.File(this.path, "a");
    try {
      sio.writeLabelTablesInPlace(file, update);
      return { success: true };
    } catch (e) {
      return { success: false, error: (e as Error).message };
    } finally {
      file.close();
    }
  }
  async close() {}
}

vi.mock("@talmolab/sleap-io.js", () => ({
  ...sio,
  StreamingH5File: H5wasmStreamingFile,
  StreamingH5Writer: H5wasmStreamingWriter,
}));
vi.mock("@/lib/nativeRange", () => ({
  fileSize: vi.fn(async (path: string) => {
    lastProbedPath = path;
    return statSync(path).size;
  }),
  readRange: vi.fn(),
}));
vi.mock("@/lib/nativeWrite", () => ({
  withNativeWriteHandle: <T,>(work: () => Promise<T>) => work(),
  writeOpenAppend: vi.fn(async () => {}),
  writeAt: vi.fn(),
  readAt: vi.fn(),
  truncateFile: vi.fn(),
  writeClose: vi.fn(async () => {}),
}));

import { saveLabelsInPlace } from "@/lib/saveLabelsInPlace";

const SOURCE = join(import.meta.dir, "../fixtures/minimal_instance.slp");
const tmpDir = mkdtempSync(join(tmpdir(), "sleap-app-skeljson-"));
let v3Bytes: Uint8Array;
let v2Bytes: Uint8Array;

beforeAll(async () => {
  Object.defineProperty(globalThis, "crossOriginIsolated", { value: true, configurable: true });
  const g = globalThis as { SharedArrayBuffer?: unknown };
  g.SharedArrayBuffer ??= ArrayBuffer;
  const labels = await sio.loadSlp(new Uint8Array(readFileSync(SOURCE)), { openVideos: false });
  // Node names with room for a shorter rename ("A"/"B" in the fixture).
  renameNode(labels, 0, "head");
  renameNode(labels, 1, "thorax");
  v3Bytes = await sio.saveSlpToBytes(labels, { slpVersion: "v3" });
  v2Bytes = await sio.saveSlpToBytes(labels, { slpVersion: "v2" });
});
afterAll(() => rmSync(tmpDir, { recursive: true, force: true }));

let counter = 0;
/** Write `bytes` to a fresh file and load it back as the app would edit it. */
async function openCopy(bytes: Uint8Array): Promise<{ path: string; labels: sio.Labels }> {
  const path = join(tmpDir, `case${counter++}.slp`);
  writeFileSync(path, bytes);
  const labels = await sio.loadSlp(new Uint8Array(readFileSync(path)), { openVideos: false });
  return { path, labels };
}

async function reload(path: string): Promise<sio.Labels> {
  return sio.loadSlp(new Uint8Array(readFileSync(path)), { openVideos: false });
}

/** The raw `/skeletons_json` dataset: its stored size and value. */
async function rawSkeletonsDataset(path: string): Promise<{ size: number; value: string } | null> {
  await h5wasm.ready;
  const f = new h5wasm.File(path, "r");
  try {
    if (!f.keys().includes("skeletons_json")) return null;
    const ds = f.get("skeletons_json") as { metadata: { size: number }; value: unknown };
    return { size: ds.metadata.size, value: String(ds.value) };
  } finally {
    f.close();
  }
}

/** The `/metadata` `json` attribute, parsed. */
async function metadataAttr(path: string): Promise<Record<string, unknown>> {
  await h5wasm.ready;
  const f = new h5wasm.File(path, "r");
  try {
    const g = f.get("metadata") as { attrs: Record<string, { value: unknown }> };
    return JSON.parse(String(g.attrs["json"].value).replace(/\0+$/, ""));
  } finally {
    f.close();
  }
}

function renameNode(labels: sio.Labels, idx: number, name: string): void {
  const skeleton = labels.skeletons[0];
  skeleton.nodes[idx].name = name;
  skeleton.rebuildCache(skeleton.nodes);
}

function movePoint(labels: sio.Labels, x: number, y: number): void {
  const inst = labels.labeledFrames[0].instances[0];
  inst.points[0].xy = [x, y];
}

describe("saveLabelsInPlace with /skeletons_json (format 3.0)", () => {
  it("the 3.0 fixture keeps its skeletons in the dataset, not the attribute", async () => {
    const { path } = await openCopy(v3Bytes);
    expect(await rawSkeletonsDataset(path)).not.toBeNull();
    const md = await metadataAttr(path);
    expect(md).not.toHaveProperty("skeletons");
    expect(md).not.toHaveProperty("nodes");
  });

  it("(a) a pose-only edit saves in place and leaves /skeletons_json untouched", async () => {
    const { path, labels } = await openCopy(v3Bytes);
    expect(labels.sourceFormat?.access ?? "keep").toBe("keep");
    const before = await rawSkeletonsDataset(path);
    movePoint(labels, 12.5, 34.25);

    expect(await saveLabelsInPlace(labels, path)).toEqual({ ok: true });

    expect(await rawSkeletonsDataset(path)).toEqual(before);
    const back = await reload(path);
    expect(back.labeledFrames[0].instances[0].points[0].xy).toEqual([12.5, 34.25]);
    expect(back.skeletons[0].nodeNames).toEqual(labels.skeletons[0].nodeNames);
  });

  it("(b) a same-length or shorter node rename saves in place, NUL-padded", async () => {
    const { path, labels } = await openCopy(v3Bytes);
    const before = (await rawSkeletonsDataset(path))!;
    expect(labels.skeletons[0].nodeNames).toEqual(["head", "thorax"]);
    // Same length, and shorter in UTF-8 bytes though not ASCII (3 bytes < 6).
    renameNode(labels, 0, "neck");
    renameNode(labels, 1, "頭");

    expect(await saveLabelsInPlace(labels, path)).toEqual({ ok: true });

    const after = (await rawSkeletonsDataset(path))!;
    expect(after.size).toBe(before.size);
    // The text is shorter than the dataset it was written into (the rest is padding).
    expect(new TextEncoder().encode(after.value.replace(/\0+$/, "")).length).toBeLessThan(after.size);
    const back = await reload(path);
    expect(back.skeletons[0].nodeNames).toEqual(["neck", "頭"]);
    movePoint(back, 1, 2);
    // A later save of the reloaded file sees the padded dataset as unchanged.
    expect(await saveLabelsInPlace(back, path)).toEqual({ ok: true });
    expect(await rawSkeletonsDataset(path)).toEqual(after);
    // The attribute still holds no second copy of the skeletons.
    const md = await metadataAttr(path);
    expect(md).not.toHaveProperty("skeletons");
    expect(md).not.toHaveProperty("nodes");
  });

  it("(c) an added node outgrows the dataset: refused before any write", async () => {
    const { path, labels } = await openCopy(v3Bytes);
    const onDisk = readFileSync(path);
    // As AddNode does: add the node, then give every instance an absent point.
    const instances = labels.labeledFrames.flatMap((lf) => lf.instances);
    const oldPoints = instances.map((inst) =>
      inst.points.map((p) => ({
        xy: [p.xy[0], p.xy[1]] as [number, number],
        visible: p.visible,
        complete: p.complete,
        name: p.name,
      }))
    );
    const skeleton = labels.skeletons[0];
    const added = new sio.Node("added_node");
    skeleton.nodes.push(added);
    skeleton.rebuildCache(skeleton.nodes);
    instances.forEach((inst, i) => {
      inst.points = [
        ...oldPoints[i],
        { xy: [NaN, NaN], visible: false, complete: false, name: added.name },
      ];
    });

    const res = await saveLabelsInPlace(labels, path);

    // The gate refuses (here first for the points table's new rows; the grown
    // skeletons would refuse on their own, see below).
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/re-save the whole file instead/);
    // Nothing was written, so the caller's full re-save starts from the same file.
    expect(Buffer.compare(readFileSync(path), onDisk)).toBe(0);
  });

  it("(c) a longer node name outgrows the dataset: refused before any write", async () => {
    const { path, labels } = await openCopy(v3Bytes);
    const onDisk = readFileSync(path);
    renameNode(labels, 0, `${labels.skeletons[0].nodeNames[0]}_much_longer_name`);

    const res = await saveLabelsInPlace(labels, path);

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toMatch(/skeletons grew to \d+ bytes .*re-save the whole file instead/);
    }
    expect(Buffer.compare(readFileSync(path), onDisk)).toBe(0);
  });
});

describe("saveLabelsInPlace on a 2.x file (skeletons in the attribute)", () => {
  it("(d) a node rename still saves in place through the /metadata attribute", async () => {
    const { path, labels } = await openCopy(v2Bytes);
    expect(await rawSkeletonsDataset(path)).toBeNull();
    renameNode(labels, 0, "renamed_in_2x");
    movePoint(labels, 7, 8);

    expect(await saveLabelsInPlace(labels, path)).toEqual({ ok: true });

    expect(await rawSkeletonsDataset(path)).toBeNull();
    const back = await reload(path);
    expect(back.skeletons[0].nodeNames[0]).toBe("renamed_in_2x");
    expect(back.labeledFrames[0].instances[0].points[0].xy).toEqual([7, 8]);
  });
});
