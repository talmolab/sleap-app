/**
 * The request behind the app's "Locate" window (`LocateVideoDialog`): what is
 * being looked for, and where the answer goes. Code that needs a file located
 * (`resolveVideoFile`, "Locate All Missing") awaits {@link askLocate}; the
 * window, mounted once in the app shell, shows the request and resolves it.
 * Desktop only: a browser can't list this computer's folders.
 */
import { create } from "zustand";
import type { VideoPrefixSwap } from "@/lib/videoPrefixSwaps";

/** The user asked for the system's own file dialog instead. */
export const USE_SYSTEM_DIALOG = Symbol("use-system-dialog");

/** What the user chose in the window. */
export interface LocatePick {
  /** Native path of the chosen file or folder. */
  path: string;
  /**
   * The path change to carry over to the project's other missing videos, as
   * the window showed it (the user may have edited it). `null`: none.
   * Absent: work it out from the stored path and `path`, as before.
   */
  swap?: VideoPrefixSwap | null;
  /** Locate the other missing videos the path change finds (default yes). */
  applyToOthers?: boolean;
  /** Keep the path change for other projects on this computer (default yes). */
  remember?: boolean;
}

/** A pick, `null` (cancelled), or {@link USE_SYSTEM_DIALOG}. */
export type LocateAnswer = LocatePick | null | typeof USE_SYSTEM_DIALOG;

/** A place the app already looked for the file, and what sent it there. */
export interface TriedPlace {
  /** The path tried, in whatever spelling it was built in. */
  path: string;
  /**
   * `stored`: the path as the project has it. `remembered`: the stored path
   * under a path change saved on this computer. `near-project`: the stored
   * path re-rooted on the project's folder or one above it.
   */
  via: "stored" | "remembered" | "near-project";
  /** The saved path change behind a `remembered` place. */
  swap?: VideoPrefixSwap;
}

/** Why the window opens in the folder it does. */
export type StartReason =
  | { kind: "remembered"; swap: VideoPrefixSwap }
  | { kind: "last-located" }
  | { kind: "near-project" }
  | { kind: "project" };

export interface LocateRequest {
  /** `file`: one missing file. `folder`: a folder to search for several. */
  kind: "file" | "folder";
  /** The file names being looked for (one for `file`). */
  names: string[];
  /** Where the project last saw the file (`file` only). */
  storedPath?: string;
  /** What is known of the file, to tell it from others ("23,957 frames · 1280 × 1024"). */
  details?: string;
  /** Native path of the folder to open on, if one is likely. */
  startFolder?: string | null;
  /** Why that folder (`file` only): said in the window, so it isn't a mystery. */
  startReason?: StartReason;
  /** What the project stores of the video, to check a candidate against. */
  expected?: { frames?: number; width?: number; height?: number };
  /** Stored paths of the project's other missing videos: a path change that finds them too is likelier right. */
  otherMissing?: string[];
  /** Where the app already looked, in the order it looked. */
  tried?: TriedPlace[];
  /** Native paths of folders to search for the name as the window opens, nearest first. */
  searchRoots: string[];
  /** The project's folder (native path), for a sidebar shortcut. */
  projectFolder?: string | null;
  /** Extensions a pick may have, with their dots (`.mp4`). */
  extensions: string[];
  /**
   * Extensions a same-named file of another format must have to be offered as
   * a likely match (video containers: `clip.avi` for `clip.mp4`, but not the
   * `clip.slp` or `clip.h5` beside it). Defaults to {@link extensions}.
   */
  otherFormats?: string[];
}

interface LocateState {
  request: (LocateRequest & { id: number }) | null;
  answer: (value: LocateAnswer) => void;
}

let nextId = 1;
let pendingResolve: ((value: LocateAnswer) => void) | null = null;

export const useLocateStore = create<LocateState>()((set) => ({
  request: null,
  answer: (value) => {
    const resolve = pendingResolve;
    pendingResolve = null;
    set({ request: null });
    resolve?.(value);
  },
}));

/**
 * Show the Locate window for `request` and wait for the answer. A request
 * made while another is showing cancels the first.
 */
export function askLocate(request: LocateRequest): Promise<LocateAnswer> {
  pendingResolve?.(null);
  return new Promise<LocateAnswer>((resolve) => {
    pendingResolve = resolve;
    useLocateStore.setState({ request: { ...request, id: nextId++ } });
  });
}
