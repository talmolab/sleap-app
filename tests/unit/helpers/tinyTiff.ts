/**
 * A minimal uncompressed 16-bit grayscale TIFF: ONE page directory, then the
 * pixels of `data` (one image, or several back to back as ImageJ stores a large
 * stack).
 */
export function tinyTiff(opts: {
  width: number;
  height: number;
  data: Uint16Array;
  /** 0 = white is zero (MinIsWhite), 1 = black is zero (the default). */
  photometric?: 0 | 1;
  description?: string;
}): Uint8Array<ArrayBuffer> {
  const { width, height, data, photometric = 1 } = opts;
  const desc = opts.description ? new TextEncoder().encode(`${opts.description}\0`) : null;
  const pageBytes = width * height * 2;
  const entries = 9 + (desc ? 1 : 0);
  const descAt = 8 + 2 + entries * 12 + 4;
  const dataAt = (descAt + (desc?.length ?? 0) + 1) & ~1;
  const out = new Uint8Array(dataAt + data.byteLength);
  const view = new DataView(out.buffer);
  out.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
  view.setUint16(8, entries, true);
  let at = 10;
  // Tags in ascending order; type 3 = SHORT, 4 = LONG, 2 = ASCII.
  const tag = (id: number, type: number, count: number, value: number) => {
    view.setUint16(at, id, true);
    view.setUint16(at + 2, type, true);
    view.setUint32(at + 4, count, true);
    view.setUint32(at + 8, value, true);
    at += 12;
  };
  tag(256, 4, 1, width);
  tag(257, 4, 1, height);
  tag(258, 3, 1, 16); // BitsPerSample
  tag(259, 3, 1, 1); // Compression: none
  tag(262, 3, 1, photometric);
  if (desc) tag(270, 2, desc.length, descAt);
  tag(273, 4, 1, dataAt); // StripOffsets
  tag(277, 3, 1, 1); // SamplesPerPixel
  tag(278, 4, 1, height); // RowsPerStrip
  tag(279, 4, 1, pageBytes); // StripByteCounts
  if (desc) out.set(desc, descAt);
  for (let i = 0; i < data.length; i++) view.setUint16(dataAt + i * 2, data[i]!, true);
  return out;
}
