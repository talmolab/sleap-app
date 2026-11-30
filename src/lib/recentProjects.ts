/**
 * Recently opened / saved desktop project history.
 *
 * Pure list helpers (`recordRecentProject`, `removeRecentProject`,
 * `formatRecentProjectFolder`, `isRecordableRecentPath`, `sanitizeRecentProjects`)
 * stay leaf-only with NO static store, UI/notify, or Tauri imports so `appStore`
 * can import them cleanly without pulling React/Sonner into its import graph.
 *
 * `openRecentProject` routes clicks through `openOrFocusPath` (focusing an
 * existing window, reusing an empty one, or spawning a new window) and handles
 * missing / unreadable files cleanly.
 */

export interface RecentProject {
  path: string;
  name: string;
  lastOpenedAt: number;
}

export const MAX_RECENT_PROJECTS = 10;

const WINDOWS_PATH_RE = /^[A-Za-z]:[\\/]|^\\\\/;
const ABSOLUTE_PATH_RE = /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;
const INTERNAL_TEMP_RE =
  /(?:^|[\\/])(?:sleap-drafts|job-copies)[\\/]|(?:^|[\\/])sleap-(?:draft|job)-|\.sleap-tmp-/i;
const NOT_FOUND_ERROR_RE =
  /\bENOENT\b|no such file|not found|cannot find the (?:file|path)|os error (?:2|3)\b/i;

/** Extract the final path segment for POSIX (`/`) or Windows (`\`) paths. */
export function basenameOfPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/[\\/]+$/, "");
  if (!stripped) return trimmed;
  const parts = stripped.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

/**
 * Normalize a path into a deduplication key: case-insensitive (and slash-
 * normalized) for Windows-style paths (`^[A-Za-z]:\` / `^[A-Za-z]:/` / UNC
 * `\\server\share`), exact match on POSIX.
 */
function recentPathKey(path: string): string {
  const trimmed = path.trim();
  if (WINDOWS_PATH_RE.test(trimmed)) {
    return trimmed.replace(/\//g, "\\").toLowerCase();
  }
  return trimmed;
}

/** Whether two paths refer to the same recent project entry. */
export function sameRecentPath(a: string, b: string): boolean {
  const ka = recentPathKey(a);
  const kb = recentPathKey(b);
  return ka.length > 0 && ka === kb;
}

/**
 * Whether `path` is a real user-facing desktop project file path worth saving
 * in Recent Projects: must be an absolute OS path and never an internal
 * crash-recovery draft or temporary job copy.
 */
export function isRecordableRecentPath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed) return false;
  if (!ABSOLUTE_PATH_RE.test(trimmed)) return false;
  if (INTERNAL_TEMP_RE.test(trimmed)) return false;
  return true;
}

/**
 * Prepend `path` to `list`, deduplicating existing matches and capping at
 * {@link MAX_RECENT_PROJECTS}. Pure — never mutates `list`.
 */
export function recordRecentProject(
  list: readonly RecentProject[],
  path: string,
  now: number = Date.now(),
): RecentProject[] {
  const trimmed = path.trim();
  if (!trimmed) return [...list];
  const key = recentPathKey(trimmed);
  const entry: RecentProject = {
    path: trimmed,
    name: basenameOfPath(trimmed),
    lastOpenedAt: now,
  };
  const rest = list.filter((item) => recentPathKey(item.path) !== key);
  return [entry, ...rest].slice(0, MAX_RECENT_PROJECTS);
}

/**
 * Remove any entry matching `path` from `list`. Pure — never mutates `list`.
 */
export function removeRecentProject(
  list: readonly RecentProject[],
  path: string,
): RecentProject[] {
  const trimmed = path.trim();
  if (!trimmed) return [...list];
  const key = recentPathKey(trimmed);
  return list.filter((item) => recentPathKey(item.path) !== key);
}

/**
 * Home-abbreviated parent folder for subtle subtitle / tooltip display
 * (e.g. `"/Users/alice/projects/mice/labels.slp"` → `"~/projects/mice"`).
 */
export function formatRecentProjectFolder(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const sepIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (sepIdx === -1) return "";
  let dir = sepIdx === 0 ? "/" : trimmed.slice(0, sepIdx);
  // Preserve Windows drive root (e.g. "C:\labels.slp" → "C:\").
  if (/^[A-Za-z]:$/.test(dir)) dir = `${dir}\\`;
  return dir
    .replace(/^\/(Users|home)\/[^/]+/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/i, "~")
    .replace(/^[A-Za-z]:\/Users\/[^/]+/i, "~");
}

/**
 * Sanitize persisted `recentProjects` read from localStorage so malformed or
 * hand-edited values never break menus or persistence hydration.
 */
