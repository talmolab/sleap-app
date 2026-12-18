/**
 * The app's own "Locate" window, for a video the project can't find (desktop).
 *
 * The system file dialog can't say what it is looking for. This one does:
 * it names the file and shows where the project last saw it, searches nearby
 * folders for files of that name and lists them to use with one click, marks
 * same-named files in the folder being browsed, and can search the folder on
 * screen and everything under it. The browser itself is the one the app
 * already has for a worker's files (`RemoteFileBrowser`), fed this
 * computer's folders (`lib/localBrowser.ts`).
 *
 * Mounted once in the app shell; shown for the request in `locateStore`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, FolderSearch, Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  RemoteFileBrowser,
  StartTruncate,
  type BrowserController,
  type BrowserSource,
} from "@/components/dialogs/RemoteFileBrowser";
import { USE_SYSTEM_DIALOG, useLocateStore, type LocateRequest } from "@/stores/locateStore";
import {
  NAME_MATCH_LABELS,
  findFilesNamed,
  listLocalDir,
  localRoots,
  nameMatch,
  parseTypedPath,
  rootOf,
  shareRootFor,
  toBrowserPath,
  toNativePath,
  type FoundFile,
} from "@/lib/localBrowser";
import { baseName, formatModified, formatSize, parentPath } from "@/lib/remoteBrowser";
import { toast } from "@/lib/notify";

/** Matches listed in the banner before "and N more". */
const MAX_SHOWN_MATCHES = 4;

const LOCAL_SOURCE: BrowserSource = {
  key: "local",
  // A folder is read in one go, so there is nothing after the first batch.
  list: async (path, offset) => (offset > 0 ? [] : listLocalDir(path)),
  gotoPlaceholder: "Paste or type a folder path",
  outsideMountsText: "That folder isn't on one of this computer's drives.",
  noMountsText: "No drives found.",
  formatPath: toNativePath,
  parsePath: parseTypedPath,
  rootFor: shareRootFor,
  filterHint: "Shows videos, image stacks, HDF5 files and SLEAP packages. Other files are greyed out.",
};

export function LocateVideoDialog() {
  const request = useLocateStore((s) => s.request);
  // Keyed by request: each one starts with a fresh browser and search.
  return request ? <LocateWindow key={request.id} request={request} /> : null;
}

