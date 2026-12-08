/**
 * The native pixels (uint16 counts, float values, ...) of a deep video's frames,
 * for the viewer's intensity window, and whether the decoded frame shows them
 * inverted.
 *
 * An image sequence decodes its TIFF file anew for every native frame asked of
 * it, so those are kept here, up to a number of bytes. (TIFF stacks and raw HDF5
 * movies keep their own.)
 */

import {
  ImageVideoBackend,
  MemoryByteSource,
  TiffFile,
  isTiffBytes,
  type GetRawFrameOptions,
  type RawPixelFrame,
  type Video,
} from "@talmolab/sleap-io.js";
import { isShownInverted } from "@/lib/intensity";

export interface NativeFrame {
  /** Not to be changed: it may be read again. */
  raw: RawPixelFrame;
  /** The decoded frame shows these pixels inverted (MinIsWhite). */
  inverted: boolean;
}

const MAX_BYTES = 128 * 1024 * 1024;

/** The image sequence under any crop/grayscale wrappers, or null. */
function imageSequenceOf(backend: unknown): ImageVideoBackend | null {
  let cur = backend as { inner?: unknown } | null | undefined;
  for (let depth = 0; cur && depth < 4; depth++) {
    if (cur instanceof ImageVideoBackend) return cur;
    cur = cur.inner as { inner?: unknown } | null | undefined;
  }
  return null;
}

/** Whether an image file is a TIFF stored white-is-zero (header only). */
async function isWhiteIsZero(bytes: Uint8Array | null): Promise<boolean> {
  if (!bytes || !isTiffBytes(bytes)) return false;
  const file = await TiffFile.open(new MemoryByteSource(bytes));
  try {
    return (await file.page(0))?.photometric === 0;
  } finally {
    file.close();
  }
}

/** Reads native frames, keeping the recent ones of the image sequence shown. */
export class NativeFrameReader {
  private backend: unknown = null;
  /** Least recently used first. */
  private readonly frames = new Map<number, NativeFrame>();
  private bytes = 0;

  constructor(private readonly maxBytes = MAX_BYTES) {}

  /** Frame `frameIdx` of `video`; null past its end, or when aborted. */
  async read(
    video: Pick<Video, "backend" | "getRawFrame">,
    frameIdx: number,
    opts?: GetRawFrameOptions
  ): Promise<NativeFrame | null> {
    const backend = video.backend;
    const sequence = imageSequenceOf(backend);
    if (!sequence) {
      const raw = await video.getRawFrame(frameIdx, opts);
      return raw && { raw, inverted: isShownInverted(backend) };
    }

    if (backend !== this.backend) this.clear();
    this.backend = backend;
    const kept = this.frames.get(frameIdx);
    if (kept) {
      this.frames.delete(frameIdx);
      this.frames.set(frameIdx, kept);
      return kept;
    }
    const raw = await video.getRawFrame(frameIdx, opts);
    if (!raw) return null;
    // The sequence inverts each file by itself; its bytes were just read.
    const inverted = await isWhiteIsZero(await sequence.getEncodedBytes(frameIdx));
    const frame = { raw, inverted };
    if (backend === this.backend) this.keep(frameIdx, frame);
    return frame;
  }

  /** Forget the frames kept. */
  clear(): void {
    this.backend = null;
    this.frames.clear();
    this.bytes = 0;
  }

  private keep(frameIdx: number, frame: NativeFrame): void {
    if (frame.raw.data.byteLength > this.maxBytes) return;
    this.drop(frameIdx);
    this.frames.set(frameIdx, frame);
    this.bytes += frame.raw.data.byteLength;
    for (const oldest of this.frames.keys()) {
      if (this.bytes <= this.maxBytes) break;
      this.drop(oldest);
    }
  }

  private drop(frameIdx: number): void {
    const frame = this.frames.get(frameIdx);
    if (!frame) return;
    this.frames.delete(frameIdx);
    this.bytes -= frame.raw.data.byteLength;
  }
}
