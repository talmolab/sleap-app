/**
 * Batch clip export writes each clip into the chosen folder. A whole clip in
 * one plugin-fs `writeFile` (327 MB for a 15,000-frame clip) never reached the
 * native side on macOS and the export sat on "saving" forever, so it now goes
 * in chunks over the native write handle into `<name>.part`, renamed when
 * complete. Cancel stops between chunks and leaves no file behind.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import { vi } from "../bun-test";

const calls: string[] = [];
const chunks: number[] = [];
let failAt = -1;
let onWrite: ((n: number) => void) | null = null;

vi.mock("@/lib/nativeWrite", () => ({
  withNativeWriteHandle: <T,>(work: () => Promise<T>) => work(),
  writeOpen: async (p: string) => void calls.push(`open ${p}`),
  writeOpenAppend: async () => {},
  readAt: async () => new Uint8Array(),
  truncateFile: async () => {},
  copyFile: async () => {},
  writeAt: async (off: number, bytes: Uint8Array) => {
    if (chunks.length === failAt) throw new Error("No space left on device");
    chunks.push(bytes.byteLength);
    calls.push(`write ${off}`);
    onWrite?.(chunks.length);
  },
  writeClose: async () => void calls.push("close"),
  renameFile: async (from: string, to: string) => void calls.push(`rename ${from} -> ${to}`),
  removeFile: async (p: string) => void calls.push(`remove ${p}`),
}));

const { saveBytesToDirChunked, SAVE_TO_DIR_CHUNK } = await import("@/commands/fileCommands");
const { ClipExportCancelled } = await import("@/lib/videoExport");

beforeEach(() => {
  calls.length = 0;
  chunks.length = 0;
  failAt = -1;
  onWrite = null;
});

const bytes = (n: number) => new Uint8Array(n);

describe("saveBytesToDirChunked", () => {
  it("writes in chunks to a .part file and renames it into place", async () => {
    const n = SAVE_TO_DIR_CHUNK * 2 + 5;
    const path = await saveBytesToDirChunked("/out/", "clip.mp4", bytes(n));
    expect(path).toBe("/out/clip.mp4");
    expect(chunks).toEqual([SAVE_TO_DIR_CHUNK, SAVE_TO_DIR_CHUNK, 5]);
    expect(calls[0]).toBe("open /out/clip.mp4.part");
    expect(calls.slice(-2)).toEqual(["close", "rename /out/clip.mp4.part -> /out/clip.mp4"]);
  });

  it("stops between chunks on Cancel and removes the partial file", async () => {
    const c = new AbortController();
    onWrite = (k) => {
      if (k === 1) c.abort();
    };
    const err = await saveBytesToDirChunked("/out", "clip.mp4", bytes(SAVE_TO_DIR_CHUNK * 3), c.signal).catch((e) => e);
    expect(err).toBeInstanceOf(ClipExportCancelled);
    expect(chunks).toHaveLength(1);
    expect(calls).toContain("remove /out/clip.mp4.part");
    expect(calls.some((x) => x.startsWith("rename"))).toBe(false);
  });

  it("removes the partial file and rethrows when a write fails", async () => {
    failAt = 1;
    await expect(saveBytesToDirChunked("/out", "clip.mp4", bytes(SAVE_TO_DIR_CHUNK * 2))).rejects.toThrow(
      "No space left"
    );
    expect(calls).toContain("remove /out/clip.mp4.part");
  });
});