function LocateWindow({ request }: { request: LocateRequest }) {
  const answer = useLocateStore((s) => s.answer);
  const wanted = request.names[0] ?? "";
  const isFile = request.kind === "file";

  const [roots, setRoots] = useState<string[] | null>(null);
  const [home, setHome] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    localRoots().then(
      (r) => {
        if (!alive) return;
        setRoots(r.roots);
        setHome(r.home);
      },
      () => alive && setRoots([]),
    );
    return () => {
      alive = false;
    };
  }, []);

  const startFolder = request.startFolder ? toBrowserPath(request.startFolder) : null;
  const projectFolder = request.projectFolder ? toBrowserPath(request.projectFolder) : null;

  // The drives, plus the share any folder we were pointed at lives on (a UNC
  // path is on no drive letter).
  const mounts = useMemo(() => {
    if (!roots) return [];
    const all = [...roots];
    for (const p of [startFolder, projectFolder, home, ...request.searchRoots.map(toBrowserPath)]) {
      if (!p) continue;
      const root = rootOf(p);
      // "/" is a root only where the OS says so (not on Windows).
      if (root === "/" && !roots.includes("/")) continue;
      if (!all.includes(root)) all.push(root);
    }
    return all;
  }, [roots, startFolder, projectFolder, home, request.searchRoots]);

  const places = useMemo(() => {
    const out: { path: string; label: string }[] = [];
    if (projectFolder) out.push({ path: projectFolder, label: "Project folder" });
    if (home) out.push({ path: home, label: "Home" });
    return out;
  }, [projectFolder, home]);

  // --- Likely matches -----------------------------------------------------
  const [matches, setMatches] = useState<FoundFile[]>([]);
  // The search near the project, as the window opens, and the one the user
  // starts in the folder on screen. They run independently: a slow or
  // unreachable folder near the project must not hold up "Search this folder".
  const [nearbyBusy, setNearbyBusy] = useState(false);
  const [nearbyNote, setNearbyNote] = useState<string | null>(null);
  const [here, setHere] = useState<{ folder: string; busy: boolean; note: string | null } | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const controller = useRef<BrowserController | null>(null);
  const searchSeq = useRef(0);
  const searchOpts = { extensions: request.otherFormats ?? request.extensions };

  const addMatches = useCallback((found: FoundFile[]) => {
    setMatches((prev) => {
      const seen = new Set(prev.map((m) => m.path));
      const merged = [...prev, ...found.filter((m) => !seen.has(m.path))];
      // The same name before the same name in another format.
      return merged.sort((a, b) => Number(b.exact) - Number(a.exact));
    });
  }, []);

  // As the window opens: look near the project for a file of this name.
  useEffect(() => {
    if (!isFile || !wanted || request.searchRoots.length === 0) return;
    let alive = true;
    setNearbyBusy(true);
    findFilesNamed(request.searchRoots.map(toBrowserPath), [wanted], {
      ...searchOpts,
      maxDepth: 4,
      maxEntries: 60_000,
      timeoutMs: 4_000,
    }).then(
      (r) => {
        if (!alive) return;
        addMatches(r.matches);
        setNearbyBusy(false);
        if (r.matches.length === 0) {
          setNearbyNote(
            r.truncated
              ? "Nothing of that name close by. Browse to where the videos are, then search that folder."
              : "Nothing of that name near the project.",
          );
        }
      },
      () => alive && setNearbyBusy(false),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const searchHere = () => {
    if (!folder || !wanted) return;
    const seq = ++searchSeq.current;
    const searched = folder;
    const where = baseName(searched);
    const done = (note: string | null) => {
      if (seq === searchSeq.current) setHere({ folder: searched, busy: false, note });
    };
    setHere({ folder: searched, busy: true, note: null });
    findFilesNamed([searched], [wanted], {
      ...searchOpts,
      maxDepth: 10,
      maxEntries: 300_000,
      timeoutMs: 15_000,
    }).then(
      (r) => {
        // Matches are kept even from a search since superseded: they are real.
        addMatches(r.matches);
        if (r.matches.length === 0) {
          done(
            r.truncated
              ? `Nothing found in “${where}” before the search gave up: it is a large folder. Try one closer to the videos.`
              : `Nothing of that name in “${where}” or its subfolders.`,
          );
        } else {
          done(r.truncated ? `“${where}” is large: the search stopped before it had looked everywhere.` : null);
        }
      },
      (err) => done(`The search failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  };

  // Which entries are named like a wanted file. Worked out once per name: in
  // "Locate All Missing" every entry is compared with every missing name.
  const badgeCache = useMemo(() => new Map<string, string | null>(), []);
  const entryBadge = useCallback(
    (e: { name: string; isDir: boolean }) => {
      if (e.isDir) return null;
      const cached = badgeCache.get(e.name);
      if (cached !== undefined) return cached;
      let badge: string | null = null;
      for (const name of request.names) {
        const match = nameMatch(e.name, name);
        if (match === "same") {
          badge = NAME_MATCH_LABELS.same;
          break;
        }
        if (match && !badge) badge = NAME_MATCH_LABELS[match];
      }
      badgeCache.set(e.name, badge);
      return badge;
    },
    [badgeCache, request.names],
  );

  const use = (browserPath: string) => answer(toNativePath(browserPath));

  if (!roots) return null;

  const shown = matches.slice(0, MAX_SHOWN_MATCHES);
  const hereBusy = here?.busy === true;
  const status = here?.busy
    ? `Searching “${baseName(here.folder)}”…`
    : nearbyBusy
      ? "Looking near the project…"
      : null;
  const note = here?.note ?? (here ? null : nearbyNote);
  const banner = (
    // Everything said here can be selected and copied: names, paths, sizes, notes.
    <div
      className="shrink-0 border-b border-border bg-muted/30 px-3 py-2 text-xs space-y-1.5 select-text cursor-default"
      data-testid="locate-banner"
    >
      {isFile ? (
        <>
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-muted-foreground shrink-0">Locate</span>
            <span className="font-medium text-foreground truncate cursor-text" title={wanted}>
              {wanted}
            </span>
            {request.details && <span className="text-muted-foreground shrink-0">{request.details}</span>}
          </div>
          {request.storedPath && request.storedPath !== wanted && (
            <div className="flex items-center gap-1.5 min-w-0 text-muted-foreground">
              <span className="shrink-0">Last seen at</span>
              <StartTruncate text={request.storedPath} className="min-w-0 cursor-text" />
              <button
                type="button"
                aria-label="Copy the last known path"
                title="Copy the last known path"
                className="shrink-0 hover:text-foreground"
                onClick={() => {
                  void navigator.clipboard?.writeText(request.storedPath ?? "");
                  toast.success("Path copied", { duration: 1200 });
                }}
              >
                <Copy className="h-3 w-3" />
              </button>
            </div>
          )}

          {shown.length > 0 && (
            <div className="space-y-0.5" aria-label="Likely matches">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Likely {matches.length === 1 ? "match" : "matches"}
              </p>
              {shown.map((m) => (
                <div
                  key={m.path}
                  className="flex items-center gap-2 rounded-md border border-emerald-500/20 bg-emerald-500/5 px-2 py-1"
                >
                  <span className="shrink-0 select-none rounded-sm bg-emerald-500/15 px-1.5 py-px text-[10px] font-medium text-emerald-400">
                    {m.exact ? NAME_MATCH_LABELS.same : NAME_MATCH_LABELS["same-stem"]}
                  </span>
                  <StartTruncate
                    text={toNativePath(m.path)}
                    className="min-w-0 flex-1 cursor-text"
                  />
                  <span className="shrink-0 text-muted-foreground">
                    {m.size != null && formatSize(m.size)}
                    {m.modified != null && ` · ${formatModified(m.modified)}`}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    className="select-none"
                    onClick={() => controller.current?.show(parentPath(m.path), m.path)}
                  >
                    Show
                  </Button>
                  <Button size="xs" className="select-none" onClick={() => use(m.path)}>
                    Use
                  </Button>
                </div>
              ))}
              {matches.length > shown.length && (
                <p className="text-muted-foreground">and {matches.length - shown.length} more with that name</p>
              )}
            </div>
          )}

          <div className="flex items-center gap-2 text-muted-foreground">
            {status ? (
              <span className="inline-flex items-center gap-1.5" role="status">
                <Loader2 className="h-3 w-3 animate-spin" />
                {status}
              </span>
            ) : (
              note && (
                <span className="min-w-0 truncate" title={note} role="status">
                  {note}
                </span>
              )
            )}
            <span className="flex-1" />
            <Button
              variant="outline"
              size="xs"
              className="select-none"
              disabled={!folder || hereBusy}
              onClick={searchHere}
              title="Look for this file in the folder shown below and everything under it"
            >
              <FolderSearch />
              Search this folder
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="flex items-baseline gap-2">
            <Search className="h-3 w-3 self-center text-muted-foreground" />
            <span className="font-medium text-foreground">
              Locate {request.names.length} missing video{request.names.length === 1 ? "" : "s"}
            </span>
            <span className="text-muted-foreground">
              Choose a folder that holds them: it and its subfolders are searched by file name.
            </span>
          </div>
          <p className="truncate text-muted-foreground cursor-text" title={request.names.join("\n")}>
            {request.names.slice(0, 6).join(", ")}
            {request.names.length > 6 && `, and ${request.names.length - 6} more`}
          </p>
        </>
      )}
    </div>
  );

  return (
    <RemoteFileBrowser
      open
      onClose={() => answer(null)}
      onSelect={use}
      source={LOCAL_SOURCE}
      mounts={mounts}
      mode={isFile ? "file" : "directory"}
      fileFilter={isFile ? request.extensions : undefined}
      initialPath={startFolder ?? projectFolder}
      title={isFile ? `Locate ${wanted}` : "Locate missing videos"}
      banner={banner}
      preselectName={isFile ? wanted : undefined}
      entryBadge={entryBadge}
      confirmLabel="Use This File"
      controller={controller}
      onFolder={setFolder}
      places={places}
      footerExtra={
        <Button
          variant="ghost"
          size="sm"
          onClick={() => answer(USE_SYSTEM_DIALOG)}
          title="Use the system's file dialog instead"
        >
          System Dialog…
        </Button>
      }
    />
  );
}
