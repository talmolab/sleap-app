/**
 * This computer's files, for the app's own file browser (desktop only).
 *
 * The browser (`RemoteFileBrowser`, first written for a worker's files) works
 * on forward-slash paths with a list of roots. Local paths are given to it in
 * that form: `V:/data/run1` under the root `V:`, `//nas/share/data` under
 * `//nas/share`, `/home/u/data` under `/`. {@link toBrowserPath} and
 * {@link toNativePath} convert to and from what the OS and the project use.
 *
 * Listing and searching go through native commands
 * (`src-tauri/src/file_browser.rs`): one directory read per folder, off the UI
 * thread, without the fs plugin's scope check (the same trust model as
 * `path_exists` and `read_range`).
 */
import { invoke } from "@tauri-apps/api/core";
import { sleapCmd } from "./sleapPlugin";
import type { FileEntry } from "./sleapConnect";

/** Whether `p` is a Windows path: a drive (`C:`, `C:\x`, `C:/x`) or UNC (`\\srv\share`). */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:([\\/]|$)/.test(p) || p.startsWith("\\\\") || p.startsWith("//");
}

/**
 * `native` as the browser spells it: forward slashes, no trailing one, a
 * drive's root as `V:`.
 */
export function toBrowserPath(native: string): string {
  const unc = native.startsWith("\\\\") || native.startsWith("//");
  let p = native.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (unc) p = `/${p}`;
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p === "" ? "/" : p;
}

/** A browser path as the OS and the project spell it. */
export function toNativePath(browser: string): string {
  if (!isWindowsPath(browser)) return browser;
  const p = browser.replace(/\//g, "\\");
  return /^[A-Za-z]:$/.test(p) ? `${p}\\` : p;
}

/**
 * A folder typed or pasted into the path bar, in the browser's form, or null
 * when it is not an absolute path. Takes either separator, and the quotes
 * Windows' "Copy as path" puts around a path.
 */
export function parseTypedPath(typed: string): string | null {
  let t = typed.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    t = t.slice(1, -1).trim();
  }
  if (!t) return null;
  if (!isWindowsPath(t) && !t.startsWith("/")) return null;
  return toBrowserPath(t);
}

/**
 * A folder typed into a field, in the browser's form: as
 * {@link parseTypedPath} reads it (quotes and either separator), and for text
 * that isn't an absolute path, the text itself with its separators turned.
 */
