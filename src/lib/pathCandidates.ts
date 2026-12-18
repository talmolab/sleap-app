/**
 * Pure path-candidate helpers for the external-video resolver (`resolveVideos.ts`):
 * single-file candidate generation (`getVideoPathCandidates`) and the
 * Locate-folder flow (`resolveImageFramesInFolder`). ImageVideo/external
 * resolution during load is handled upstream by sleap-io.js's FsResolver.
 *
 * The central idea is the **trailing-tail graft**: media saved on one machine and
 * reopened on another often keeps its *sub*folder structure while its root moves
 * (e.g. a `.slp` saved on Linux at `/home/u/proj/raw/img.jpg`, reopened on a
 * Windows mount where the images now live at `L:\proj\raw\img.jpg`). Grafting
 * progressively longer trailing segments of the stored path onto a base
 * directory reaches the file wherever the shared tail re-roots — the same
 * intent as SLEAP-python's on-load path resolution and `find_changed_subpath`.
 *
 * These are decoder- and filesystem-independent (existence checks are the
 * caller's job) so they are exhaustively unit-tested.
 */

/** Path separator implied by a path string (Windows backslash vs POSIX slash). */
export function pathSep(p: string): string {
  return p.includes("\\") ? "\\" : "/";
}

/** Basename (last path segment) of a path, splitting on either separator. */
export function pathBasename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

/** Directory of a path (everything before the last separator), or `""` if none. */
export function pathDirname(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i >= 0 ? p.slice(0, i) : "";
}

/** True if `p` is absolute — POSIX `/…` or Windows `X:\…` / `X:/…`. */
export function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * How many trailing segments we graft before giving up. Bounds the worst-case
 * number of `exists` probes per genuinely-missing file on a slow mount; 8
 * comfortably covers realistic project nesting.
 */
export const MAX_TAIL_GRAFT = 8;

/**
 * Candidates that graft progressively longer TRAILING tails of `rawPath` onto
 * `dir`, closest-first: `basename`, then `<lastDir>/<basename>`, then two dirs
 * up, … The stored path's own leading anchors (drive letter, `/home/user`, …)
 * are meaningless under a new root, so by default the FULL path is NOT
 * reproduced — the deepest candidate keeps `segs.length - 1` trailing segments.
 * Pass `includeFullPath` when the whole stored path may be relative to `dir`
 * (the folder-locate flow, where the user may pick an ancestor of the images).
 *
 * Separator follows `dir`. Trailing separators on `dir` are trimmed. Pure.
 *
 * @example
 *   tailGraftCandidates("/home/u/proj/raw/a.jpg", "L:\\proj")
 *   // => ["L:\\proj\\a.jpg", "L:\\proj\\raw\\a.jpg", "L:\\proj\\proj\\raw\\a.jpg", ...]
 */
export function tailGraftCandidates(
  rawPath: string,
  dir: string,
  opts?: { maxDepth?: number; includeFullPath?: boolean }
): string[] {
  const maxDepth = opts?.maxDepth ?? MAX_TAIL_GRAFT;
  const includeFullPath = opts?.includeFullPath ?? false;
  const sep = pathSep(dir);
  const base = dir.replace(/[\\/]+$/, "");
  const segs = rawPath.split(/[\\/]/).filter(Boolean);
  const limit = Math.min(
    maxDepth,
    includeFullPath ? segs.length : segs.length - 1
  );
  const out: string[] = [];
  for (let k = 1; k <= limit; k++) {
    out.push(base + sep + segs.slice(segs.length - k).join(sep));
  }
  return out;
}

/** How many ancestors of the labels file's folder a stored path is grafted onto. */
export const MAX_GRAFT_ANCESTORS = 8;
/** Longest tail grafted onto an ancestor with no folder name in common. */
const MAX_UNANCHORED_TAIL = 4;
/** Furthest ancestor a tail is grafted onto with no folder name in common. */
const MAX_UNANCHORED_ANCESTOR = 4;

