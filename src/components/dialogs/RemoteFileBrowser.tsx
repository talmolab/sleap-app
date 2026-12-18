/**
 * Finder-style browser for a worker's filesystem — the picker behind the
 * Training/Inference panels, the launcher wizard, "Locate on worker…" and
 * video path resolution, and (`mode="browse"`) the Connect window's
 * look-only Browse files.
 *
 * The worker only lists inside its configured mounts (`fs.list`), and only
 * reports name, type, size and modified time per entry. "Date Last Opened"
 * and Recents are this app's own record of what was picked; Favorites are
 * pinned folders. All of that, plus the one view/sort used everywhere and
 * the window size, lives in `remoteBrowserStore`.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArrowUpDown,
  BrainCircuit,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Columns3,
  File,
  FileArchive,
  FileCog,
  FileImage,
  FileText,
  FileVideoCamera,
  Folder,
  HardDrive,
  LayoutGrid,
  List,
  Loader2,
  MoreHorizontal,
  PanelRight,
  Search,
  Star,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useConnectStore } from "@/stores/connectStore";
import { useRemoteBrowserStore, type RecentItem } from "@/stores/remoteBrowserStore";
import type { FileEntry } from "@/lib/sleapConnect";
import { cn } from "@/lib/utils";
import { PaneSplitter, ResizeHandles, clampWindowSize, type WindowSize } from "@/components/dialogs/browserChrome";
import {
  KIND_LABELS,
  SORT_LABELS,
  baseName,
  fileKind,
  filterLabel,
  foldedCrumbCount,
  formatModified,
  formatSize,
  joinPath,
  matchesFilter,
  matchesSearch,
  mountRootFor,
  normalizeFilter,
  parentPath,
  pathTrail,
  sortEntries,
  type BrowserView,
  type FileKind,
  type SortKey,
} from "@/lib/remoteBrowser";

export { mountRootFor };

interface RemoteFileBrowserProps {
  open: boolean;
  onClose: () => void;
  /** Called with the picked worker path. Unused in `browse` mode. */
  onSelect?: (path: string) => void;
  /** The worker's mount paths — the sidebar's Locations, and the browsable roots. */
  mounts?: string[];
  /** Display labels for mounts, keyed by mount path (e.g. from `fs.mounts`). */
  mountLabels?: Record<string, string>;
  /**
   * `directory` picks a folder, `file` a file; `browse` is look-only (the
   * Connect window's Browse files), with Close instead of Open.
   */
  mode?: "directory" | "file" | "browse";
  /**
   * File extension filter(s) (e.g. ".slp" or [".slp", ".mp4"]), `file` mode
   * only, case-insensitive. Other files still show, greyed out and
   * unselectable, like a Mac Open dialog.
   */
  fileFilter?: string | string[];
  /**
   * Browse this worker specifically (`browseRemoteDirOn`) instead of the
   * selected worker (`browseRemoteDir`) — the launcher wizard (PR5b) can
   * target a worker before it's the one selected in the Connect window.
   */
  workerId?: string;
  /**
   * Browse something other than a worker: this computer's own files (the
   * "Locate video" window, see `LocateVideoDialog`). `mounts` are then its
   * roots (drives, shares, `/`). Favorites and Recents are kept under
   * `source.key`.
   */
  source?: BrowserSource;
  /** The folder to open on, when it is inside a mount (else as remembered). */
  initialPath?: string | null;
  /** The window's name, for assistive technology (default "Browse Worker Files"). */
  title?: string;
  /** Shown above the toolbar: what is being looked for, and matches found. */
  banner?: ReactNode;
  /**
   * A name to look out for: a file of that name in the folder being shown is
   * selected when nothing else is.
   */
  preselectName?: string;
  /** A short note beside an entry's name ("Same name"), or null. */
  entryBadge?: (entry: FileEntry) => string | null;
  /** The Open button's label in `file` mode (default "Open"). */
  confirmLabel?: string;
  /** Lets the owner move the browser: set while it is open. */
  controller?: { current: BrowserController | null };
  /** Called with the folder being shown, each time it changes. */
  onFolder?: (path: string) => void;
  /** Extra controls at the left of the footer's buttons. */
  footerExtra?: ReactNode;
  /**
   * The footer's second line, under the path: what the confirm button will
   * do, when that is more than it says. Given (even as null), it takes the
   * place of the line about which files show.
   */
  footerNote?: ReactNode;
  /** Shown at the top of the sidebar, above Favorites (see {@link SidebarSection}, {@link SidebarItem}). */
  sidebarTop?: ReactNode;
  /** Folders worth a shortcut here (the project's, the home folder): a sidebar section above Locations. */
  places?: { path: string; label: string }[];
  /**
   * A pane at the right for what is selected: a preview, details, whatever
   * the owner knows of it. Called with the selected entry (null when nothing
   * is) and the folder showing. The pane can be hidden from the toolbar and
   * resized; it gives way when the window is too narrow for it.
   */
  inspector?: (selection: BrowserSelection) => ReactNode;
  /** Called with what is selected and the folder showing, each time either changes. */
  onSelection?: (selection: BrowserSelection) => void;
  /** The window's size until the user resizes it (default 900 × 600). */
  defaultSize?: WindowSize;
}

/** What a browser's inspector pane is shown for. */
export interface BrowserSelection {
  /** The selected entry, or null when nothing is selected. */
  selected: { path: string; entry: FileEntry } | null;
  /** The folder showing. */
  folder: string | null;
}

/** Where a browser's listings come from, when not from a worker. */
export interface BrowserSource {
  /** Names the place in the remembered Favorites and Recents. */
  key: string;
  /** Lists `path`; `offset`/`limit` page a long folder (a source may ignore them and return it whole at offset 0). */
  list: (path: string, offset: number, limit: number) => Promise<FileEntry[]>;
  /** Placeholder of the go-to-folder field. */
  gotoPlaceholder?: string;
  /** Said when a typed folder is outside every mount. */
  outsideMountsText?: string;
  /** Said when there are no mounts at all. */
  noMountsText?: string;
  /** How a path is written out (footer, tooltips): the OS's own spelling for local files. */
  formatPath?: (path: string) => string;
  /** The footer's line about which files show, in place of the list of extensions. */
  filterHint?: string;
  /**
   * A typed or pasted folder in the browser's own path form (`C:\data` →
   * `C:/data`), or null when it isn't one. Without it the text is taken as is.
   */
  parsePath?: (typed: string) => string | null;
  /**
   * The root to add for a typed folder outside every mount (a network share
   * not open yet), or null to refuse it as outside.
   */
  rootFor?: (path: string) => string | null;
}

/** What a browser's owner can ask of it (see `controller`). */
export interface BrowserController {
  /** Show `folder`, with `select` (a path inside it) selected. */
  show: (folder: string, select?: string | null) => void;
}

const NO_MOUNTS: string[] = [];

