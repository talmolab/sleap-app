/**
 * The app's own "Locate" window, for a video the project can't find (desktop).
 *
 * The system file dialog can't say what it is looking for. This one does:
 *
 * - The top names the file, what the project knows of it and where it was
 *   last seen. On request it lists where the app already looked and why
 *   (`LocateTried`), naming any path change remembered on this computer.
 * - "Likely matches" are files of that name found near the project, each with
 *   why it is listed. One click shows a match in the browser, one uses it.
 * - The browser itself is the one the app already has for a worker's files
 *   (`RemoteFileBrowser`), fed this computer's folders (`lib/localBrowser.ts`).
 * - The details pane (`LocateInspector`) previews the selected file, checks
 *   it against what the project stores of the video, and shows the path
 *   change that choosing it implies and which other missing videos it finds.
 *
 * Mounted once in the app shell; shown for the request in `locateStore`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Copy, FolderSearch, Loader2, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  RemoteFileBrowser,
  StartTruncate,
  type BrowserController,
  type BrowserSelection,
  type BrowserSource,
} from "@/components/dialogs/RemoteFileBrowser";
import { LocateInspector, type LocateDecision } from "@/components/dialogs/LocateInspector";
import { LocateTried } from "@/components/dialogs/LocateTried";
import { USE_SYSTEM_DIALOG, useLocateStore, type LocateRequest, type StartReason } from "@/stores/locateStore";
import {
  NAME_MATCH_LABELS,
  NAME_MATCH_SHORT,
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
import { sharedFolders } from "@/lib/locateExplain";
import { baseName, formatModified, formatSize, parentPath } from "@/lib/remoteBrowser";
import { toast } from "@/lib/notify";
import { cn } from "@/lib/utils";

/** Matches listed until the rest are asked for. */
const MAX_SHOWN_MATCHES = 3;

/** The window opens larger than a worker's browser: it has a pane more. */
const DEFAULT_SIZE = { width: 1180, height: 760 };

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