/**
 * Candidates for a file whose stored ABSOLUTE path no longer resolves, found
 * by re-rooting it somewhere above the labels file.
 *
 * Predictions written on a cluster and opened from a mounted share are the
 * usual case: the labels sit at
 * `V:\lab\handoff\run\dataset\videos\a.slp` and name their video
 * `/mnt/vast/lab/data/dataset/videos/a.mp4`. Nothing next to the labels file
 * matches, but two folders up the trees meet: the share's `lab` is the stored
 * path's `lab`, so the video is at `V:\lab` + `data\dataset\videos\a.mp4`.
 *
 * Each ancestor of `dir` (itself first, then its parents, up to
 * {@link MAX_GRAFT_ANCESTORS} and always including the root) is paired with
 * each trailing tail of `rawPath`:
 *
 * 1. **Anchored** pairs first: the ancestor's own name is the stored path's
 *    folder just before the tail, so the two trees share that folder. Ordered
 *    by how many folder names line up above the tail (more first), then by
 *    how close the ancestor is.
 * 2. Then **unanchored** pairs, with nothing in common but the tail: only
 *    near ancestors and short tails, plus every tail on the root (a share
 *    mounted at a drive letter), and never the bare file name above `dir`
 *    (a same-named file in a parent folder is likely another file).
 *
 * The file name alone in `dir` (a moved project) is always included. Names
 * compare case-insensitively when `dir` is a Windows path. Pure: checking
 * that a candidate exists is the caller's job.
 */
export function ancestorGraftCandidates(rawPath: string, dir: string): string[] {
  const sep = pathSep(dir);
  const windows = sep === "\\" || /^[A-Za-z]:/.test(dir);
  const same = (a: string, b: string) =>
    windows ? a.toLowerCase() === b.toLowerCase() : a === b;

  const raw = rawPath.split(/[\\/]/).filter(Boolean);
  if (raw.length === 0) return [];
  const base = dir.replace(/[\\/]+$/, "");
  const leading = base.startsWith("\\\\") ? "\\\\" : base.startsWith("/") ? "/" : "";
  const parts = base.split(/[\\/]/).filter(Boolean);
  // A UNC root is \\server\share: neither part alone is a folder to graft onto.
  const rootParts = leading === "\\\\" ? 2 : leading === "/" ? 0 : 1;

  const ancestors: string[][] = [];
  for (let j = 0; j <= MAX_GRAFT_ANCESTORS; j += 1) {
    const n = parts.length - j;
    if (n < rootParts) break;
    ancestors.push(parts.slice(0, n));
  }
  // The root itself, however deep the labels file is.
  const root = parts.slice(0, rootParts);
  if (ancestors.length > 0 && ancestors[ancestors.length - 1].length > rootParts) {
    ancestors.push(root);
  }

  const join = (anc: string[], tail: string[]) => {
    const head = leading + anc.join(sep);
    // "C:" + "\" + tail, "/" + tail, "\\server\share" + "\" + tail.
    const glue = head === "" || head.endsWith(sep) || head === "/" ? "" : sep;
    return head + glue + tail.join(sep);
  };

  interface Ranked {
    path: string;
    anchored: number;
    ancestor: number;
    tail: number;
  }
  const ranked: Ranked[] = [];
  ancestors.forEach((anc, j) => {
    for (let k = 1; k < raw.length; k += 1) {
      const tail = raw.slice(raw.length - k);
      // Folder names lining up just above the tail, walking upward.
      let anchored = 0;
      while (
        anchored < anc.length &&
        raw.length - k - 1 - anchored >= 0 &&
        same(anc[anc.length - 1 - anchored], raw[raw.length - k - 1 - anchored])
      ) {
        anchored += 1;
      }
      if (anchored === 0) {
        const near = j <= MAX_UNANCHORED_ANCESTOR && k <= MAX_UNANCHORED_TAIL;
        // The root takes every tail: a share mounted at a drive letter holds
        // the stored tree from some folder down, whatever that folder is.
        const atRoot = anc.length === rootParts;
        const bareNameAbove = k === 1 && j > 0;
        if (!(near || atRoot) || bareNameAbove) continue;
      }
      ranked.push({ path: join(anc, tail), anchored, ancestor: j, tail: k });
    }
  });
  ranked.sort(
    (a, b) =>
      // Anchored before unanchored; more shared folder names first.
      b.anchored - a.anchored ||
      // Then the nearer ancestor, then the shorter tail.
      a.ancestor - b.ancestor ||
      a.tail - b.tail,
  );
  const out: string[] = [];
  for (const { path } of ranked) if (!out.includes(path)) out.push(path);
  return out;
}

/**
 * The folders to offer when the user is asked to locate a file: the folder of
 * each candidate, in order, without repeats. The first that exists is where a
 * file dialog should open.
 */
export function candidateFolders(candidates: readonly string[]): string[] {
  const out: string[] = [];
  for (const c of candidates) {
    const d = pathDirname(c);
    if (d && !out.includes(d)) out.push(d);
  }
  return out;
}