export function sanitizeRecentProjects(raw: unknown): RecentProject[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentProject[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<RecentProject>;
    if (typeof rec.path !== "string") continue;
    const trimmed = rec.path.trim();
    if (!trimmed) continue;
    const key = recentPathKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    const name =
      typeof rec.name === "string" && rec.name.trim().length > 0
        ? rec.name.trim()
        : basenameOfPath(trimmed);
    const lastOpenedAt =
      typeof rec.lastOpenedAt === "number" && Number.isFinite(rec.lastOpenedAt)
        ? rec.lastOpenedAt
        : 0;
    out.push({ path: trimmed, name, lastOpenedAt });
    if (out.length >= MAX_RECENT_PROJECTS) break;
  }
  return out;
}

/** Parse `recentProjects` from a serialized zustand-persist `storage` event payload. */
export function parsePersistedRecentProjects(rawJson: string): RecentProject[] | null {
  try {
    const parsed = JSON.parse(rawJson) as { state?: { recentProjects?: unknown } };
    if (!parsed || typeof parsed !== "object" || !parsed.state || !("recentProjects" in parsed.state)) {
      return null;
    }
    return sanitizeRecentProjects(parsed.state.recentProjects);
  } catch {
    return null;
  }
}

/** Heuristic check for missing/deleted file errors from Tauri FS / Rust. */
export function isNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return NOT_FOUND_ERROR_RE.test(msg);
}

export interface OpenRecentProjectDeps {
  exists?: (path: string) => Promise<boolean>;
  openPath?: (path: string) => Promise<void>;
  removeRecent?: (path: string) => void;
  /**
   * Re-grant the project's fs scope before opening (desktop). Defaults to the
   * Rust `regrant_trusted_project` command — see `@/lib/fsGrants`.
   */
  regrant?: (path: string) => Promise<boolean>;
}

/**
 * Open a recent project by path (desktop only).
 *
 * Checks existence before routing so a missing file never spawns an empty
 * window or surfaces a raw ENOENT error: missing files are removed cleanly from
 * Recent Projects with a clear toast. Other open failures show an error toast
 * with an action to remove the entry.
 */
export async function openRecentProject(
  path: string,
  deps?: OpenRecentProjectDeps,
): Promise<boolean> {
  const trimmed = path.trim();
  if (!trimmed) return false;

  const name = basenameOfPath(trimmed);
  const folder = formatRecentProjectFolder(trimmed);
  const locationLabel = folder || trimmed;

  // Automatic removal (file not found): drop it from the menu but keep the
  // desktop's trusted-project record, since the file may only be on a drive or
  // share that is disconnected right now. Only an explicit Remove/Clear forgets.
  const remove =
    deps?.removeRecent ??
    (async (target: string) => {
      const { useAppStore } = await import("@/stores/appStore");
      useAppStore.getState().removeRecentProject(target, { forgetTrust: false });
    });

  let platformIsTauri = true;
  let existsFn = deps?.exists;
  if (!existsFn || !deps?.openPath) {
    const { getPlatform } = await import("@/platform/index");
    const platform = await getPlatform();
    platformIsTauri = platform.isTauri;
    if (!existsFn && platform.isTauri) {
      existsFn = (p) => platform.exists(p);
    }
  }

  if (!deps?.openPath && !platformIsTauri) {
    const { toast } = await import("@/lib/notify");
    toast.info("Recent projects are only available in the desktop app");
    return false;
  }

  if (existsFn) {
    let found: boolean | null = null;
    try {
      found = await existsFn(trimmed);
    } catch {
      // Transient probe failure: fall through and let openPath decide.
      found = null;
    }
    if (found === false) {
      await remove(trimmed);
      const { toast } = await import("@/lib/notify");
      toast.error("Project file not found", {
        description: `${name} is no longer at ${locationLabel}. Removed from Recent Projects.`,
      });
      return false;
    }
  }

  // Runtime fs-scope grants don't survive a restart, so a project outside the
  // standard user folders would open without write access (in-place save,
  // models/ discovery). Ask Rust to re-grant it; it only does so for paths it
  // recorded itself at a trusted open (dialog, drag-drop, OS open), and a refusal
  // just means the open proceeds with whatever scope the path already has.
  if (platformIsTauri) {
    const regrant =
      deps?.regrant ?? (await import("@/lib/fsGrants")).regrantTrustedProject;
    await regrant(trimmed).catch(() => false);
  }

  try {
    if (deps?.openPath) {
      await deps.openPath(trimmed);
    } else {
      const { openOrFocusPath } = await import("@/lib/windowRouting");
      await openOrFocusPath(trimmed);
    }
    return true;
  } catch (err) {
    const { toast } = await import("@/lib/notify");
    if (isNotFoundError(err)) {
      await remove(trimmed);
      toast.error("Project file not found", {
        description: `${name} is no longer at ${locationLabel}. Removed from Recent Projects.`,
      });
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      const removeNow =
        deps?.removeRecent ??
        (await import("@/stores/appStore")).useAppStore.getState().removeRecentProject;
      toast.error("Failed to open recent project", {
        description: msg,
        action: {
          label: "Remove",
          onClick: () => removeNow(trimmed),
        },
      });
    }
    return false;
  }
}
