/**
 * A per-backend image-bytes reader for desktop image sequences.
 *
 * `installTauriImageReader` (loadProject.ts) sets sleap-io.js's GLOBAL image
 * reader, which `.slp` loading relies on. A sequence opened from media (Open
 * Video…, a drop, Add Videos) instead gets its OWN reader instance, passed to
 * `ImageVideoBackend.create({ reader })`, so no open sequence depends on what
 * the global reader happens to be when it reads a frame.
 */

import { sleapCmd } from "./sleapPlugin";

/** Reads one image file's bytes natively (desktop), by absolute path. */
export type ImageBytesReader = (path: string) => Promise<Uint8Array>;

/**
 * The native `read_image_file` reader on desktop, or null outside a Tauri
 * runtime (browser, unit tests), where callers fall back to File objects or
 * the global reader.
 */
export async function nativeImageBytesReader(): Promise<ImageBytesReader | null> {
  if (
    typeof window === "undefined" ||
    !("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  ) {
    return null;
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return async (p: string): Promise<Uint8Array> => {
      const buf = await invoke<ArrayBuffer>(sleapCmd("read_image_file"), { path: p });
      return new Uint8Array(buf);
    };
  } catch {
    return null;
  }
}