/** Remembered settings' key for the no-`workerId` (selected-worker) case. */
const SELECTED_WORKER_KEY = "";

const DEFAULT_SIZE: WindowSize = { width: 900, height: 600 };
/** The window can't be dragged smaller than this: below it the panes stop making sense. */
const MIN_SIZE: WindowSize = { width: 600, height: 400 };
const SIDEBAR = { default: 196, min: 140, max: 340 };
const INSPECTOR = { default: 360, min: 264, max: 600 };
/** The least room the listing keeps beside the sidebar. */
const MIN_CONTENT = 300;
/**
 * The least room the browser itself keeps (sidebar, listing and the toolbar
 * over them, which doesn't fold): the details pane narrows, then hides,
 * rather than take more.
 */
const MIN_MAIN = 600;

/** Last browsed folder per worker key, for this session — a wizard for one worker shouldn't resume another's position. */
const lastBrowsedPaths = new Map<string, string>();

const KIND_ICONS: Record<FileKind, LucideIcon> = {
  folder: Folder,
  labels: File,
  video: FileVideoCamera,
  image: FileImage,
  config: FileCog,
  model: BrainCircuit,
  archive: FileArchive,
  text: FileText,
  other: File,
};

interface Listing {
  entries: FileEntry[];
  loading: boolean;
  error: string | null;
  /** More entries left on the worker — loaded a batch at a time (`BATCH`). */
  hasMore: boolean;
}

/**
 * List view's columns, by the room the listing has (a container query, so it
 * follows the panes and not the screen): Name and Size always; the date once
 * there is room for it; the kind last.
 */
const LIST_GRID =
  "grid grid-cols-[minmax(0,1fr)_4.75rem] @[32rem]:grid-cols-[minmax(0,1fr)_10rem_4.75rem] @[46rem]:grid-cols-[minmax(0,1fr)_10rem_4.75rem_6.5rem]";
const LIST_DATE = "hidden @[32rem]:block";
const LIST_KIND = "hidden @[46rem]:block";

/** Entries fetched per batch; big folders load more on scroll. */
const BATCH = 100;
const DEFAULT_COLUMN_WIDTH = 224;

function KindIcon({ entry, className }: { entry: Pick<FileEntry, "name" | "isDir">; className?: string }) {
  const kind = fileKind(entry);
  const Icon = KIND_ICONS[kind];
  return (
    <Icon
      className={cn(
        "shrink-0",
        kind === "folder" ? "text-primary fill-primary/20" : kind === "labels" ? "text-primary" : "text-muted-foreground",
        className,
      )}
    />
  );
}

