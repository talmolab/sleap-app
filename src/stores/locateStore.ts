/**
 * The request behind the app's "Locate" window (`LocateVideoDialog`): what is
 * being looked for, and where the answer goes. Code that needs a file located
 * (`resolveVideoFile`, "Locate All Missing") awaits {@link askLocate}; the
 * window, mounted once in the app shell, shows the request and resolves it.
 * Desktop only: a browser can't list this computer's folders.
 */
import { create } from "zustand";

/** The user asked for the system's own file dialog instead. */
export const USE_SYSTEM_DIALOG = Symbol("use-system-dialog");

/** A native path, `null` (cancelled), or {@link USE_SYSTEM_DIALOG}. */
export type LocateAnswer = string | null | typeof USE_SYSTEM_DIALOG;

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
