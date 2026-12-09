/**
 * What the Videos panel says about a video's pixels beyond its size: the
 * native sample type of a deep video (e.g. a 16-bit TIFF stack), and, for an
 * ImageJ/OME hyperstack, that its Z slices / channels are shown flattened as
 * consecutive frames (Z/C navigation is not offered).
 */

import {
  TiffVideoBackend,
  type PixelDtype,
  type TiffSeriesInfo,
  type Video,
} from "@talmolab/sleap-io.js";

/** The TIFF backend under any crop/grayscale wrappers, or null. */
export function tiffBackendOf(backend: unknown): TiffVideoBackend | null {
  let cur = backend as { inner?: unknown } | null | undefined;
  for (let depth = 0; cur && depth < 4; depth++) {
    if (cur instanceof TiffVideoBackend) return cur;
    cur = cur.inner as { inner?: unknown } | null | undefined;
  }
  return null;
}

/**
 * One line describing a flattened hyperstack, or null when the series has
 * neither several Z slices nor several channel planes. Pure.
 */
export function describeTiffSeries(
  series: Pick<TiffSeriesInfo, "sizeT" | "sizeZ" | "sizeC" | "order">
): string | null {
  if (!(series.sizeZ > 1 || series.sizeC > 1)) return null;
  const parts = [`${series.sizeT} T`];
  if (series.sizeZ > 1) parts.push(`${series.sizeZ} Z`);
  if (series.sizeC > 1) parts.push(`${series.sizeC} C`);
  const order = series.order.replace(/[^TZC]/g, "");
  return (
    `Hyperstack (${parts.join(" × ")}) shown flattened: one plane per frame` +
    (order ? `, in ${order.split("").join("-")} order (last varies fastest).` : ".")
  );
}

/** The sample type to show for a video: only deeper-than-8-bit types. */
export function displayedDtype(video: Pick<Video, "dtype">): PixelDtype | null {
  const d = video.dtype;
  return d && d !== "uint8" ? d : null;
}

/** The hyperstack note for a video, if it is a flattened TIFF hyperstack. */
export function hyperstackNote(video: Pick<Video, "backend">): string | null {
  const tiff = tiffBackendOf(video.backend);
  return tiff ? describeTiffSeries(tiff.series) : null;
}

/**
 * Shorten a TIFF stack's video to the frames its reader found. The reader may
 * take a frame count from the file's metadata and correct it only when a read
 * runs past the last page; a grayscale or crop wrapper gives the video a shape
 * of its own, which that correction doesn't reach. Returns true if it changed.
 */
export function syncTiffFrameCount(video: Pick<Video, "backend" | "shape">): boolean {
  const frames = tiffBackendOf(video.backend)?.shape[0];
  const shape = video.shape;
  if (!frames || !shape || frames >= shape[0]) return false;
  video.shape = [frames, shape[1], shape[2], shape[3]];
  return true;
}