export function RemoteFileBrowser({
  open,
  onClose,
  onSelect,
  mounts: mountsProp = NO_MOUNTS,
  mountLabels,
  mode = "directory",
  fileFilter,
  workerId,
  source,
  initialPath: initialPathProp,
  title,
  banner,
  preselectName,
  entryBadge,
  confirmLabel,
  controller,
  onFolder,
  footerExtra,
  footerNote,
  sidebarTop,
  places,
  inspector,
  onSelection,
  defaultSize,
}: RemoteFileBrowserProps) {
  const browseRemoteDir = useConnectStore((s) => s.browseRemoteDir);
  const browseRemoteDirOn = useConnectStore((s) => s.browseRemoteDirOn);
  const workerKey = source?.key ?? workerId ?? SELECTED_WORKER_KEY;

  // The given mounts, plus any share a typed folder opened (`source.rootFor`).
  const [addedMounts, setAddedMounts] = useState<string[]>([]);
  const mounts = useMemo(
    () => (addedMounts.length === 0 ? mountsProp : [...mountsProp, ...addedMounts.filter((m) => !mountsProp.includes(m))]),
    [mountsProp, addedMounts],
  );

  const view = useRemoteBrowserStore((s) => s.view);
  const sort = useRemoteBrowserStore((s) => s.sort);
  // A browser with a source of its own (the Locate window) keeps its own size.
  const savedSize = useRemoteBrowserStore((s) => (source ? (s.sizes[source.key] ?? null) : s.size));
  const savedSidebarWidth = useRemoteBrowserStore((s) => s.sidebarWidth);
  const savedInspectorWidth = useRemoteBrowserStore((s) => s.inspectorWidth);
  const inspectorOpen = useRemoteBrowserStore((s) => s.inspectorOpen);
  // While a drag is under way: the size it has reached, not yet remembered.
  const [liveSize, setLiveSize] = useState<WindowSize | null>(null);
  const [liveSidebar, setLiveSidebar] = useState<number | null>(null);
  const [liveInspector, setLiveInspector] = useState<number | null>(null);
  const favorites = useRemoteBrowserStore((s) => s.favorites[workerKey]);
  const recents = useRemoteBrowserStore((s) => s.recents[workerKey]);
  const {
    setView,
    setSort,
    setSize,
    setSizeFor,
    setColumnWidth,
    setSidebarWidth,
    setInspectorWidth,
    setInspectorOpen,
    toggleFavorite,
    removeFavorite,
    addRecent,
  } = useRemoteBrowserStore.getState();

  const exts = mode === "file" ? normalizeFilter(fileFilter) : null;
  const pickable = (e: FileEntry) => {
    if (mode === "browse") return true;
    if (e.isDir) return true; // folders open; in directory mode they're also the pick
    return mode === "file" && matchesFilter(e, exts);
  };

  // Start where this worker was last browsed (if still inside a mount), else
  // the first mount. With no mounts there's nothing to browse.
  const initialPath = (): string | null => {
    if (initialPathProp && (mounts.length === 0 || mountRootFor(initialPathProp, mounts) !== null)) {
      return initialPathProp;
    }
    const remembered = lastBrowsedPaths.get(workerKey);
    if (remembered && (mounts.length === 0 || mountRootFor(remembered, mounts) !== null)) return remembered;
    return mounts[0] ?? null;
  };

  const [currentPath, setCurrentPath] = useState<string | null>(null);
  const [back, setBack] = useState<string[]>([]);
  const [forward, setForward] = useState<string[]>([]);
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [goto, setGoto] = useState<string | null>(null);
  const [gotoError, setGotoError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const loadingPaths = useRef(new Set<string>());
  const listingsRef = useRef(listings);
  listingsRef.current = listings;

  // Fresh state on every open.
  useEffect(() => {
    if (!open) return;
    setCurrentPath(initialPath());
    setBack([]);
    setForward([]);
    setListings({});
    loadingPaths.current.clear();
    setSelected(null);
    setQuery("");
    setGoto(null);
    setGotoError(null);
    setNotice(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Fetches the next batch of `path` (the first, if nothing's loaded yet).
  const load = useCallback(
    (path: string) => {
      if (loadingPaths.current.has(path)) return;
      loadingPaths.current.add(path);
      const prev = listingsRef.current[path];
      const offset = prev?.entries.length ?? 0;
      setListings((l) => ({
        ...l,
        [path]: { entries: l[path]?.entries ?? [], loading: true, error: null, hasMore: l[path]?.hasMore ?? true },
      }));
      void (async () => {
        try {
          const batch = source
            ? await source.list(path, offset, BATCH)
            : workerId
              ? await browseRemoteDirOn(workerId, path, offset, BATCH)
              : await browseRemoteDir(path, offset, BATCH);
          setListings((l) => ({
            ...l,
            [path]: { entries: [...(l[path]?.entries ?? []), ...batch], loading: false, error: null, hasMore: batch.length >= BATCH },
          }));
        } catch (err) {
          setListings((l) => ({
            ...l,
            [path]: {
              entries: [],
              loading: false,
              error: err instanceof Error ? err.message : "Couldn't open this folder",
              hasMore: false,
            },
          }));
        } finally {
          loadingPaths.current.delete(path);
        }
      })();
    },
    [source, workerId, browseRemoteDir, browseRemoteDirOn],
  );

  // Columns view shows every folder from the mount root down; the others
  // only the current one.
  const trail = useMemo(() => (currentPath ? pathTrail(currentPath, mounts) : []), [currentPath, mounts]);
  const visibleFolders = view === "columns" ? trail : currentPath ? [currentPath] : [];
  useEffect(() => {
    if (!open) return;
    for (const p of visibleFolders) if (!listings[p]) load(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, visibleFolders.join("\n")]);

  // Batches arrive in the worker's own order (folders first, A→Z), so the
  // default sort is right on a partial folder. Any other sort, or a search,
  // needs the whole folder, so keep loading it in the background.
  const needsWholeFolder = query.trim() !== "" || sort.key !== "name" || sort.dir !== "asc" || !sort.foldersFirst;
  const currentListing = currentPath ? listings[currentPath] : undefined;
  useEffect(() => {
    if (open && needsWholeFolder && currentPath && currentListing?.hasMore && !currentListing.loading && !currentListing.error) {
      load(currentPath);
    }
  }, [open, needsWholeFolder, currentPath, currentListing, load]);

  // A folder that can't be opened (deleted, renamed, or a stale Recent /
  // remembered path / typed path) falls back to its nearest openable parent.
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const broken = visibleFolders.find((p) => listings[p]?.error);
    if (!broken || mountRootFor(broken, mounts) === broken) return;
    // Keep the first (deepest) folder's name when the fallback walks up more than one level.
    setNotice((n) => n ?? `“${baseName(broken)}” couldn’t be opened — showing the nearest folder that could.`);
    setCurrentPath(parentPath(broken));
    setSelected(null);
    lastBrowsedPaths.set(workerKey, parentPath(broken));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, listings, visibleFolders.join("\n")]);

  // Tell the owner which folder is showing.
  const onFolderRef = useRef(onFolder);
  onFolderRef.current = onFolder;
  useEffect(() => {
    if (open && currentPath) onFolderRef.current?.(currentPath);
  }, [open, currentPath]);

  // Tell the owner what is selected (once its folder's listing knows the entry).
  const onSelectionRef = useRef(onSelection);
  onSelectionRef.current = onSelection;
  const selectedKnown = selected
    ? listings[parentPath(selected)]?.entries.some((e) => e.name === baseName(selected)) === true
    : false;
  useEffect(() => {
    if (!open) return;
    const entry = selected
      ? listingsRef.current[parentPath(selected)]?.entries.find((e) => e.name === baseName(selected))
      : undefined;
    onSelectionRef.current?.({ selected: selected && entry ? { path: selected, entry } : null, folder: currentPath });
  }, [open, selected, selectedKnown, currentPath]);

  // The file being looked for is in this folder: select it, unless the user
  // (or the owner) has selected something already.
  useEffect(() => {
    if (!open || !preselectName || !currentPath || selected) return;
    const wanted = preselectName.toLowerCase();
    const hit = currentListing?.entries.find((e) => !e.isDir && e.name.toLowerCase() === wanted);
    if (hit) setSelected(joinPath(currentPath, hit.name));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, preselectName, currentPath, currentListing]);

  const columnWidth = useRemoteBrowserStore((s) => s.columnWidth) ?? DEFAULT_COLUMN_WIDTH;
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});

  const lastOpened = useMemo(
    () => Object.fromEntries((recents ?? []).map((r) => [r.path, r.openedAt])),
    [recents],
  );
  const sortedIn = (dir: string, entries: FileEntry[]) => sortEntries(entries, sort, { dir, lastOpened });

  if (!open) return null;

  const navigateTo = (
    path: string,
    opts: { select?: string | null; history?: boolean; /** A mount added in the same step. */ root?: string } = {},
  ) => {
    const known = opts.root ? [...mounts, opts.root] : mounts;
    if (known.length > 0 && mountRootFor(path, known) === null) return;
    if (path === currentPath) {
      setSelected(opts.select ?? null);
      return;
    }
    if (opts.history !== false && currentPath) {
      setBack((b) => [...b, currentPath]);
      setForward([]);
    }
    setCurrentPath(path);
    setSelected(opts.select ?? null);
    setQuery("");
    setNotice(null);
    // Re-list a folder that failed before, in case it's back.
    setListings((l) => {
      if (!l[path]?.error) return l;
      const next = { ...l };
      delete next[path];
      return next;
    });
    lastBrowsedPaths.set(workerKey, path);
  };

  if (controller) {
    controller.current = {
      show: (folder, select) => {
        // A folder on a share that isn't listed yet opens it, as a typed one does.
        let root: string | undefined;
        if (mounts.length > 0 && mountRootFor(folder, mounts) === null) {
          root = source?.rootFor?.(folder) ?? undefined;
          if (root === undefined) return;
          const added = root;
          setAddedMounts((m) => (m.includes(added) ? m : [...m, added]));
        }
        navigateTo(folder, { select: select ?? null, root });
      },
    };
  }

  const goBack = () => {
    const prev = back[back.length - 1];
    if (!prev || !currentPath) return;
    setBack((b) => b.slice(0, -1));
    setForward((f) => [currentPath, ...f]);
    navigateTo(prev, { history: false });
  };
  const goForward = () => {
    const next = forward[0];
    if (!next || !currentPath) return;
    setForward((f) => f.slice(1));
    setBack((b) => [...b, currentPath]);
    navigateTo(next, { history: false });
  };
  const atRoot = !currentPath || mountRootFor(currentPath, mounts) === currentPath;
  const goUp = () => {
    if (currentPath && !atRoot) navigateTo(parentPath(currentPath), { select: currentPath });
  };

  const current = currentPath ? listings[currentPath] : undefined;
  const currentEntries = currentPath && current ? sortedIn(currentPath, current.entries).filter((e) => matchesSearch(e, query)) : [];
  const entryAt = (path: string | null) => {
    if (!path) return undefined;
    return listings[parentPath(path)]?.entries.find((e) => e.name === baseName(path));
  };
  const selectedEntry = entryAt(selected);

  // What Open/Choose would return.
  const pickPath = (() => {
    if (mode === "browse") return null;
    if (mode === "directory") return selectedEntry?.isDir ? selected : currentPath;
    return selectedEntry && !selectedEntry.isDir && pickable(selectedEntry) ? selected : null;
  })();

  const confirm = (path = pickPath) => {
    if (!path || mode === "browse") return;
    addRecent(workerKey, path, mode === "directory");
    onSelect?.(path);
    onClose();
  };

  const activate = (dir: string, entry: FileEntry) => {
    const path = joinPath(dir, entry.name);
    if (entry.isDir) navigateTo(path);
    else if (pickable(entry) && mode === "file") confirm(path);
  };

  const clickEntry = (dir: string, entry: FileEntry) => {
    if (!pickable(entry)) return;
    const path = joinPath(dir, entry.name);
    // Columns view: a folder opens as the next column right away, like Finder.
    if (view === "columns" && entry.isDir) navigateTo(path, { select: path });
    else if (view === "columns" && dir !== currentPath) navigateTo(dir, { select: path });
    else setSelected(path);
  };

  const openRecent = (r: RecentItem) => {
    if (r.isDir) navigateTo(r.path);
    else navigateTo(parentPath(r.path), { select: r.path });
  };

  const submitGoto = () => {
    const raw = (goto ?? "").trim();
    if (!raw) return setGoto(null);
    const parsed = source?.parsePath ? source.parsePath(raw) : raw;
    const path = parsed === null ? null : parsed.length > 1 ? parsed.replace(/\/+$/, "") : parsed;
    const outside = () =>
      setGotoError(source?.outsideMountsText ?? "That folder isn't inside one of this worker's shared folders.");
    if (path === null) return outside();
    let root: string | undefined;
    if (mounts.length > 0 && mountRootFor(path, mounts) === null) {
      root = source?.rootFor?.(path) ?? undefined;
      if (root === undefined) return outside();
      const added = root;
      setAddedMounts((m) => (m.includes(added) ? m : [...m, added]));
    }
    setGoto(null);
    setGotoError(null);
    navigateTo(path, { root });
  };

  const shownPath = (path: string) => (path && source?.formatPath ? source.formatPath(path) : path);
  // A share (`//nas/share`) in the OS's spelling; a drive stays `C:`.
  const rootLabel = (root: string) => mountLabels?.[root] ?? (root.startsWith("//") ? shownPath(root) : root);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const typing = target.tagName === "INPUT";
    // A focused control outside the listing (Cancel, a toolbar button, the
    // owner's banner) does its own thing on Enter: it must not open the pick.
    const onControl = !!target.closest("button, a, select, textarea, [role=button]") && !contentRef.current?.contains(target);
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      searchRef.current?.focus();
    } else if (mod && e.shiftKey && e.key.toLowerCase() === "g") {
      e.preventDefault();
      setGoto(shownPath(currentPath ?? ""));
    } else if (mod && e.key === "ArrowUp") {
      e.preventDefault();
      goUp();
    } else if (mod && e.key === "[") {
      e.preventDefault();
      goBack();
    } else if (mod && e.key === "]") {
      e.preventDefault();
      goForward();
    } else if (!typing && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      if (!currentPath) return;
      const items = currentEntries.filter(pickable);
      if (items.length === 0) return;
      e.preventDefault();
      if (view === "columns" && e.key === "ArrowLeft") return goUp();
      if (view === "columns" && e.key === "ArrowRight") {
        if (selectedEntry?.isDir && selected) navigateTo(selected);
        return;
      }
      const cols = view === "icons" ? Math.max(1, Math.floor((contentRef.current?.clientWidth ?? 600) / 112)) : 1;
      const step = { ArrowDown: cols, ArrowUp: -cols, ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (view === "list" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
      const i = items.findIndex((x) => joinPath(currentPath, x.name) === selected);
      const next = items[Math.min(items.length - 1, Math.max(0, i < 0 ? 0 : i + step))];
      if (view === "columns" && next.isDir) navigateTo(currentPath, { select: joinPath(currentPath, next.name) });
      else setSelected(joinPath(currentPath, next.name));
    } else if (!typing && !onControl && e.key === "Enter" && currentPath) {
      e.preventDefault();
      if (selectedEntry?.isDir && selected) navigateTo(selected);
      else confirm();
    }
  };

  const isFavorite = !!currentPath && (favorites ?? []).includes(currentPath);
  const size = liveSize ?? savedSize ?? defaultSize ?? DEFAULT_SIZE;
  const noMounts = mounts.length === 0;
  const sidebarWidth = liveSidebar ?? savedSidebarWidth ?? SIDEBAR.default;
  // The inspector never takes the browser below its minimum: it narrows, then hides.
  const inspectorRoom = size.width - Math.max(MIN_MAIN, sidebarWidth + MIN_CONTENT);
  const inspectorWidth = Math.min(liveInspector ?? savedInspectorWidth ?? INSPECTOR.default, inspectorRoom);
  const showInspector = !!inspector && inspectorOpen && !noMounts && inspectorWidth >= INSPECTOR.min;
  const mainWidth = size.width - (showInspector ? inspectorWidth : 0);
  const selection: BrowserSelection = {
    selected: selected && selectedEntry ? { path: selected, entry: selectedEntry } : null,
    folder: currentPath,
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        onKeyDown={onKeyDown}
        // Start in the listing, where the arrow keys and Enter act, not on
        // whichever button comes first.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          contentRef.current?.focus();
        }}
        // Fixed size whatever the folder holds; resizable from any edge or
        // corner, and the size is remembered. inset-0 + m-auto centers it
        // without the default translate, so an edge tracks the pointer.
        style={{ width: size.width, height: size.height }}
        className="inset-0 m-auto translate-x-0 translate-y-0 max-w-[96vw] sm:max-w-[96vw] max-h-[92vh] overflow-hidden p-0 gap-0 flex flex-col"
      >
        <ResizeHandles
          size={size}
          min={MIN_SIZE}
          onResize={setLiveSize}
          onDone={(next) => {
            setLiveSize(null);
            const fitted = clampWindowSize(next, MIN_SIZE, { width: window.innerWidth, height: window.innerHeight });
            if (source) setSizeFor(source.key, fitted);
            else setSize(fitted);
          }}
        />
        <DialogTitle className="sr-only">{title ?? "Browse Worker Files"}</DialogTitle>
        <DialogDescription className="sr-only">
          {source
            ? "Choose a file or folder on this computer"
            : mode === "browse"
              ? "Files on this worker"
              : "Choose a file or folder on the worker"}
        </DialogDescription>
        {/* The browser, and beside it (for the window's whole height) the details pane. */}
        <div className="flex flex-1 min-h-0">
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {banner}

        {/* Toolbar */}
        <div className="flex items-center gap-2 px-3 py-2 border-b border-border shrink-0">
          <Button variant="ghost" size="icon-xs" aria-label="Back" disabled={back.length === 0} onClick={goBack}>
            <ChevronLeft />
          </Button>
          <Button variant="ghost" size="icon-xs" aria-label="Forward" disabled={forward.length === 0} onClick={goForward}>
            <ChevronRight />
          </Button>

          {/* In a narrow window the search field gives way before the path does. */}
          <div className="flex-1 min-w-[12rem]">
            {goto !== null ? (
              <div className="relative">
                <input
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  aria-label="Go to folder"
                  value={goto}
                  onChange={(e) => {
                    setGoto(e.target.value);
                    setGotoError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submitGoto();
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setGoto(null);
                      setGotoError(null);
                    }
                  }}
                  onBlur={() => !gotoError && setGoto(null)}
                  placeholder={source?.gotoPlaceholder ?? "/path/on/worker"}
                  className="w-full h-7 rounded-md border border-ring bg-background px-2 text-xs outline-none"
                />
                {gotoError && (
                  <p className="absolute left-0 top-8 z-10 rounded border border-red-500/30 bg-popover px-2 py-1 text-[11px] text-red-400 shadow">
                    {gotoError}
                  </p>
                )}
              </div>
            ) : (
              <Breadcrumbs
                trail={trail}
                label={(p, i) => (i === 0 ? rootLabel(p) : baseName(p))}
                fullPath={shownPath}
                onGo={(p) => navigateTo(p)}
                onEdit={() => setGoto(shownPath(currentPath ?? ""))}
              />
            )}
          </div>

          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={isFavorite ? "Remove from Favorites" : "Add to Favorites"}
            title={isFavorite ? "Remove from Favorites" : "Add to Favorites"}
            disabled={!currentPath}
            onClick={() => currentPath && toggleFavorite(workerKey, currentPath)}
          >
            <Star className={cn(isFavorite && "fill-yellow-400 text-yellow-400")} />
          </Button>

          <div className="flex items-center rounded-md border border-border p-0.5" role="group" aria-label="View">
            {(
              [
                ["icons", LayoutGrid, "as Icons"],
                ["list", List, "as List"],
                ["columns", Columns3, "as Columns"],
              ] as [BrowserView, LucideIcon, string][]
            ).map(([v, Icon, label]) => (
              <button
                key={v}
                type="button"
                aria-label={`View ${label}`}
                aria-pressed={view === v}
                title={`View ${label}`}
                onClick={() => setView(v)}
                className={cn(
                  "h-6 w-7 inline-flex items-center justify-center rounded-sm",
                  view === v ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            ))}
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-xs" aria-label="Sort by" title="Sort by">
                <ArrowUpDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[11rem]">
              {(Object.keys(SORT_LABELS) as SortKey[]).map((key) => (
                <DropdownMenuItem key={key} onSelect={() => setSort({ ...sort, key })} className="text-xs">
                  <Check className={cn("h-3.5 w-3.5", sort.key !== key && "invisible")} />
                  {SORT_LABELS[key]}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setSort({ ...sort, dir: "asc" })} className="text-xs">
                <Check className={cn("h-3.5 w-3.5", sort.dir !== "asc" && "invisible")} />
                Ascending
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setSort({ ...sort, dir: "desc" })} className="text-xs">
                <Check className={cn("h-3.5 w-3.5", sort.dir !== "desc" && "invisible")} />
                Descending
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem
                checked={sort.foldersFirst}
                onCheckedChange={(c) => setSort({ ...sort, foldersFirst: c === true })}
                className="text-xs"
              >
                Keep folders on top
              </DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <div className="relative w-36 min-w-[6rem] shrink">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              ref={searchRef}
              aria-label="Search this folder"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && query) {
                  e.stopPropagation();
                  setQuery("");
                }
              }}
              placeholder="Search this folder"
              className="w-full h-7 rounded-md border border-border bg-background pl-7 pr-6 text-xs outline-none focus:border-ring"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                onClick={() => setQuery("")}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {inspector && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={inspectorOpen ? "Hide the details pane" : "Show the details pane"}
              aria-pressed={inspectorOpen}
              title={
                inspectorOpen
                  ? showInspector
                    ? "Hide the details pane"
                    : "The window is too narrow for the details pane"
                  : "Show the details pane"
              }
              className={cn(showInspector && "bg-accent text-foreground")}
              onClick={() => setInspectorOpen(!inspectorOpen)}
            >
              <PanelRight />
            </Button>
          )}
        </div>

        <div className="flex flex-1 min-h-0">
          {/* Sidebar */}
          <nav
            className="shrink-0 overflow-y-auto bg-muted/20 px-2 py-3 text-xs space-y-4"
            style={{ width: sidebarWidth }}
            aria-label="Sidebar"
          >
            {sidebarTop}
            {(favorites ?? []).length > 0 && (
              <SidebarSection title="Favorites">
                {(favorites ?? []).map((p) => (
                  <SidebarItem
                    key={p}
                    icon={<Star className="h-3.5 w-3.5 text-yellow-400" />}
                    label={baseName(p)}
                    title={p}
                    active={currentPath === p}
                    onClick={() => navigateTo(p)}
                    onRemove={() => removeFavorite(workerKey, p)}
                  />
                ))}
              </SidebarSection>
            )}
            {(recents ?? []).length > 0 && (
              <SidebarSection title="Recents">
                {(recents ?? []).map((r) => (
                  <SidebarItem
                    key={r.path}
                    icon={r.isDir ? <Clock className="h-3.5 w-3.5 text-muted-foreground" /> : <KindIcon entry={{ name: r.path, isDir: false }} className="h-3.5 w-3.5" />}
                    label={baseName(r.path)}
                    title={r.path}
                    active={r.isDir ? currentPath === r.path : selected === r.path}
                    onClick={() => openRecent(r)}
                  />
                ))}
              </SidebarSection>
            )}
            {(places ?? []).length > 0 && (
              <SidebarSection title="Places">
                {(places ?? []).map((pl) => (
                  <SidebarItem
                    key={pl.path}
                    icon={<Folder className="h-3.5 w-3.5 text-primary fill-primary/20" />}
                    label={pl.label}
                    title={shownPath(pl.path)}
                    active={currentPath === pl.path}
                    onClick={() => navigateTo(pl.path)}
                  />
                ))}
              </SidebarSection>
            )}
            <SidebarSection title="Locations">
              {noMounts && <p className="px-2 text-muted-foreground">No shared folders</p>}
              {mounts.map((m) => (
                <SidebarItem
                  key={m}
                  icon={<HardDrive className="h-3.5 w-3.5 text-muted-foreground" />}
                  label={rootLabel(m)}
                  title={m}
                  active={!!currentPath && mountRootFor(currentPath, mounts) === m.replace(/\/+$/, "") && currentPath === m}
                  onClick={() => navigateTo(m)}
                />
              ))}
            </SidebarSection>
          </nav>
          <PaneSplitter
            side="left"
            label="Resize the sidebar"
            width={sidebarWidth}
            min={SIDEBAR.min}
            max={Math.min(SIDEBAR.max, mainWidth - MIN_CONTENT)}
            onResize={setLiveSidebar}
            onDone={(w) => {
              setLiveSidebar(null);
              setSidebarWidth(w);
            }}
          />

          {/* Content */}
          {/* Focusable so the keys work as the window opens; it shows no ring of its own (the selected row is the cue). */}
          <div ref={contentRef} tabIndex={-1} style={{ outline: "none" }} className="@container flex-1 min-w-0 flex flex-col">
            {notice && (
              <div className="flex items-center gap-2 border-b border-border bg-yellow-500/10 px-3 py-1.5 text-[11px] text-yellow-200">
                <span className="flex-1">{notice}</span>
                <button type="button" aria-label="Dismiss" onClick={() => setNotice(null)} className="text-muted-foreground hover:text-foreground">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {noMounts ? (
              <EmptyState>
                {source?.noMountsText ?? (
                  <>This worker isn&apos;t sharing any folders. On the worker, run sleap-connect add-folder &lt;folder&gt; to browse.</>
                )}
              </EmptyState>
            ) : view === "columns" ? (
              <div className="flex flex-1 min-h-0 overflow-x-auto">
                {trail.map((dir, i) => {
                  const listing = listings[dir];
                  const isLast = i === trail.length - 1;
                  const entries = listing ? sortedIn(dir, listing.entries).filter((e) => !isLast || matchesSearch(e, query)) : [];
                  const openChild = trail[i + 1];
                  return (
                    <div
                      key={dir}
                      className="relative shrink-0 border-r border-border overflow-y-auto py-1"
                      style={{ width: columnWidths[dir] ?? columnWidth }}
                      aria-label={baseName(dir)}
                    >
                      <ColumnResizer
                        width={columnWidths[dir] ?? columnWidth}
                        onResize={(w) => setColumnWidths((c) => ({ ...c, [dir]: w }))}
                        onDone={(w) => {
                          // Pin the other open columns at their current width before the
                          // dragged width becomes the default for columns opened later.
                          setColumnWidths((c) => ({
                            ...Object.fromEntries(trail.map((d) => [d, c[d] ?? columnWidth])),
                            ...c,
                            [dir]: w,
                          }));
                          setColumnWidth(w);
                        }}
                      />
                      <FolderBody listing={listing} empty={entries.length === 0} query={isLast ? query : ""} onMore={() => load(dir)}>
                        {entries.map((e) => {
                          const path = joinPath(dir, e.name);
                          return (
                            <EntryRow
                              key={e.name}
                              entry={e}
                              enabled={pickable(e)}
                              badge={entryBadge?.(e) ?? null}
                              selected={path === selected || path === openChild}
                              dimSelected={path === openChild && path !== selected}
                              onClick={() => clickEntry(dir, e)}
                              onDoubleClick={() => activate(dir, e)}
                              trailing={e.isDir ? <ChevronRight className="h-3 w-3 text-muted-foreground" /> : null}
                            />
                          );
                        })}
                      </FolderBody>
                    </div>
                  );
                })}
                {!showInspector && selectedEntry && !selectedEntry.isDir && selected && (
                  <div className="w-64 shrink-0 p-4 flex flex-col items-center gap-2 text-center text-xs">
                    <KindIcon entry={selectedEntry} className="h-16 w-16 mt-4" />
                    <p className="font-medium break-all">{selectedEntry.name}</p>
                    <p className="text-muted-foreground">
                      {KIND_LABELS[fileKind(selectedEntry)]}
                      {selectedEntry.size != null && ` · ${formatSize(selectedEntry.size)}`}
                    </p>
                    <p className="text-muted-foreground">Modified {formatModified(selectedEntry.modified)}</p>
                  </div>
                )}
              </div>
            ) : view === "icons" ? (
              <div className="flex-1 overflow-y-auto p-3">
                <FolderBody listing={current} empty={currentEntries.length === 0} query={query} onMore={() => currentPath && load(currentPath)}>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(104px,1fr))] gap-2">
                    {currentEntries.map((e) => {
                      const path = joinPath(currentPath!, e.name);
                      const enabled = pickable(e);
                      const badge = entryBadge?.(e) ?? null;
                      return (
                        <button
                          key={e.name}
                          type="button"
                          title={e.name}
                          aria-disabled={!enabled}
                          onClick={() => clickEntry(currentPath!, e)}
                          onDoubleClick={() => activate(currentPath!, e)}
                          className={cn(
                            "flex flex-col items-center gap-1 rounded-md p-2 text-[11px] outline-none",
                            !enabled && "opacity-40 cursor-default",
                            path === selected ? "bg-primary/15 ring-1 ring-primary/40" : enabled && "hover:bg-accent/50",
                          )}
                        >
                          <KindIcon entry={e} className="h-10 w-10" />
                          <MiddleTruncate text={e.name} className="max-w-full justify-center leading-tight" />
                          {badge && (
                            <span className="rounded-sm bg-emerald-500/15 px-1.5 py-px text-[10px] font-medium text-emerald-400">
                              {badge}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </FolderBody>
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto">
                <div className={cn("sticky top-0 z-[1] gap-3 border-b border-border bg-background px-4 py-1.5 text-[11px] text-muted-foreground", LIST_GRID)}>
                  {(
                    [
                      ["name", "Name", ""],
                      ["modified", "Date Modified", LIST_DATE],
                      ["size", "Size", ""],
                      ["kind", "Kind", LIST_KIND],
                    ] as [SortKey, string, string][]
                  ).map(([key, label, when]) => (
                    <button
                      key={key}
                      type="button"
                      className={cn("truncate text-left hover:text-foreground", when, sort.key === key && "text-foreground font-medium")}
                      onClick={() =>
                        setSort(sort.key === key ? { ...sort, dir: sort.dir === "asc" ? "desc" : "asc" } : { ...sort, key, dir: "asc" })
                      }
                    >
                      {label}
                      {sort.key === key && (sort.dir === "asc" ? " ▲" : " ▼")}
                    </button>
                  ))}
                </div>
                <FolderBody listing={current} empty={currentEntries.length === 0} query={query} onMore={() => currentPath && load(currentPath)}>
                  <div className="px-2 py-1.5">
                    {currentEntries.map((e) => {
                      const path = joinPath(currentPath!, e.name);
                      return (
                        <EntryRow
                          key={e.name}
                          entry={e}
                          enabled={pickable(e)}
                          badge={entryBadge?.(e) ?? null}
                          selected={path === selected}
                          onClick={() => clickEntry(currentPath!, e)}
                          onDoubleClick={() => activate(currentPath!, e)}
                          columns={
                            <>
                              <span className={cn("text-muted-foreground truncate", LIST_DATE)}>{formatModified(e.modified)}</span>
                              <span className="text-muted-foreground truncate">{e.isDir ? "—" : e.size != null ? formatSize(e.size) : ""}</span>
                              <span className={cn("text-muted-foreground truncate", LIST_KIND)}>{KIND_LABELS[fileKind(e)]}</span>
                            </>
                          }
                        />
                      );
                    })}
                  </div>
                </FolderBody>
              </div>
            )}
          </div>

        </div>
          </div>

          {showInspector && (
            <>
              <PaneSplitter
                side="right"
                label="Resize the details pane"
                width={inspectorWidth}
                min={INSPECTOR.min}
                max={Math.min(INSPECTOR.max, inspectorRoom)}
                onResize={setLiveInspector}
                onDone={(w) => {
                  setLiveInspector(null);
                  setInspectorWidth(w);
                }}
              />
              <aside
                className="shrink-0 overflow-y-auto bg-muted/10 text-xs"
                style={{ width: inspectorWidth }}
                aria-label="Details"
              >
                {inspector(selection)}
              </aside>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center gap-3 px-4 py-2.5 border-t border-border shrink-0 text-[11px]">
          <div className="min-w-0 flex-1">
            <StartTruncate
              text={shownPath(selected ?? currentPath ?? "")}
              className="select-text"
            />
            {footerNote !== undefined ? (
              footerNote && <p className="truncate text-muted-foreground">{footerNote}</p>
            ) : (
              exts && (
                <p className="text-muted-foreground truncate">
                  {source?.filterHint ?? `Shows ${filterLabel(exts)}`}
                </p>
              )
            )}
          </div>
          {mode === "browse" ? (
            <Button size="sm" onClick={onClose}>
              Close
            </Button>
          ) : (
            <>
              {footerExtra}
              <Button variant="outline" size="sm" onClick={onClose}>
                Cancel
              </Button>
              <Button size="sm" onClick={() => confirm()} disabled={!pickPath}>
                {mode === "directory" ? "Choose Folder" : (confirmLabel ?? "Open")}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A titled group in the browser's sidebar. Exported for an owner's `sidebarTop`. */
export function SidebarSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <p className="px-2 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{title}</p>
      <div className="space-y-px">{children}</div>
    </div>
  );
}

/** One row of a {@link SidebarSection}: an icon, a name, and (on hover) a way to take it off the list. */
export function SidebarItem({
  icon,
  label,
  title,
  active,
  onClick,
  onRemove,
  removeLabel,
}: {
  icon: ReactNode;
  label: string;
  title: string;
  active: boolean;
  onClick: () => void;
  onRemove?: () => void;
  /** What the remove button says it does (default: remove from Favorites). */
  removeLabel?: string;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      className={cn(
        "group flex items-center gap-2 rounded-md px-2 py-1.5 cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-ring",
        active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
      )}
      title={title}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        onClick();
      }}
    >
      {icon}
      <MiddleTruncate text={label} className="flex-1" />
      {onRemove && (
        <button
          type="button"
          aria-label={removeLabel ?? `Remove ${label} from Favorites`}
          title={removeLabel}
          className="invisible group-hover:visible group-focus-within:visible text-muted-foreground hover:text-foreground"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}

function EntryRow({
  entry,
  enabled,
  selected,
  dimSelected,
  onClick,
  onDoubleClick,
  columns,
  trailing,
  badge,
}: {
  entry: FileEntry;
  enabled: boolean;
  selected: boolean;
  /** A short note after the name ("Same name"). */
  badge?: string | null;
  /** Columns view: the open folder in a non-active column. */
  dimSelected?: boolean;
  onClick: () => void;
  onDoubleClick: () => void;
  columns?: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <div
      role="option"
      aria-selected={selected}
      aria-disabled={!enabled}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      className={cn(
        "items-center rounded-md px-2 py-1.5 text-xs",
        columns ? cn("gap-3", LIST_GRID) : "flex gap-2",
        !enabled ? "opacity-40 cursor-default" : "cursor-pointer",
        selected ? (dimSelected ? "bg-accent" : "bg-primary/15 text-foreground") : enabled && "hover:bg-accent/50",
      )}
    >
      <span className="flex items-center gap-2 min-w-0 flex-1">
        <KindIcon entry={entry} className="h-4 w-4" />
        <MiddleTruncate text={entry.name} />
        {badge && (
          <>
            {/* In a narrow listing the name matters more: the note shrinks to a dot. */}
            <span className="hidden shrink-0 rounded-sm bg-emerald-500/15 px-1.5 py-px text-[10px] font-medium text-emerald-400 @[30rem]:inline-block">
              {badge}
            </span>
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400 @[30rem]:hidden"
              role="img"
              aria-label={badge}
              title={badge}
            />
          </>
        )}
      </span>
      {columns}
      {trailing}
    </div>
  );
}

function FolderBody({
  listing,
  empty,
  query,
  onMore,
  children,
}: {
  listing: Listing | undefined;
  empty: boolean;
  query: string;
  /** Load the next batch — fired when the end of the list scrolls into view. */
  onMore: () => void;
  children: ReactNode;
}) {
  if (!listing || (listing.loading && listing.entries.length === 0)) {
    return (
      <EmptyState>
        <Loader2 className="h-4 w-4 animate-spin" /> Loading…
      </EmptyState>
    );
  }
  if (listing.error) {
    return (
      <div className="m-3 rounded-md border border-red-500/20 bg-red-500/8 p-2 text-[11px] text-red-400 select-text">{listing.error}</div>
    );
  }
  if (empty && !listing.hasMore) {
    return <EmptyState>{query.trim() ? `No items match “${query.trim()}”` : "This folder is empty"}</EmptyState>;
  }
  return (
    <>
      {children}
      {listing.hasMore && <LoadMore count={listing.entries.length} loading={listing.loading} onVisible={onMore} />}
    </>
  );
}

/** The end-of-list marker: asks for the next batch as soon as it scrolls into view. */
function LoadMore({ count, loading, onVisible }: { count: number; loading: boolean; onVisible: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  useEffect(() => {
    const el = ref.current;
    if (!el || loading || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((items) => {
      if (items.some((i) => i.isIntersecting)) onVisibleRef.current();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [loading, count]);
  return (
    <div ref={ref} className="flex items-center justify-center gap-2 py-2 text-[11px] text-muted-foreground">
      <Loader2 className="h-3 w-3 animate-spin" />
      Loading more… ({count.toLocaleString()} so far)
    </div>
  );
}

/**
 * A name shortened in the middle when it doesn't fit — "fly_session_lo…_v003.slp",
 * like Finder — so the end (usually the version and extension) stays visible.
 * Pure CSS: the head truncates with an ellipsis, the tail never shrinks.
 */
function MiddleTruncate({ text, className }: { text: string; className?: string }) {
  // Short names always fit; keep them one text node.
  if (text.length <= 24) {
    return (
      <span className={cn("flex min-w-0", className)} title={text}>
        <span className="truncate">{text}</span>
      </span>
    );
  }
  const tail = text.slice(-12);
  return (
    <span className={cn("flex min-w-0", className)} title={text}>
      <span className="sr-only">{text}</span>
      <span className="truncate" aria-hidden>
        {text.slice(0, -12)}
      </span>
      <span className="shrink-0 whitespace-pre" aria-hidden>
        {tail}
      </span>
    </span>
  );
}

/** The bar's own left and right padding (`px-1`), which crumbs can't use. */
const CRUMBS_PADDING = 8;
/** Room always left after the crumbs: the place to click to type a folder. */
const CRUMBS_BLANK = 16;
/** Width of the "…" button that holds the folders folded away, with its chevron. */
const CRUMBS_MORE = 38;

/**
 * The path bar's breadcrumbs. Every folder shown has its whole name: when the
 * path doesn't fit, the folders at its START fold into a "…" menu (as in
 * Explorer), so the ones nearest to where you are stay readable. Only the
 * current folder's name is ever cut short, when it alone is too long.
 */
function Breadcrumbs({
  trail,
  label,
  fullPath,
  onGo,
  onEdit,
}: {
  /** Every folder from the root down to the current one. */
  trail: string[];
  label: (path: string, index: number) => string;
  /** A path as written out in a tooltip. */
  fullPath: (path: string) => string;
  onGo: (path: string) => void;
  /** Blank space clicked: type a folder instead. */
  onEdit: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const widths = useRef<number[]>([]);
  const key = trail.join("\n");
  // Until a trail has been measured (with every crumb laid out), none is folded.
  const [fit, setFit] = useState<{ key: string; folded: number } | null>(null);
  const measured = fit?.key === key;
  const folded = measured ? Math.min(fit.folded, Math.max(0, trail.length - 1)) : 0;

  const refit = useCallback(() => {
    const box = boxRef.current;
    // No layout (a test's DOM): nothing to fold.
    const count =
      box && box.clientWidth > 0
        ? foldedCrumbCount(widths.current, box.clientWidth - CRUMBS_PADDING - CRUMBS_BLANK, CRUMBS_MORE)
        : 0;
    setFit((prev) => (prev?.key === key && prev.folded === count ? prev : { key, folded: count }));
  }, [key]);

  useLayoutEffect(() => {
    if (measured) return;
    const box = boxRef.current;
    if (!box) return;
    // Each crumb's own width plus the gap before the next.
    widths.current = [...box.querySelectorAll<HTMLElement>("[data-crumb]")].map(
      (el) => el.getBoundingClientRect().width + 2,
    );
    refit();
  }, [measured, refit]);

  useEffect(() => {
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => refit());
    observer.observe(box);
    return () => observer.disconnect();
  }, [refit]);

  return (
    <div
      ref={boxRef}
      className="flex items-center gap-0.5 h-7 px-1 rounded-md hover:bg-accent/40 cursor-text overflow-hidden text-xs whitespace-nowrap"
      title="Click, or press ⌘⇧G, to go to a folder"
      onClick={(e) => {
        if (e.target === e.currentTarget) onEdit();
      }}
    >
      {folded > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Folders above"
              title={fullPath(trail[folded - 1])}
              className="flex shrink-0 items-center rounded px-1 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-w-[28rem]">
            {trail.slice(0, folded).map((p, i) => (
              <DropdownMenuItem key={p} onSelect={() => onGo(p)} title={fullPath(p)} className="text-xs">
                {/* Indented a step per level, so the list reads as the path it is. */}
                <span style={{ paddingLeft: Math.min(i, 8) * 10 }} className="flex min-w-0 items-center gap-1.5">
                  {i === 0 ? (
                    <HardDrive className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-primary fill-primary/20" />
                  )}
                  <span className="truncate">{label(p, i)}</span>
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {trail.map((p, i) => {
        if (i < folded) return null;
        const last = i === trail.length - 1;
        return (
          <span
            key={p}
            data-crumb
            // Only the current folder gives way, and only once it stands alone.
            className={cn("flex items-center gap-0.5", last && measured ? "min-w-0" : "shrink-0")}
          >
            {i > 0 && <ChevronRight className="h-3 w-3 text-muted-foreground shrink-0" />}
            <button
              type="button"
              title={fullPath(p)}
              className={cn(
                "rounded px-1 py-0.5",
                last
                  ? "truncate font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground hover:bg-accent",
              )}
              onClick={() => !last && onGo(p)}
            >
              {label(p, i)}
            </button>
          </span>
        );
      })}
      <span className="flex-1 self-stretch" style={{ minWidth: CRUMBS_BLANK - 8 }} onClick={onEdit} />
    </div>
  );
}

/**
 * A path that wraps where its folders meet, not in the middle of a name
 * (a browser sees no place to break in `C:\Users\name\videos`). For a path
 * shown whole, over as many lines as it takes.
 */
export function WrappingPath({ text, className }: { text: string; className?: string }) {
  // Each folder with the separator after it (no lookbehind: older WebKit lacks it).
  const parts = text.match(/[^\\/]*[\\/]?/g)?.filter(Boolean) ?? [text];
  return (
    <span className={cn("[overflow-wrap:anywhere]", className)}>
      {parts.map((part, i) => (
        <span key={i}>
          {part}
          {i < parts.length - 1 && <wbr />}
        </span>
      ))}
    </span>
  );
}

/**
 * A path cut at its START when it doesn't fit ("…\\run1\\videos\\clip.mp4"):
 * the end of a path, the folder and the name, is the part that tells one
 * from another. The text is laid out right to left so the ellipsis lands at
 * the start, inside a `bdi` so the path itself still reads left to right.
 */
export function StartTruncate({ text, className }: { text: string; className?: string }) {
  return (
    <span
      className={cn("block truncate text-left", className)}
      style={{ direction: "rtl" }}
      title={text}
    >
      <bdi>{text}</bdi>
    </span>
  );
}

/** Drag handle on a column's right edge (Columns view). */
function ColumnResizer({ width, onResize, onDone }: { width: number; onResize: (w: number) => void; onDone: (w: number) => void }) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize column"
      className="absolute right-0 top-0 bottom-0 z-[2] w-1.5 cursor-col-resize hover:bg-primary/40"
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const startX = e.clientX;
        let last = width;
        const move = (ev: PointerEvent) => {
          last = Math.min(600, Math.max(140, width + ev.clientX - startX));
          onResize(last);
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          onDone(last);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
    />
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return <div className="flex flex-1 h-full items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">{children}</div>;
}
