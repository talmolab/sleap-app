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
  rootOf,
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
  const [searching, setSearching] = useState<"nearby" | "here" | null>(null);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const controller = useRef<BrowserController | null>(null);
  const searchSeq = useRef(0);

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
    const seq = ++searchSeq.current;
    setSearching("nearby");
    findFilesNamed(request.searchRoots.map(toBrowserPath), [wanted], {
      maxDepth: 4,
      maxEntries: 60_000,
      timeoutMs: 4_000,
    }).then(
      (r) => {
        if (seq !== searchSeq.current) return;
        addMatches(r.matches);
        setSearching(null);
        if (r.matches.length === 0) {
          setSearchNote(
            r.truncated
              ? "Nothing of that name close by. Browse to where the videos are, then search that folder."
              : "Nothing of that name near the project.",
          );
        }
      },
      () => seq === searchSeq.current && setSearching(null),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const searchHere = () => {
    if (!folder || !wanted) return;
    const seq = ++searchSeq.current;
    setSearching("here");
    setSearchNote(null);
    findFilesNamed([folder], [wanted], { maxDepth: 10, maxEntries: 300_000, timeoutMs: 15_000 }).then(
      (r) => {
        if (seq !== searchSeq.current) return;
        addMatches(r.matches);
        setSearching(null);
        const where = baseName(folder);
        if (r.matches.length === 0) {
          setSearchNote(
            r.truncated
              ? `Nothing found in “${where}” before the search gave up: it is a large folder. Try one closer to the videos.`
              : `Nothing of that name in “${where}” or its subfolders.`,
          );
        } else if (r.truncated) {
          setSearchNote(`“${where}” is large: the search stopped before it had looked everywhere.`);
        }
      },
      (err) => {
        if (seq !== searchSeq.current) return;
        setSearching(null);
        setSearchNote(`The search failed: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
  };

  const use = (browserPath: string) => answer(toNativePath(browserPath));

  if (!roots) return null;

  const shown = matches.slice(0, MAX_SHOWN_MATCHES);
  const banner = (
    <div className="shrink-0 border-b border-border bg-muted/30 px-3 py-2 text-xs space-y-1.5" data-testid="locate-banner">
      {isFile ? (
        <>
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-muted-foreground shrink-0">Locate</span>
            <span className="font-medium text-foreground truncate select-text" title={wanted}>
              {wanted}
            </span>
            {request.details && <span className="text-muted-foreground shrink-0">{request.details}</span>}
          </div>
          {request.storedPath && request.storedPath !== wanted && (
            <div className="flex items-center gap-1.5 min-w-0 text-muted-foreground">
              <span className="shrink-0">Last seen at</span>
              <StartTruncate text={request.storedPath} className="min-w-0 font-mono text-[11px] select-text" />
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
                  <span className="shrink-0 rounded-sm bg-emerald-500/15 px-1.5 py-px text-[10px] font-medium text-emerald-400">
                    {m.exact ? NAME_MATCH_LABELS.same : NAME_MATCH_LABELS["same-stem"]}
                  </span>
                  <StartTruncate
                    text={toNativePath(m.path)}
                    className="min-w-0 flex-1 font-mono text-[11px] select-text"
                  />
                  <span className="shrink-0 text-muted-foreground">
                    {m.size != null && formatSize(m.size)}
                    {m.modified != null && ` · ${formatModified(m.modified)}`}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => controller.current?.show(parentPath(m.path), m.path)}
                  >
                    Show
                  </Button>
                  <Button size="xs" onClick={() => use(m.path)}>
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
            {searching ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3 w-3 animate-spin" />
                {searching === "nearby" ? "Looking near the project…" : `Searching “${folder ? baseName(folder) : ""}”…`}
              </span>
            ) : (
              searchNote && <span className="min-w-0 truncate" title={searchNote}>{searchNote}</span>
            )}
            <span className="flex-1" />
            <Button
              variant="outline"
              size="xs"
              disabled={!folder || searching !== null}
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
          <p className="truncate font-mono text-[11px] text-muted-foreground select-text" title={request.names.join("\n")}>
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
      entryBadge={(e) => {
        if (e.isDir) return null;
        for (const name of request.names) {
          const match = nameMatch(e.name, name);
          if (match) return NAME_MATCH_LABELS[match];
        }
        return null;
      }}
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
