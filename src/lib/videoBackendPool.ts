/**
 * Which videos keep an open reader (sleap-io.js backend).
 *
 * A reader is opened the first time a video is viewed and holds a decoder, a
 * worker, the parsed frame index and a cache of decoded frames. Nothing used to
 * close it when the user went on to another video, so stepping through a
 * project's videos kept one per video (issue #658). This module keeps the
 * current video's reader and those of the {@link RECENT_VIDEOS_KEPT_OPEN} most
 * recently viewed other videos, and closes the rest. A closed video opens again
 * on its next use (`ensureVideoBackend` in resolveVideos.ts). Only the viewer
 * makes a video a recent one: a job that reads other videos doesn't push out
 * the ones the user was looking at.
 *
 * Never closed while open work needs them:
 * - a video someone holds ({@link holdVideoBackend}): every frame read, an
 *   export, a worker-decode upgrade or a scrub-proxy swap holds the video for
 *   as long as it runs. Releasing the last hold re-applies the limit.
 * - a video with no {@link VideoSource} to open it again from: embedded and
 *   HDF5 frames, image sequences, TIFF stacks (see `reopenableSource` in
 *   resolveVideos.ts).
 *
 * When another project replaces the open one, every reader of the old project
 * is closed, whatever its kind; a held one as soon as its hold ends.
 */

import type { Labels, VideoBackend } from "@talmolab/sleap-io.js";
import type { Video } from "@/types";
import { useAppStore } from "@/stores/appStore";

/** Videos kept open besides the current one: the most recently viewed. */
export const RECENT_VIDEOS_KEPT_OPEN = 2;

/**
 * How long after a failed reopen the next attempt waits. An attempt sizes,
 * reads and parses the file; without this, every frame a held arrow key or a
 * scrub asks for would make one.
 */
export const REOPEN_RETRY_MS = 2000;

/** Where a closed video's reader is opened from again. */
export type VideoSource =
  | { kind: "path"; path: string }
  | { kind: "file"; file: File }
  | { kind: "url"; url: string; headers?: Record<string, string> };

/**
 * Kept beside the Video, not in `backendMetadata`: that is written into the
 * saved `.slp`, where a path of this computer (or a request header) has no place.
 */
const sources = new WeakMap<Video, VideoSource>();
/** Number of holds per video. */
const holds = new WeakMap<Video, number>();
/** Videos this app opened a reader for, including any not (or no longer) in the project. */
const opened = new Set<Video>();
/** Held videos of a project that is gone: closed when their last hold ends. */
const retired = new WeakSet<Video>();
/** Most recently viewed first, the current video among them. */
let recent: Video[] = [];
/**
 * Videos opened for the first time and not in the project yet (a video is
 * opened first and added after), newest first. They stay open until they join
 * it, so that adding one doesn't open it twice. Opening a video of the project,
 * or opening one again, never takes a place here. As many as may be open in the
 * project, so that adding 50 videos at once doesn't hold 50 open.
 */
let waiting: Video[] = [];
/** The last attempt to open a closed video again failed: when, and whether its file was gone. */
const reopenFailures = new WeakMap<Video, { at: number; fileGone: boolean }>();
/** What the Videos panel calls the reader of a video that was closed. */
const closedReaderNames = new WeakMap<Video, string>();

type CloseListener = (video: Video, backend: VideoBackend) => void;
const closeListeners = new Set<CloseListener>();

/** Run `listener` just before an idle video's reader closes, to keep what only the reader knows. */
export function onVideoBackendClose(listener: CloseListener): () => void {
  closeListeners.add(listener);
  return () => closeListeners.delete(listener);
}

/** Where `video` can be opened again from, if it was opened from such a place. */
export function videoSource(video: Video): VideoSource | null {
  return sources.get(video) ?? null;
}

/** Record that `video`'s reader was just opened, and where from (null: it can't be reopened). */
export function noteVideoOpened(video: Video, source: VideoSource | null): void {
  if (!sources.has(video) && !isInProject(video)) {
    waiting = [video, ...waiting.filter((v) => v !== video)].slice(0, 1 + RECENT_VIDEOS_KEPT_OPEN);
  }
  if (source) sources.set(video, source);
  else sources.delete(video);
  opened.add(video);
  reopenFailures.delete(video);
}

function isInProject(video: Video): boolean {
  return useAppStore.getState().labels?.videos?.includes(video) ?? false;
}

/** A closed video's reader didn't open again; `fileGone`: because its file isn't there. */
export function noteReopenFailed(video: Video, fileGone: boolean): void {
  reopenFailures.set(video, { at: performance.now(), fileGone });
}

/** Whether the last attempt to open `video` again failed. */
export function hasReopenFailed(video: Video): boolean {
  return reopenFailures.has(video);
}

/** Whether `video`'s file was gone when it was last tried. It is tried again all the same. */
export function isSourceFileGone(video: Video): boolean {
  return reopenFailures.get(video)?.fileGone ?? false;
}

/** How long until `video` may be tried again after a failed reopen, in ms; 0 when it may now. */
export function reopenWaitMs(video: Video): number {
  const failure = reopenFailures.get(video);
  return failure ? Math.max(0, failure.at + REOPEN_RETRY_MS - performance.now()) : 0;
}

/** `video` could not be opened: nothing to open it from until it is located again. */
export function forgetVideoSource(video: Video): void {
  sources.delete(video);
}