export function typedFolder(typed: string): string {
  return parseTypedPath(typed) ?? toBrowserPath(typed.trim().replace(/^["']|["']$/g, ""));
}

/**
 * The root to open for a typed folder that is on none of the listed ones: a
 * network share (`//nas/share`), which no drive letter lists. Null for
 * anything else, which is refused as outside.
 */
export function shareRootFor(browserPath: string): string | null {
  const root = rootOf(browserPath);
  return root.startsWith("//") ? root : null;
}

/**
 * The root a browser path lives under: its drive (`V:`), its share
 * (`//nas/share`), or `/`.
 */
export function rootOf(browserPath: string): string {
  const drive = /^[A-Za-z]:/.exec(browserPath);
  if (drive) return drive[0];
  if (browserPath.startsWith("//")) {
    const parts = browserPath.slice(2).split("/").filter(Boolean);
    if (parts.length >= 2) return `//${parts[0]}/${parts[1]}`;
  }
  return "/";
}

interface NativeEntry {
  name: string;
  isDir: boolean;
  size: number | null;
  modified: number | null;
}

/** The visible entries of a local folder (folders first, then by name). */
export async function listLocalDir(browserPath: string): Promise<FileEntry[]> {
  const entries = await invoke<NativeEntry[]>(sleapCmd("list_dir"), {
    path: toNativePath(browserPath),
  });
  return entries.map((e) => ({
    name: e.name,
    isDir: e.isDir,
    size: e.size ?? undefined,
    modified: e.modified ?? undefined,
  }));
}

/** Whether a local path is an existing folder. */
export async function isLocalDir(browserPath: string): Promise<boolean> {
  try {
    return (await invoke<boolean>(sleapCmd("is_dir"), { path: toNativePath(browserPath) })) === true;
  } catch {
    return false;
  }
}

/**
 * The deepest folder of `browserPath`'s own chain that exists, looking at most
 * `maxUp` levels above it, or null when none of them does (the drive or share
 * isn't there). Says where a path that leads nowhere stops being real. The
 * levels are asked about at once: on a network drive each is a round trip.
 */
export async function deepestExistingFolder(browserPath: string, maxUp = 10): Promise<string | null> {
  const chain: string[] = [];
  const root = rootOf(browserPath);
  let at = browserPath;
  for (let i = 0; i <= maxUp; i++) {
    chain.push(at);
    if (at === root) break;
    const cut = at.lastIndexOf("/");
    // The level above, never above the root (a drive, a share or `/`).
    const parent = cut < root.length ? root : at.slice(0, cut) || "/";
    if (parent === at || parent.length < root.length) break;
    at = parent;
  }
  const found = await Promise.all(chain.map((p) => isLocalDir(p)));
  const i = found.indexOf(true);
  return i >= 0 ? chain[i] : null;
}

/** The drives (or `/`) and the home folder, as browser paths. */
export async function localRoots(): Promise<{ roots: string[]; home: string | null }> {
  const r = await invoke<{ roots: string[]; home: string | null }>(sleapCmd("list_roots"));
  return { roots: r.roots.map(toBrowserPath), home: r.home ? toBrowserPath(r.home) : null };
}

/** A file a search found. `path` is a browser path. */
export interface FoundFile {
  path: string;
  /** The wanted name it matches. */
  wanted: string;
  /** The whole name matches; else only the name without its extension. */
  exact: boolean;
  size?: number;
  modified?: number;
}

export interface FindResult {
  matches: FoundFile[];
  /** The search stopped before it had looked everywhere. */
  truncated: boolean;
  folders: number;
}

/**
 * Search under `roots` (browser paths) for files named like one of `names`:
 * the same name, or the same name with another extension. Nearest first.
 */
export async function findFilesNamed(
  roots: string[],
  names: string[],
  opts: {
    /** Extensions (`.mp4`) a same-name file of another format must have to count; any when absent. */
    extensions?: string[];
    maxDepth?: number;
    maxEntries?: number;
    timeoutMs?: number;
  } = {},
): Promise<FindResult> {
  const r = await invoke<{
    matches: { path: string; wanted: string; exact: boolean; size: number | null; modified: number | null }[];
    truncated: boolean;
    folders: number;
  }>(sleapCmd("find_files_named"), {
    roots: roots.map(toNativePath),
    names,
    extensions: opts.extensions,
    maxDepth: opts.maxDepth,
    maxEntries: opts.maxEntries,
    timeoutMs: opts.timeoutMs,
  });
  return {
    truncated: r.truncated,
    folders: r.folders,
    matches: r.matches.map((m) => ({
      path: toBrowserPath(m.path),
      wanted: m.wanted,
      exact: m.exact,
      size: m.size ?? undefined,
      modified: m.modified ?? undefined,
    })),
  };
}

/** How a file's name relates to the one being looked for. */
export type NameMatch = "same" | "same-stem" | "related";

function stemOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

/**
 * How `name` relates to `wanted`, or null when it doesn't:
 * - `"same"`: the same name (case aside);
 * - `"same-stem"`: the same name with another extension (the recording in
 *   another container: `clip.avi` for `clip.mp4`);
 * - `"related"`: one name continues the other at a word boundary
 *   (`clip.mp4` and `clip.compressed.mp4`, `clip_h264.mp4`): likely a
 *   re-encoded or original copy. `cam1` does not relate to `cam10`.
 */
export function nameMatch(name: string, wanted: string): NameMatch | null {
  const a = name.toLowerCase();
  const b = wanted.toLowerCase();
  if (!a || !b) return null;
  if (a === b) return "same";
  const sa = stemOf(a);
  const sb = stemOf(b);
  if (sa === sb) return "same-stem";
  const [short, long] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
  if (short.length >= 3 && long.startsWith(short) && !/[a-z0-9]/.test(long[short.length] ?? "")) {
    return "related";
  }
  return null;
}

/** What to call each kind of match next to a file's name. */
export const NAME_MATCH_LABELS: Record<NameMatch, string> = {
  same: "Same name",
  "same-stem": "Same name, other format",
  related: "Related name",
};

/** The same, short enough to sit beside a file's name in a list. */
export const NAME_MATCH_SHORT: Record<NameMatch, string> = {
  same: "Same name",
  "same-stem": "Other format",
  related: "Related",
};