/** Why the window opened where it did, in a few words. */
function startReasonText(reason: StartReason): string {
  switch (reason.kind) {
    case "remembered":
      return `a path change remembered on this computer points here (${reason.swap.oldPrefix || "relative paths"} → ${toNativePath(toBrowserPath(reason.swap.newPrefix))})`;
    case "last-located":
      return "where you located the last video";
    case "near-project":
      return "the stored path leads here when re-rooted near the project";
    case "project":
      return "the project's folder";
  }
}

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
  // Matches the user has said are not it: gone from the list for this window.
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  // The search near the project, as the window opens, and the one the user
  // starts in the folder on screen. They run independently: a slow or
  // unreachable folder near the project must not hold up "Search this folder".
  const [nearbyBusy, setNearbyBusy] = useState(false);
  const [nearbyNote, setNearbyNote] = useState<string | null>(null);
  const [here, setHere] = useState<{ folder: string; busy: boolean; note: string | null } | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  // One of the two sections above the browser is open at a time, so the
  // browser always keeps room: the matches (open at first) or where the app looked.
  const [panel, setPanel] = useState<"matches" | "tried" | null>("matches");
  const showTried = panel === "tried";
  const [showAllMatches, setShowAllMatches] = useState(false);
  // A match to show in the browser as soon as the browser is there.
  const [autoShow, setAutoShow] = useState<string | null>(null);
  const controller = useRef<BrowserController | null>(null);
  const selectionRef = useRef<BrowserSelection>({ selected: null, folder: null });
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const decision = useRef<LocateDecision | null>(null);
  const [alsoFinds, setAlsoFinds] = useState(0);
  const searchSeq = useRef(0);
  const searchOpts = { extensions: request.otherFormats ?? request.extensions };

  // How many of the stored path's last folders a match's own path ends with.
  const storedPath = request.storedPath;
  const foldersShared = useCallback(
    (m: FoundFile) => (storedPath ? sharedFolders(storedPath, m.path).length : 0),
    [storedPath],
  );
  const addMatches = useCallback(
    (found: FoundFile[]) => {
      setMatches((prev) => {
        const seen = new Set(prev.map((m) => m.path));
        const merged = [...prev, ...found.filter((m) => !seen.has(m.path))];
        // The same name before the same name in another format; among those,
        // the ones whose folders are named as the project's first. The sort
        // is stable, so the nearest stays first where nothing tells two apart.
        return merged.sort((a, b) => Number(b.exact) - Number(a.exact) || foldersShared(b) - foldersShared(a));
      });
    },
    [foldersShared],
  );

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
        // Nothing picked yet: show the one file of exactly that name, or of
        // several the one whose folders say the most, so its evidence is on
        // screen. Showing is not choosing; a tie is left for the user.
        const exact = r.matches
          .filter((m) => m.exact)
          .sort((a, b) => foldersShared(b) - foldersShared(a));
        const clear =
          exact.length === 1 || (exact.length > 1 && foldersShared(exact[0]) > foldersShared(exact[1]));
        if (clear) setAutoShow(exact[0].path);
      },
      () => alive && setNearbyBusy(false),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Shown once the browser is up (the search can finish before the drives are
  // listed), and a moment after it mounts: the browser starts every opening
  // from a clean state, which would undo a selection made in the same pass.
  useEffect(() => {
    if (!autoShow || !roots) return;
    const timer = setTimeout(() => {
      if (!selectionRef.current.selected) controller.current?.show(parentPath(autoShow), autoShow);
      setAutoShow(null);
    }, 0);
    return () => clearTimeout(timer);
  }, [autoShow, roots]);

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
          badge = NAME_MATCH_SHORT.same;
          break;
        }
        if (match && !badge) badge = NAME_MATCH_SHORT[match];
      }
      badgeCache.set(e.name, badge);
      return badge;
    },
    [badgeCache, request.names],
  );

  /** Answer with `browserPath`, and with what the details pane decided if it is about that file. */
  const use = (browserPath: string) => {
    const path = toNativePath(browserPath);
    const d = decision.current;
    if (isFile && d && d.path === path) {
      answer({ path, swap: d.swap, applyToOthers: d.applyToOthers, remember: d.remember });
    } else {
      answer({ path });
    }
  };

  const inspector = useCallback(
    (selection: BrowserSelection) => {
      return (
        <LocateInspector
          request={request}
          selection={selection}
          onDecision={(d) => {
            decision.current = d;
            setAlsoFinds(d.alsoFinds);
          }}
        />
      );
    },
    [request],
  );

  // The file selected in the browser: its row among the matches is marked,
  // and a decision about another file no longer stands.
  const onSelection = useCallback((selection: BrowserSelection) => {
    selectionRef.current = selection;
    const path = selection.selected && !selection.selected.entry.isDir ? selection.selected.path : null;
    setSelectedPath(path);
    if (!path || decision.current?.path !== toNativePath(path)) {
      decision.current = null;
      setAlsoFinds(0);
    }
  }, []);

  if (!roots) return null;

  const visible = matches.filter((m) => !dismissed.has(m.path));
  const shown = showAllMatches ? visible : visible.slice(0, MAX_SHOWN_MATCHES);
  const status = here?.busy
    ? `Searching “${baseName(here.folder)}”…`
    : nearbyBusy
      ? "Looking near the project…"
      : null;
  const note = here?.note ?? (here ? null : nearbyNote);
  const tried = request.tried ?? [];
  const remembered = tried.filter((t) => t.via === "remembered").length;

  const banner = (
    // Everything said here can be selected and copied: names, paths, sizes, notes.
    <div
      // Never more than about half the window: the browser keeps the rest.
      className="shrink-0 max-h-[60%] overflow-y-auto border-b border-border bg-muted/30 text-xs select-text cursor-default"
      data-testid="locate-banner"
    >
      {isFile ? (
        <>
          <div className="space-y-2 px-4 pb-3 pt-3.5">
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="text-muted-foreground shrink-0">Locate</span>
              <span className="text-sm font-semibold text-foreground truncate cursor-text" title={wanted}>
                {wanted}
              </span>
              {request.details && <span className="text-muted-foreground shrink-0">{request.details}</span>}
            </div>
            {request.storedPath && request.storedPath !== wanted && (
              <div className="flex items-center gap-2 min-w-0 text-muted-foreground">
                <span className="shrink-0">Last seen at</span>
                <StartTruncate text={request.storedPath} className="min-w-0 cursor-text text-foreground/80" />
                <button
                  type="button"
                  aria-label="Copy the last known path"
                  title="Copy the last known path"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md select-none hover:bg-accent hover:text-foreground"
                  onClick={() => {
                    void navigator.clipboard?.writeText(request.storedPath ?? "");
                    toast.success("Path copied", { duration: 1200 });
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            <div className="flex items-center gap-x-3 gap-y-1 min-w-0 flex-wrap">
              <button
                type="button"
                aria-expanded={showTried}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 -ml-1.5 select-none text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() => setPanel((p) => (p === "tried" ? "matches" : "tried"))}
              >
                <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", showTried && "rotate-90")} />
                Where the app looked
                {tried.length > 0 && (
                  <span className="text-muted-foreground/80">
                    · {tried.length} place{tried.length === 1 ? "" : "s"}
                    {remembered > 0 && `, ${remembered} from a remembered path change`}
                  </span>
                )}
              </button>
              {request.startReason && startFolder && (
                <span className="min-w-0 truncate text-muted-foreground" title={`Opened in ${toNativePath(startFolder)}: ${startReasonText(request.startReason)}`}>
                  Opened in “{baseName(startFolder)}”: {startReasonText(request.startReason)}
                </span>
              )}
            </div>
            {showTried && (
              // Its own scroll, so the line that unfolds the matches stays in view below it.
              <div className="max-h-56 overflow-y-auto rounded-md">
                <LocateTried
                  request={request}
                  posix={roots.includes("/")}
                  folder={folder}
                  onShow={(dir, file) => controller.current?.show(dir, file)}
                />
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-border px-4 py-3">
            <div className="flex items-center gap-2 min-h-6">
              {visible.length > 0 ? (
                <button
                  type="button"
                  aria-expanded={panel === "matches"}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 -ml-1.5 select-none text-[10px] font-semibold uppercase tracking-wider text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => setPanel((p) => (p === "matches" ? null : "matches"))}
                >
                  <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", panel === "matches" && "rotate-90")} />
                  {visible.length} file{visible.length === 1 ? "" : "s"} of that name nearby
                </button>
              ) : (
                <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground select-none">
                  No file of that name found yet
                </p>
              )}
              <span className="min-w-0 flex-1 truncate text-muted-foreground" role="status">
                {status ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    {status}
                  </span>
                ) : (
                  note && <span title={note}>{note}</span>
                )}
              </span>
              <Button
                variant="outline"
                size="xs"
                className="select-none"
                disabled={!folder || here?.busy === true}
                onClick={searchHere}
                title="Look for this file in the folder shown below and everything under it (up to 15 seconds)"
              >
                <FolderSearch />
                Search {folder ? `“${baseName(folder)}”` : "This Folder"}
              </Button>
            </div>

            {panel === "matches" && shown.length > 0 && (
              <ul className={cn("space-y-1.5", showAllMatches && "max-h-52 overflow-y-auto pr-1")} aria-label="Likely matches">
                {shown.map((m) => {
                  const active = selectedPath === m.path;
                  const shared = request.storedPath ? sharedFolders(request.storedPath, m.path) : [];
                  return (
                    <li
                      key={m.path}
                      className={cn(
                        "group flex items-center gap-2.5 rounded-md border px-2.5 py-1.5",
                        active ? "border-primary/50 bg-primary/10" : "border-border bg-background/40 hover:bg-accent/40",
                      )}
                    >
                      {/* Every row is a file of that name: only what sets one apart is labeled. */}
                      {!m.exact && (
                        <span
                          className="shrink-0 select-none rounded-sm bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
                          title={NAME_MATCH_LABELS["same-stem"]}
                        >
                          {NAME_MATCH_SHORT["same-stem"]}
                        </span>
                      )}
                      {shared.length > 0 && (
                        <span
                          className="shrink-0 select-none rounded-sm bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400"
                          title={`Its last ${shared.length === 1 ? "folder is" : `${shared.length} folders are`} named as in the project: ${shared.join("/")}`}
                        >
                          {shared.length === 1 ? "Same folder name" : `Same ${shared.length} folders`}
                        </span>
                      )}
                      <StartTruncate text={toNativePath(m.path)} className="min-w-0 flex-1 cursor-text" />
                      <span
                        className="shrink-0 text-muted-foreground"
                        title={m.modified != null ? `Modified ${formatModified(m.modified)}` : undefined}
                      >
                        {m.size != null && formatSize(m.size)}
                      </span>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="select-none"
                        title="Show this file in its folder below, with what it holds"
                        onClick={() => controller.current?.show(parentPath(m.path), m.path)}
                      >
                        Show
                      </Button>
                      <Button size="xs" className="select-none" onClick={() => use(m.path)}>
                        Use
                      </Button>
                      <button
                        type="button"
                        aria-label={`Not this one: ${baseName(m.path)} in ${baseName(parentPath(m.path))}`}
                        title="Not this one: take it off the list"
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md select-none text-muted-foreground hover:bg-accent hover:text-foreground"
                        onClick={() => setDismissed((d) => new Set(d).add(m.path))}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {panel === "matches" && visible.length > MAX_SHOWN_MATCHES && (
              <button
                type="button"
                aria-expanded={showAllMatches}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 -ml-1.5 select-none text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() => setShowAllMatches((v) => !v)}
              >
                <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", showAllMatches && "rotate-90")} />
                {showAllMatches ? "Show the best 3" : `${visible.length - MAX_SHOWN_MATCHES} more with that name`}
              </button>
            )}
          </div>
        </>
      ) : (
        <div className="space-y-2 px-4 py-3.5">
          <div className="flex items-baseline gap-2">
            <Search className="h-3.5 w-3.5 self-center text-muted-foreground" />
            <span className="text-sm font-semibold text-foreground">
              Locate {request.names.length} missing video{request.names.length === 1 ? "" : "s"}
            </span>
          </div>
          <p className="text-muted-foreground">
            Choose a folder that holds them. It and its subfolders are searched for each file name, and the details pane
            shows what a folder would find before you choose it.
          </p>
        </div>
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
      confirmLabel={alsoFinds > 0 ? `Use for ${alsoFinds + 1} Videos` : "Use This File"}
      controller={controller}
      onFolder={setFolder}
      places={places}
      defaultSize={DEFAULT_SIZE}
      inspector={inspector}
      onSelection={onSelection}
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
