/**
 * A tiny synthetic Norpix `.seq` video, built in memory. `.seq` is the one
 * supported video format that decodes with pure JS parsing (no WebCodecs or
 * Mp4Box), so it is the only real-decode path usable under `bun test` — the
 * standalone-video open path (frame probe, shape/fps capture) runs for real on
 * it. Same layout as the builder in resolveVideos.test.ts (from sleap-io.js's
 * own `tests/video/seq.test.ts`), extended to several frames.
 */

const SEQ_HEADER_SIZE = 1024;
const SEQ_MAGIC = 0xfeed;
/** Version 4 → 6-byte per-frame timestamps after each image. */
const TIMESTAMP_BYTES = 6;

export interface SeqFixtureOptions {
  name: string;
  width: number;
  height: number;
  color?: boolean;
  /** Number of frames (default 1); frame `i` is filled with value `i + 1`. */
  frames?: number;
  /** Frame rate stored in the header (default 30). */
  fps?: number;
}

/** Build an uncompressed `.seq` File. */
export function buildSeqFile(opts: SeqFixtureOptions): File {
  const color = opts.color ?? false;
  const frames = opts.frames ?? 1;
  const nch = color ? 3 : 1;
  const imageSizeBytes = opts.width * opts.height * nch;
  const trueImageSize = imageSizeBytes + TIMESTAMP_BYTES;

  const header = new Uint8Array(SEQ_HEADER_SIZE);
  const dv = new DataView(header.buffer);
  dv.setUint32(0, SEQ_MAGIC, true);
  dv.setInt32(28, 4, true); // version
  dv.setUint32(32, SEQ_HEADER_SIZE, true);
  dv.setUint32(548, opts.width, true);
  dv.setUint32(552, opts.height, true);
  dv.setUint32(556, color ? 24 : 8, true); // bitDepth
  dv.setUint32(560, 8, true); // bitDepthReal
  dv.setUint32(564, imageSizeBytes, true);
  dv.setUint32(568, color ? 200 : 100, true); // imageFormat: raw BGR / monoraw
  dv.setUint32(572, frames, true);
  dv.setUint32(580, trueImageSize, true);
  dv.setFloat64(584, opts.fps ?? 30, true);

  const buf = new Uint8Array(SEQ_HEADER_SIZE + frames * trueImageSize);
  buf.set(header, 0);
  for (let i = 0; i < frames; i++) {
    const at = SEQ_HEADER_SIZE + i * trueImageSize;
    buf.fill((i + 1) & 0xff, at, at + imageSizeBytes);
  }
  return new File([buf], opts.name);
}