/** Make `video` the most recently viewed one. */
function markVideoViewed(video: Video): void {
  recent = [video, ...recent.filter((v) => v !== video)].slice(0, RECENT_VIDEOS_KEPT_OPEN + 1);
  // Selected again: try at once, however recent the last failure.
  const failure = reopenFailures.get(video);
  if (failure) failure.at = -Infinity;
}

/**
 * Keep `video`'s reader open until the returned function is called (more than
 * one call is harmless). Holds nest.
 */
export function holdVideoBackend(video: Video): () => void {
  holds.set(video, (holds.get(video) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (holds.get(video) ?? 1) - 1;
    if (left > 0) {
      holds.set(video, left);
      return;
    }
    holds.delete(video);
    if (retired.delete(video)) closeVideoBackend(video);
    else closeIdleVideoBackends();
  };
}

/** True while `video` is held by a read, an export, ... */
export function isVideoHeld(video: Video): boolean {
  return (holds.get(video) ?? 0) > 0;
}

/** Close a reader nobody needs any more. Never throws. */
export function closeQuietly(backend: VideoBackend | null | undefined): void {
  try {
    backend?.close();
  } catch {
    // It is being thrown away either way.
  }
}

/**
 * Copy what a save would have read from the open reader onto the video's
 * metadata (the same fields, and only when absent, as sleap-io.js's
 * `serializeVideo`), so a video saves the same whether its reader is open.
 */
function keepSavedFields(video: Video, backend: VideoBackend): void {
  const meta = (video.backendMetadata ??= {}) as Record<string, unknown>;
  if (meta.shape == null && backend.shape) meta.shape = [...backend.shape];
  if (meta.fps == null && backend.fps != null) meta.fps = backend.fps;
}

/** Close `video`'s reader now, held or not. It opens again on its next use if it has a source. */
export function closeVideoBackend(video: Video): void {
  const backend = video.backend;
  opened.delete(video);
  waiting = waiting.filter((v) => v !== video);
  if (!backend) return;
  if (sources.has(video)) {
    keepSavedFields(video, backend);
    for (const listener of closeListeners) listener(video, backend);
    closedReaderNames.set(video, backend.constructor.name);
  }
  video.backend = null;
  closeQuietly(backend);
}

/** True for a video that is open, or was and opens again on its next use. */
export function wasVideoOpened(video: Video): boolean {
  return !!video.backend || sources.has(video);
}

/**
 * The name of the reader `video` is read with, open now or closed while idle;
 * null for one that was never opened.
 */
export function videoReaderName(video: Video): string | null {
  const closed = sources.has(video) ? closedReaderNames.get(video) : undefined;
  return video.backend?.constructor?.name ?? closed ?? null;
}

/**
 * `video` is out of the project for good (removed, replaced, or never added):
 * close its reader, whatever its kind, as soon as nothing holds it.
 */
export function discardVideo(video: Video): void {
  recent = recent.filter((v) => v !== video);
  if (isVideoHeld(video)) retired.add(video);
  else closeVideoBackend(video);
}

/** Every video that may have an open reader: the project's, and any other this app opened. */
function candidates(labels: Labels | null): Set<Video> {
  return new Set([...(labels?.videos ?? []), ...opened]);
}

/** Close the readers that are neither current, recently viewed, held, nor impossible to reopen. */
export function closeIdleVideoBackends(): void {
  const { labels, video: current } = useAppStore.getState();
  const project = new Set(labels?.videos);
  waiting = waiting.filter((v) => !project.has(v));
  // A video that left the project by any other way than discardVideo.
  recent = recent.filter((v) => v === current || project.has(v));
  const keep = new Set(
    [...(current ? [current] : []), ...recent.filter((v) => v !== current)].slice(0, 1 + RECENT_VIDEOS_KEPT_OPEN)
  );
  for (const video of waiting) keep.add(video);
  for (const video of candidates(labels)) {
    if (!video.backend) opened.delete(video);
    else if (!keep.has(video) && !isVideoHeld(video) && sources.has(video)) closeVideoBackend(video);
  }
}

/** Close every reader of `outgoing`, except what `incoming` goes on using. */
function closeProjectBackends(outgoing: Labels | null, incoming: Labels | null): void {
  const staying = new Set<Video>(incoming?.videos ?? []);
  const inUse = new Set([...staying].map((v) => v.backend));
  for (const video of staying) retired.delete(video);
  for (const video of outgoing?.videos ?? []) {
    if (staying.has(video)) continue;
    if (video.backend && inUse.has(video.backend)) {
      recent = recent.filter((v) => v !== video);
      opened.delete(video);
    } else {
      discardVideo(video);
    }
  }
}

/** Every video with an open reader. */
export function openVideos(): Video[] {
  return [...candidates(useAppStore.getState().labels)].filter((v) => v.backend);
}

// Guarded: tests that stub the store without `subscribe` must still be able to
// import this module.
if (typeof useAppStore?.subscribe === "function") {
  useAppStore.subscribe((state, previous) => {
    if (state.labels === previous.labels && state.video === previous.video) return;
    if (state.labels !== previous.labels) closeProjectBackends(previous.labels, state.labels);
    if (state.video) markVideoViewed(state.video);
    closeIdleVideoBackends();
  });
}
