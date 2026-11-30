/**
 * Desktop fs-scope helpers for opens that don't go through a native dialog.
 *
 * Runtime fs-scope grants (see src-tauri/src/fs_grants.rs) only live for the
 * session. A project the user opened from outside the standard user folders —
 * via File ▸ Open, Save As, drag-and-drop or the OS — is recorded on the Rust
 * side, so Recent Projects and autosave recovery can ask for the same grant
 * again after a restart. The Rust command refuses any path it did not record
 * itself, so WebView script cannot use it to widen the scope.
 */
import { invoke } from "@tauri-apps/api/core";
import { sleapCmd } from "./sleapPlugin";

/**
 * Re-grant fs scope (the file plus its folder) for a project the user opened
 * before. Resolves `false` — never throws — when Rust has no record of the path
 * (e.g. a Recent Projects entry from before this was recorded) or outside the
 * desktop app; the open then proceeds with whatever scope the path already has.
 */
export async function regrantTrustedProject(path: string): Promise<boolean> {
  try {
    return (await invoke<boolean>(sleapCmd("regrant_trusted_project"), { path })) === true;
  } catch (err) {
    console.warn("[fs-grants] regrant_trusted_project failed:", err);
    return false;
  }
}

/**
 * Existence probe through the native `path_exists` command, which (unlike
 * plugin-fs `exists`) does not throw for a path outside the fs scope. Used for
 * load-time video path resolution, where the videos may legitimately live in a
 * folder other than the project's. Reveals only whether a path exists; the
 * bytes are still read through scope-checked or native reads as before.
 */
export async function nativePathExists(path: string): Promise<boolean> {
  try {
    return (await invoke<boolean>(sleapCmd("path_exists"), { path })) === true;
  } catch {
    return false;
  }
}

/**
 * Drop projects from the Rust trusted-project record (Recent Projects ▸ Remove
 * or Clear) so they are no longer kept on disk or re-grantable: `paths`, or
 * everything when omitted. Fire-and-forget; never throws.
 */
export async function forgetTrustedProjects(paths?: string[]): Promise<void> {
  try {
    await invoke(sleapCmd("forget_trusted_projects"), { paths: paths ?? null });
  } catch (err) {
    console.warn("[fs-grants] forget_trusted_projects failed:", err);
  }
}
