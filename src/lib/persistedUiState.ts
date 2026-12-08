/**
 * Settings that used to reset on every reload and are now saved with the
 * other preferences (`PERSISTED_KEYS` in appStore): color by, the placement
 * method, playback speed and frame rate, the side panel's width and section
 * sizes, the new-node choice in the Skeleton panel, the Frames panel's
 * columns and the log viewer's toggles.
 *
 * The saved copy is read back through `sanitizePersistedUiState`, so a value
 * from an older build or a hand-edited file falls back to the default instead
 * of breaking the control that reads it.
 */

import type { ColorTarget, InstancePlacementMethod } from "@/types";

/** Speeds offered by the seekbar's speed button. */
export const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 2, 4, 8] as const;

/** Playback frame rate: the video's own, or a fixed 30 fps. */
export type PlaybackFps = "video" | "30";

/** Frame rate used when the video's own is unknown, or when the user picks it. */
export const FALLBACK_PLAYBACK_FPS = 30;

/**
 * Highest frame rate playback runs at. The play loop advances one frame per
 * tick, so a 100-200 fps behavior video at its own rate would ask for decodes
 * far faster than a display shows them, and stutter.
 */
export const MAX_PLAYBACK_FPS = 60;

/** Frames per second playback should run at (the video's own capped at {@link MAX_PLAYBACK_FPS}). */
export function playbackFrameRate(choice: PlaybackFps, videoFps: number | null | undefined): number {
  if (choice === "video" && typeof videoFps === "number" && Number.isFinite(videoFps) && videoFps > 0) {
    return Math.min(videoFps, MAX_PLAYBACK_FPS);
  }
  return FALLBACK_PLAYBACK_FPS;
}

/** Side panel width limits (px), as the resize handle clamps them. */
export const SIDEBAR_WIDTH_DEFAULT = 320;
export const SIDEBAR_WIDTH_MIN = 220;
export const SIDEBAR_WIDTH_MAX = 600;

export function clampSidebarWidth(width: number): number {
  return Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, width));
}

/**
 * State of a node added to a skeleton on instances that already exist:
 * `auto` follows the project's format (Unlabeled for SLP 3.0, Absent for 2.x).
 */
export type NewNodeState = "auto" | "unlabeled" | "absent";

const COLOR_TARGETS: readonly ColorTarget[] = ["auto", "instance", "track", "node", "edge"];
const PLACEMENT_METHODS: readonly InstancePlacementMethod[] = [
  "best",
  "template",
  "force_directed",
  "random",
  "prior_frame",
  "prediction",
];
const NEW_NODE_STATES: readonly NewNodeState[] = ["auto", "unlabeled", "absent"];

export interface PersistedUiState {
  distinctlyColor: ColorTarget;
  instanceInitMethod: InstancePlacementMethod;
  playbackSpeed: number;
  playbackFps: PlaybackFps;
  sidebarPanelWidth: number;
  sidebarSectionWeights: Record<string, number>;
  newNodeState: NewNodeState;
  framesPanelColumns: Record<string, boolean>;
  logViewerErrorsOnly: boolean;
  logViewerWrap: boolean;
  logViewerFollow: boolean;
}

function oneOf<T>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read the saved copy of these settings, keeping each valid value and using
 * `current` (the defaults) for anything missing or malformed.
 */
export function sanitizePersistedUiState(
  saved: Partial<Record<keyof PersistedUiState, unknown>>,
  current: PersistedUiState,
): PersistedUiState {
  const width = saved.sidebarPanelWidth;
  const weights: Record<string, number> = {};
  if (isRecord(saved.sidebarSectionWeights)) {
    for (const [id, w] of Object.entries(saved.sidebarSectionWeights)) {
      if (typeof w === "number" && Number.isFinite(w) && w > 0) weights[id] = w;
    }
  }
  const columns: Record<string, boolean> = {};
  if (isRecord(saved.framesPanelColumns)) {
    for (const [key, shown] of Object.entries(saved.framesPanelColumns)) {
      if (typeof shown === "boolean") columns[key] = shown;
    }
  }
  return {
    distinctlyColor: oneOf(saved.distinctlyColor, COLOR_TARGETS, current.distinctlyColor),
    instanceInitMethod: oneOf(saved.instanceInitMethod, PLACEMENT_METHODS, current.instanceInitMethod),
    playbackSpeed: oneOf(saved.playbackSpeed, PLAYBACK_SPEEDS as readonly number[], current.playbackSpeed),
    playbackFps: oneOf<PlaybackFps>(saved.playbackFps, ["video", "30"], current.playbackFps),
    sidebarPanelWidth:
      typeof width === "number" && Number.isFinite(width) ? clampSidebarWidth(width) : current.sidebarPanelWidth,
    sidebarSectionWeights: weights,
    newNodeState: oneOf(saved.newNodeState, NEW_NODE_STATES, current.newNodeState),
    framesPanelColumns: columns,
    logViewerErrorsOnly: bool(saved.logViewerErrorsOnly, current.logViewerErrorsOnly),
    logViewerWrap: bool(saved.logViewerWrap, current.logViewerWrap),
    logViewerFollow: bool(saved.logViewerFollow, current.logViewerFollow),
  };
}
