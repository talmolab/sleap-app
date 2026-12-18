/**
 * Global, cross-project video path prefix-swap memory.
 *
 * When a user locates one missing video, `computePrefixSwap` (resolveVideos.ts)
 * derives a leading-prefix substitution — e.g. `/root/vast` → `/Volumes/talmo` —
 * from the longest common trailing run of path segments, and
 * `propagatePrefixSwap` applies it to the OTHER missing videos in the same
 * session. This module holds the pure transform used by that in-session
 * propagation AND by the reapply-on-open path, plus the list-merge used to
 * persist swaps as a first-class app preference (appStore `videoPrefixSwaps`,
 * see PERSISTED_KEYS).
 *
 * Persisting the swaps is a deliberate SUPERSET of PyQt SLEAP: PyQt applies a
 * located swap only within the current load (and implicitly per-project via
 * save-back), whereas remembering it lets a *different* project opened later
 * from the same relocated root auto-resolve without re-locating. It is safe:
 * every persisted swap is only ever *adopted* when the remapped file actually
 * exists on disk (the `exists()` gate in the callers), so a stale or
 * coincidental mapping can never adopt a wrong file.
 */

export interface VideoPrefixSwap {
  /**
   * The stored path's leading prefix that no longer resolves. `""` means the
   * stored paths were relative (the whole path is the shared tail).
   */
  oldPrefix: string;
  /** The prefix to substitute in — where the files actually live now. */
  newPrefix: string;
}

/**
 * Cap on remembered swaps so the preference can't grow without bound. The most
 * recently learned swaps are the most likely to be relevant, so newest wins.
 */
export const MAX_VIDEO_PREFIX_SWAPS = 50;

/**
 * Apply a prefix swap to a single stored video path, returning the candidate
 * path or `null` if the swap doesn't apply.
 *
 * Boundary-safe: a non-empty `oldPrefix` must match on a path-segment boundary,
 * so `/root/va` never matches `/root/vast`. An empty `oldPrefix` means the
 * stored paths were relative — only relative siblings qualify (we never prepend
 * a new prefix onto an absolute path). Separator-insensitive (normalizes `\` to
 * `/`). Pure; unit-tested.
 *
 * Mirrors the boundary logic of SLEAP-python's `filenames_prefix_change`; the
 * caller is responsible for the `exists()` safety check before adopting a result.
 */
export function applyPrefixSwap(
  storedPath: string,
  oldPrefix: string,
  newPrefix: string,
): string | null {
  const stored = storedPath.replace(/\\/g, "/");
  if (!stored) return null;

  let rest: string;
  if (oldPrefix === "") {
    // Relative stored paths only; never prepend onto an absolute path.
    const isAbs = stored.startsWith("/") || /^[A-Za-z]:\//.test(stored);
    if (isAbs) return null;
    rest = stored;
  } else {
    if (!stored.startsWith(oldPrefix)) return null;
    const nextChar = stored[oldPrefix.length];
    if (nextChar !== undefined && nextChar !== "/") return null; // not a dir boundary
    rest = stored.slice(oldPrefix.length).replace(/^\/+/, "");
  }

  const base = newPrefix.replace(/\/+$/, "");
  return base ? `${base}/${rest}` : rest;
}

/**
 * Merge a newly-learned swap into the remembered list: dedupe by
 * (`oldPrefix`, `newPrefix`), insert the swap at the FRONT (most-recent-first),
 * and cap the list at {@link MAX_VIDEO_PREFIX_SWAPS}. Pure — returns a new array.
 */
export function mergeVideoPrefixSwap(
  list: VideoPrefixSwap[],
  swap: VideoPrefixSwap,
): VideoPrefixSwap[] {
  const deduped = list.filter(
    (s) => s.oldPrefix !== swap.oldPrefix || s.newPrefix !== swap.newPrefix,
  );
  return [swap, ...deduped].slice(0, MAX_VIDEO_PREFIX_SWAPS);
}

/**
 * Given a video path as originally stored (`oldPath`) and the absolute path the
 * user just located it at (`newPath`), derive the leading-prefix substitution
 * that maps one to the other: the longest common trailing run of path segments
 * is the unchanged tail, and the differing heads are `oldPrefix` → `newPrefix`.
 *
 * Port of SLEAP-python's `find_changed_subpath` (`sleap/io/pathutils.py`): once
 * one moved video is located, the same head swap usually relocates its siblings.
 * `oldPrefix` is `""` when the stored path was fully relative (the whole path is
 * the common tail) — i.e. "prepend `newPrefix` to the relative siblings".
 *
 * Returns null when the basenames don't line up (user picked an unrelated file —
 * don't propagate) or the swap is a no-op. Separator-insensitive (compares on
 * `/`). Also exported from `resolveVideos.ts`, where it used to live.
 */
export function computePrefixSwap(
  oldPath: string,
  newPath: string
): { oldPrefix: string; newPrefix: string } | null {
  const oldParts = oldPath.replace(/\\/g, "/").split("/");
  const newParts = newPath.replace(/\\/g, "/").split("/");

  let common = 0;
  let oi = oldParts.length - 1;
  let ni = newParts.length - 1;
  while (oi >= 0 && ni >= 0 && oldParts[oi] === newParts[ni]) {
    common++;
    oi--;
    ni--;
  }

  // Basenames must match: otherwise the user located a differently-named file
  // (a rename), which shouldn't relocate siblings.
  if (common === 0) return null;

  const oldPrefix = oldParts.slice(0, oldParts.length - common).join("/");
  const newPrefix = newParts.slice(0, newParts.length - common).join("/");

  // No-op swap (paths already agree up to the shared tail).
  if (oldPrefix === newPrefix) return null;

  return { oldPrefix, newPrefix };
}
