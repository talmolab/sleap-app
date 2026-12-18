/**
 * A look inside a video file on this computer without opening it in the
 * project: how many frames it has, their size, and its first frame as a
 * picture. For the Locate window, which checks a candidate against what the
 * project stores of the missing video (desktop only).
 */
import { backendKindForFilename, createPlainBackendForPath, getBasename } from "./resolveVideos";

export interface VideoProbe {
  frames?: number;
  width?: number;
  height?: number;
  fps?: number;
  /** The first frame, scaled down, as a `data:` URL; null when it couldn't be drawn. */
  poster: string | null;
}

/** Longest side of the poster, px. */
const POSTER_MAX = 640;

/** Whether {@link probeVideo} can look inside a file of this name. */
export function canProbeVideo(name: string): boolean {
  const kind = backendKindForFilename(name);
  // HDF5 and image-folder sources need a dataset or a frame list chosen first.
  return kind === "mp4box" || kind === "mediabunny" || kind === "avi" || kind === "seq" || kind === "tiff";
}

function posterOf(frame: unknown): string | null {
  if (typeof document === "undefined") return null;
  let source: CanvasImageSource | null = null;
  let width = 0;
  let height = 0;
  if (typeof ImageBitmap !== "undefined" && frame instanceof ImageBitmap) {
    source = frame;
    width = frame.width;
    height = frame.height;
  } else if (typeof ImageData !== "undefined" && frame instanceof ImageData) {
    const full = document.createElement("canvas");
    full.width = frame.width;
    full.height = frame.height;
    full.getContext("2d")?.putImageData(frame, 0, 0);
    source = full;
    width = frame.width;
    height = frame.height;
  }
  if (!source || width <= 0 || height <= 0) return null;
  const scale = Math.min(1, POSTER_MAX / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.82);
}

/**
 * Open the video at `path` with a reader of its own, read its shape and first
 * frame, and close it. Throws what the reader throws (an unsupported codec, a
 * file that isn't a video).
 */
export async function probeVideo(path: string): Promise<VideoProbe> {
  if (!canProbeVideo(getBasename(path))) throw new Error("Not a video this app can look inside.");
  const backend = await createPlainBackendForPath(path);
  try {
    // Mp4Box parses the file in the background; shape is set once it's ready.
    await (backend as { ready?: Promise<void> }).ready;
    const shape = backend.shape;
    let poster: string | null = null;
    try {
      // Drawn before the next await: a cached frame may be closed after it.
      poster = posterOf(await backend.getFrame(0));
    } catch {
      /* the facts are still worth having without a picture */
    }
    return {
      frames: shape && shape[0] > 0 ? shape[0] : undefined,
      height: shape && shape[1] > 0 ? shape[1] : undefined,
      width: shape && shape[2] > 0 ? shape[2] : undefined,
      fps: backend.fps && backend.fps > 0 ? backend.fps : undefined,
      poster,
    };
  } finally {
    try {
      backend.close?.();
    } catch {
      /* ignore */
    }
  }
}
