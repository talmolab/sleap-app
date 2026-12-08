/**
 * Open a fresh app instance in a new window/tab, leaving the current project
 * untouched. Without a file it lands on the Welcome screen (New / Open) — this
 * backs Cmd+N and File > New Project. With a `file`, the new window auto-opens
 * that .slp on mount (used by the "open in a new window" routing, so a running
 * project is never clobbered).
 *
 * One project per isolated instance (separate JS heap), so two large embedded
 * pkg.slp projects never share the ~4 GB WebAssembly budget:
 *   - Browser: a new tab (the browser's own tab UI).
 *   - Desktop (Tauri): a new native window.
 */

import { getPlatform } from "@/platform/index";
import { sleapCmd } from "./sleapPlugin";
import type { OpenUrlRequest } from "./urlOpen";

/**
 * Longest list of files put in a new window's URL, in (encoded) characters. A
 * longer one, e.g. thousands of images picked together, is kept in Rust and the
 * URL carries its key (`?openList=`).
 */
const MAX_URL_FILES = 4096;

/**
 * URL for a new instance that should auto-open `file` or a remote `openRequest`
 * on mount. Params ride in the query/hash — race-free (unlike a shared Rust
 * slot) and work on both the dev origin and the localhost release origin.
 * `tutorial` adds `?tutorial=1`, which starts the getting-started tutorial in
 * the new window (see lib/tutorial/startTutorial.ts).
 */
export function buildInstanceUrl(
  base: string,
  file?: string | readonly string[],
  tutorial = false,
  openRequest?: OpenUrlRequest,
  /** Key of a file list kept in Rust, in place of `file` (see {@link MAX_URL_FILES}). */
  openList?: string,
): string {
  const params: string[] = [];
  if (openList) params.push(`openList=${encodeURIComponent(openList)}`);
  // Several files (videos opened together → one untitled project) repeat the
  // param; the new window reads them back with readOpenFileParams.
  const files = typeof file === "string" ? [file] : (file ?? []);
  for (const f of files) if (f) params.push(`openFile=${encodeURIComponent(f)}`);
  if (tutorial) params.push("tutorial=1");
  if (openRequest) {
    params.push(`open=${encodeURIComponent(openRequest.url)}`);
    if (openRequest.name) params.push(`name=${encodeURIComponent(openRequest.name)}`);
  }
  let result = base;
  if (params.length > 0) {
    const sep = base.includes("?") ? "&" : "?";
    result = `${base}${sep}${params.join("&")}`;
  }
  if (openRequest) {
    const hashParts: string[] = [];
    if (openRequest.videoIdx !== undefined) hashParts.push(`v=${openRequest.videoIdx}`);
    if (openRequest.frameIdx !== undefined) hashParts.push(`f=${openRequest.frameIdx}`);
    if (openRequest.ticket) hashParts.push(`ticket=${encodeURIComponent(openRequest.ticket)}`);
    if (hashParts.length > 0) result = `${result}#${hashParts.join("&")}`;
  }
  return result;
}

/** Keep `files` in Rust when they are too long for a URL; returns their key. */
async function stashLongList(files: string | readonly string[]): Promise<string | undefined> {
  if (typeof files === "string") return undefined;
  let length = 0;
  for (const f of files) length += encodeURIComponent(f).length;
  if (length <= MAX_URL_FILES) return undefined;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>(sleapCmd("stash_open_paths"), { paths: files });
}

export async function openNewInstance(
  opts?: {
    file?: string;
    /** Several files for the new window to open together (videos → one project). */
    files?: readonly string[];
    tutorial?: boolean;
    openRequest?: OpenUrlRequest;
  }
): Promise<void> {
  const platform = await getPlatform();

  // Load the SAME origin the current instance runs on. In the packaged desktop
  // app that's an http://localhost URL (the trick that yields cross-origin
  // isolation); a bare relative "/" would drop to the app:// protocol and the
  // new window would lose isolation. In the browser it's the site origin +
  // Vite base (e.g. app.sleap.ai/dev/).
  const base = `${location.origin}${import.meta.env.BASE_URL}`;
  const files = opts?.files && opts.files.length > 0 ? opts.files : opts?.file;
  const openList = platform.isTauri && files ? await stashLongList(files) : undefined;
  const url = buildInstanceUrl(
    base,
    openList ? undefined : files,
    opts?.tutorial,
    opts?.openRequest,
    openList,
  );

  if (platform.isTauri) {
    // Desktop: spawn a second native window. Each WebviewWindow is its own
    // WebView (isolated JS heap). The label must be unique for the app's
    // lifetime — reusing one throws — so stamp it with the current time. Match
    // the main window's geometry (lib.rs: 1280x800, min 800x600).
    const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    new WebviewWindow(`main-${Date.now()}`, {
      url,
      title: "SLEAP",
      width: 1280,
      height: 800,
      minWidth: 800,
      minHeight: 600,
    });
    return;
  }

  // Browser: open a new tab. A fresh SPA load shows the Welcome screen; the
  // current tab keeps its project. Fired straight off the user's gesture
  // (keystroke/click) so it isn't treated as an unsolicited pop-up.
  const opened = window.open(url, "_blank");
  if (!opened) {
    const { toast } = await import("@/lib/notify");
    toast.warning("Couldn't open a new window", {
      description:
        "Your browser blocked the pop-up. Allow pop-ups for this site, or open a new tab manually.",
    });
  }
}

/**
 * Open a standalone visualization window for a training run, pointed at its viz
 * dir on disk (`?viz=<runDir>`). The window renders just the viz viewer (see
 * main.tsx + VizWindow), so it's independent of the main editor and can be sized
 * / moved freely. Desktop: a native window; browser: a new tab.
 */
export async function openVizWindow(runDir: string, title: string): Promise<void> {
  const platform = await getPlatform();
  const base = `${location.origin}${import.meta.env.BASE_URL}`;
  const sep = base.includes("?") ? "&" : "?";
  const url =
    `${base}${sep}viz=${encodeURIComponent(runDir)}` +
    `&vizTitle=${encodeURIComponent(title)}`;

  if (platform.isTauri) {
    const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    // Label MUST start with "main" — the fs/dialog capabilities are scoped to
    // windows matching `main*` (capabilities/default.json + localhost_capability),
    // and the viz viewer reads PNG bytes via the fs plugin. A bare `viz-*` label
    // would get no fs access and the images would never load.
    new WebviewWindow(`main-viz-${Date.now()}`, {
      url,
      title: `Visualization — ${title}`,
      width: 720,
      height: 780,
      minWidth: 380,
      minHeight: 380,
    });
    return;
  }

  window.open(url, "_blank");
}
