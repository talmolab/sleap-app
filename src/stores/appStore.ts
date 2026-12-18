/**
 * Main application state store.
 *
 * Mirrors SLEAP's GuiState pattern: a reactive key-value store with
 * subscriptions that trigger on value changes.
 */

import { create } from "zustand";
import { immer } from "zustand/middleware/immer";
import { persist } from "zustand/middleware";
import { SCROLL_WHEEL_ACTIONS, type ScrollWheelAction } from "@/lib/canvasNavigation";
import { subscribeWithSelector } from "zustand/middleware";
import { crossWindowStorage, followOtherWindows } from "@/lib/settings/crossWindowStorage";
import { enableMapSet, type Draft } from "immer";
import type {
  Labels,
  LabeledFrame,
  Instance,
  Skeleton,
  Node,
  Edge,
  Track,
  Video,
  EdgeStyle,
  ColorTarget,
  InstancePlacementMethod,
} from "../types";
import type { StatisticGraphType, Reduction } from "@/lib/statisticSeries";
import { SEEKBAR_HEADER_DEFAULT_HEIGHT } from "@/lib/seekbarHeaderHeight";
import {
  resolveProjectKey,
  setTrackColorOverride,
  resetTrackColorOverride,
  renameTrackColorOverride,
  pruneTrackColorOverrides,
  capTrackColorOverrides,
} from "@/lib/trackColorOverrides";
import { migrateDisplayMode, type NonVisibleNodesScope } from "@/lib/instanceVisibility";
import type { UsageDataPreference } from "@/lib/analytics/consent";
import type { CropRect } from "@/lib/imageFeaturesCore";
import type { FrameHistogram, IntensityWindow } from "@/lib/intensity";
import type { BoundingBox, PixelDtype } from "@talmolab/sleap-io.js";
import type { RoiKey, RoiShape } from "@/lib/roiGeometry";
import type { BrushShape } from "@/lib/maskPolygon";
import type { PoseMaskSettings } from "@/lib/poseMasks";
import {
  mergeVideoPrefixSwap,
  type VideoPrefixSwap,
} from "@/lib/videoPrefixSwaps";
import {
  recordRecentProject,
  removeRecentProject as dropRecentProject,
  sanitizeRecentProjects,
  type RecentProject,
} from "@/lib/recentProjects";
import {
  stepLabeled,
  effectiveNavigationDomain,
  embeddedSnapActive,
  snapSeekTarget,
  type NavigationDomain,
} from "@/lib/navigableFrames";
import {
  DEFAULT_PACKAGE_IMAGE,
  normalizePackageImage,
  type PackageImageFormat,
  type PackageImageOptions,
} from "@/lib/packageImageFormat";
import {
  LEGACY_VIDEO_ANSWERS,
  PACKAGE_LEVELS,
  SLP_DROP_ANSWERS,
  SLP_FORMAT3_OPEN_ANSWERS,
  SLP_VERSIONS,
  UNLABELED_AS,
  oneOf,
  type LegacyVideoAnswer,
  type SlpDropAnswer,
  type SlpFormat3OpenAnswer,
} from "@/lib/promptDefaults";
import type { SlpVersion } from "@talmolab/sleap-io.js";
import type { ExportPackageLevel } from "@/commands/exportPackageCommands";
import type { UnlabeledAs } from "@/lib/slpFormatStatus";
import {
  DEFAULT_CLIP_ENCODE_OPTIONS,
  migrateClipEncodeOptions,
  type ClipEncodeOptions,
} from "@/lib/clipEncode";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { cachedNavigableDomain } from "@/lib/navigationDomainCache";
export type { NavigationDomain };
import {
  DEFAULT_PANEL_ORDER,
  DEFAULT_OPEN_PANELS,
  reconcilePanelOrder,
  reconcileHiddenPanels,
  reconcileOpenPanels,
  migrateOpenPanels,
  toggleId,
} from "@/lib/panelLayout";
import { buildTutorialSteps, type TutorialStep } from "@/lib/tutorial/steps";
import { isTauri } from "@/platform/index";
import { STEP_SIZES, isValidStepSize, type ShortcutOverrides } from "@/lib/shortcuts";
import { sanitizeOverrides } from "@/lib/shortcutEditing";
import {
  SIDEBAR_WIDTH_DEFAULT,
  sanitizePersistedUiState,
  type NewNodeState,
  type PlaybackFps,
} from "@/lib/persistedUiState";
import { DEFAULT_DEV_BRANCH } from "@/lib/devBranch";
import { POSE_STYLE_DEFAULTS, POSE_STYLE_KEYS, sanitizePoseStyle, type PoseStyleState } from "@/lib/poseStyle";
import type { SavedInferenceSettings } from "@/lib/inferenceSettings";
import type { QcSettings } from "@/lib/analyze/qc/settings";
import {
  DEFAULT_MODEL_EXPORT,
  DEFAULT_RUN_JOBS_ON,
  DEFAULT_TRAINING_DEFAULTS,
  sanitizeModelExportDefaults,
  sanitizeRunJobsOn,
  sanitizeTrainingDefaults,
  type ModelExportDefaults,
  type RunJobsOn,
  type TrainingDefaults,
} from "@/lib/computeDefaults";

// Required before immer can draft Set/Map fields (hiddenInstances /
// showNonVisibleOverride). Idempotent global; must run before store creation.
enableMapSet();

/**
 * Reset the transient per-instance visibility fields on an immer draft. Shared
 * by the initializer, frame/video changes, project load, and the explicit
 * reset action so the lifecycle stays in one place.
 */
function clearTransientVisibility(state: Draft<AppState>) {
  state.hiddenInstances = new Set<Instance>();
  state.viewOnlyInstance = null;
  state.showNonVisibleOverride = new Map<Instance, boolean>();
}

/** Which desktop self-update channel to check: full releases only, the
 * newest of {release, pre-release}, or builds off a branch (`updateBranch`). */
export type UpdateChannel = "stable" | "latest" | "dev";

/** What happens when a newer SLEAP is out: say so, or download it and
 * install it when SLEAP quits. Neither installs while SLEAP is open. */
export type AppInstallMode = "notify" | "onQuit";

/** What an untitled media project was opened from (see `AppState.quickOpenMedia`). */
export interface QuickOpenMedia {
  /** File name of the first video (no folder). */
  name: string;
  /** How many videos the project was opened with. */
  count: number;
  /** Desktop: the first video's absolute path. Browser: null. */
  path: string | null;
}

export interface AppState extends PoseStyleState {
  // === Project state ===
  labels: Labels | null;
  filename: string | null;
  projectPath: string | null;
  /**
   * The browser File the current project was opened from (file picker), retained
   * so a re-save/export can read its images back via the OPFS streaming writer
   * (WORKERFS source). A snapshot — prefer `projectFileHandle` for writing. Null
   * on Tauri / new projects. NOT persisted (a File cannot be serialized).
   */
  projectFile: File | null;
  /**
   * The durable `FileSystemFileHandle` from a browser file-picker open, when
   * available. PREFERRED over `projectFile`: `getFile()` re-reads fresh bytes,
   * and it lets a plain Save write BACK to the opened file in place (no Save-As
   * dialog, matching a native/PyQt save) as well as a large-pkg re-save/export
   * re-read the source. Null for drag-drop / `<input>` opens and outside Chromium.
   */
  projectFileHandle: FileSystemFileHandle | null;
  hasChanges: boolean;
  /**
   * Monotonic edit counter — bumped on EVERY label edit (markChanged), even when
   * `hasChanges` is already true. The draft auto-save subscribes to this (not the
   * boolean `hasChanges`, which only transitions once) so each edit re-arms the
   * debounce, and so an edit landing mid-save is detected and not dropped.
   */
  editSeq: number;
  /**
   * Per-track color overrides, a LOCAL per-project viewing preference (persisted,
   * never written into the `.slp`). Shape: `projectKey → (trackName → hexColor)`,
   * where projectKey = {@link resolveProjectKey}(projectPath, filename). Resolved
   * to the active project's map via {@link getActiveTrackOverrides} and applied
   * through {@link getTrackColor}. Empty by default → colors fall back to the
   * positional palette, i.e. no behavior change until a color is set.
   */
  trackColorOverrides: Record<string, Record<string, string>>;
  /**
   * OPFS path of the browser large-pkg fast-save's labels DRAFT (a bare-bones
   * imageless .slp), or null. Set once a large embedded pkg has been ⌘S/auto-
   * saved this session; the labels live here durably while the images stay in
   * the original. Reset on project load. NOT persisted (resume-on-open, a later
   * piece, will re-discover it via a manifest).
   */
  labelsDraftPath: string | null;
  /**
   * True when there are label edits saved to the local draft but NOT yet
   * compiled/exported to the user's disk file (⌘S / auto-save sets it; an
   * explicit Export clears it). Drives the "saved locally — export to disk"
   * status + the unsaved-work guards.
   */
  pendingExport: boolean;
  projectLoaded: boolean;
  /**
   * Set when the current project is an untitled one made by opening bare media
   * (`openMedia.ts` — a video opened with no `.slp`): what was opened, for the
   * window title ("Untitled (clip.mp4)") and, on desktop, the window registry
   * key (`path`, the first video's absolute path; null in the browser). Null
   * for every other project. Reset by `setLabels` (any project load) and left
   * alone by a later Save As (whose `projectPath` then takes over). NOT
   * persisted.
   */
  quickOpenMedia: QuickOpenMedia | null;

  // === Selection state ===
  video: Video | null;
  frameIdx: number;
  instance: Instance | null;
  /**
   * Merge Instance's donor: the second instance picked in the Instances panel
   * (Cmd/Ctrl- or Shift-click), merged into `instance` by Labels ▸ Merge
   * Instance. PyQt SLEAP's `state["merge_partner"]`. Null when one or no rows
   * are picked.
   */
  mergePartner: Instance | null;
  labeledFrame: LabeledFrame | null;
  /**
   * The ACTIVE skeleton: the one the Skeleton panel shows and edits, and the one
   * new instances get. Always one of `labels.skeletons` (null when there are
   * none). A project can hold several skeletons (e.g. a mouse skeleton and a
   * 1-node pellet skeleton); each instance draws with its own `inst.skeleton`.
   */
  skeleton: Skeleton | null;
  lastInteractedFrame: number | null;
  /** User-bookmarked frame (Mark Frame ⌘M / go-to ⌘⇧M). One per project. */
  markedFrame: { video: Video; frameIdx: number } | null;
  frameInteractionStack: string[];

  // === UI layout state ===
  uiScale: number;
  sidebarCollapsed: boolean;
  /** Which side the panel sidebar docks on (#UX-wins). Persisted. */
  sidebarSide: "left" | "right";
  /**
   * Panels currently OPEN in the sidebar stack (a subset of `panelOrder`),
   * rendered as collapsible sections top-to-bottom in panelOrder. Replaces the
   * old single `sidebarActivePanel` so several panels can stay open at once.
   * Persisted.
   */
  sidebarOpenPanels: string[];
  /**
   * Open panels whose body is collapsed to a header-only strip. A subset of
   * `sidebarOpenPanels`. Persisted.
   */
  sidebarCollapsedSections: string[];
  /**
   * When true (default), clicking a rail icon opens panels ADDITIVELY (multiple
   * stacked sections). When false, the sidebar behaves one-at-a-time: a rail
   * click shows exactly that panel. Toggled from View > Allow multiple panels.
   * Persisted (existing users keep whatever they last had).
   */
  sidebarMultiPanel: boolean;
  panelOrder: string[];
  hiddenPanels: string[];
  /** Width (px) of the open side panel, dragged with its edge handle. Persisted. */
  sidebarPanelWidth: number;
  /**
   * Relative heights (flex-grow weights) of stacked panel sections, keyed by
   * panel id; a missing id has weight 1. Persisted.
   */
  sidebarSectionWeights: Record<string, number>;

  // === View state ===
  showInstances: boolean;
  showLabels: boolean;
  showEdges: boolean;
  /** Draw bounding boxes (`LabeledFrame.bboxes`) on the canvas. */
  showBboxes: boolean;
  /** Draw centroids (`LabeledFrame.centroids`, e.g. a Centroid Only run's) on the canvas. */
  showCentroids: boolean;
  /** The Inference panel's settings, remembered between sessions (see lib/inferenceSettings.ts). */
  inferenceSettings: SavedInferenceSettings | null;
  /** Where new Training and Inference panels start on the desktop (Preferences ▸ Compute). */
  runJobsOn: RunJobsOn;
  /** Machine settings and W&B names new training configs start from (lib/computeDefaults.ts). */
  trainingDefaults: TrainingDefaults;
  /** Model export format and precision new exports start from (lib/computeDefaults.ts). */
  modelExportDefaults: ModelExportDefaults;
  /**
   * Label QC Detector Settings for projects with none saved, or null for the
   * built-in ones. Read through `qcDefaultSettings()` in qcStore, which sanitizes it.
   */
  qcDefaultSettings: QcSettings | null;
  /**
   * View ▸ Show Boxes Around Poses: draw the box around each pose (as sleap-nn
   * derives a box detector's training boxes from poses). Drawn only, never
   * saved. See `derivePoseBboxes`.
   */
  showPoseBboxes: boolean;
  /** Padding (px, ≥ 0) of the boxes around poses; also the Boxes from Poses dialog's starting value. */
  poseBboxPadding: number;
  /** Also draw boxes around predicted instances (sleap-nn trains on user instances only). */
  poseBboxIncludePredicted: boolean;
  /** Draw segmentation masks (`LabeledFrame.masks`) on the canvas. Persisted. */
  showMasks: boolean;
  /** The Masks from Poses dialog's last settings (method, radii, smoothness). Persisted. */
  poseMaskSettings: PoseMaskSettings;
  showNonVisibleNodes: boolean;
  /**
   * Currently-visible portion of the video frame, in frame/scene pixel
   * coordinates: `[x1, y1, x2, y2]`. Kept in sync by VideoPlayer on every
   * zoom/pan/resize/rotate. Null before the canvas has real dimensions.
   * Read by `AddInstance`'s "random" placement so a new instance lands within
   * view (PyQt parity: `QtVideoPlayer.getVisibleRect()`), not just somewhere
   * in the full underlying frame that may be off-screen when zoomed in.
   */
  visibleSceneRect: [number, number, number, number] | null;
  /** Show a full-canvas crosshair at the cursor while zoomed in (#UX-wins). Persisted. */
  showCrosshair: boolean;
  edgeStyle: EdgeStyle;
  fit: boolean;
  /**
   * One-shot signal: zoom to the selected instance once, then clear. Set by
   * View ▸ Zoom to Selection, Shift+Up/Down, clicking a row in Instances, and
   * Label QC. Transient.
   */
  fitSelection: boolean;
  /**
   * View ▸ Fit View to Selection (PyQt `fit_selection`): keep zooming to the
   * selected instance whenever it or the frame changes. Mutually exclusive
   * with `fit` and `actualSize` (see `setZoomMode`). Transient, like PyQt.
   */
  followSelection: boolean;
  /**
   * View ▸ Actual Size (1:1) (PyQt `actual_size`): one video pixel per screen
   * pixel. Mutually exclusive with `fit` and `followSelection`. Transient.
   */
  actualSize: boolean;
  /**
   * Monotonically-increasing one-shot signal to reset the main video canvas
   * view to its default (zoom = 1, no pan, fit-frame). Bumped by `resetView`
   * from the toolbar button / `R` hotkey; VideoPlayer subscribes and applies
   * the reset when it changes. A nonce (not a boolean) so back-to-back resets
   * each fire without a separate clear step. Transient — not persisted.
   */
  resetViewNonce: number;
  /** Last view set by `setViewFromUser`; VideoPlayer applies it when `userViewNonce` bumps. Transient. */
  userView: { zoom: number; panX: number; panY: number } | null;
  userViewNonce: number;
  colorPredicted: boolean;
  /** Instances panel shows a "Mean node score" column (PyQt `show mean node score`). Persisted. */
  showMeanNodeScore: boolean;
  // Edge and marker widths, opacities and outline colors (PoseStyleState, lib/poseStyle.ts)
  // replaced PyQt's all-or-nothing `boldLines`, which loading migrates. Persisted.
  /** Draw the "Track: <name>" label above tracked instances on the canvas. Default on. Persisted. */
  showTrackNames: boolean;
  /** Append the ` (0.81)` prediction score to on-canvas track labels. Default off (#316). Persisted. */
  showTrackScore: boolean;
  /**
   * Show contextual "gentle hint" toasts for common novice labeling pitfalls
   * (e.g. right-clicking to reveal missing nodes, double-clicking predictions
   * instead of drawing from scratch). Default on; toggled from
   * Preferences ▸ General ▸ Show hints during labeling for experts who find them
   * unnecessary. Persisted. See `lib/labelingHints.ts`.
   */
  showLabelingHints: boolean;
  /**
   * Whether the one-time "New to SLEAP?" welcome-screen prompt (#341) has
   * been answered (or dismissed) yet — gates showing it again. Answering
   * sets `showLabelingHints` accordingly; dismissing without answering
   * leaves the existing default (on) untouched. Persisted.
   */
  hasSeenLabelingHintsPrompt: boolean;
  /**
   * Overlay a trained model's raw confidence-map output on the current frame
   * (#model-output-overlays). Desktop-only; computed on-demand per frame via a
   * warm sleap-nn overlay sidecar. Off by default each session (NOT persisted —
   * an overlay should never silently resume on reload).
   */
  overlayModelOutputs: boolean;
  /**
   * Trained model directories used for the model-output overlay (top-down =
   * centroid + centered-instance, in any order; single-animal = one dir). Empty
   * until the user picks models via Predict ▸ Set Overlay Models…. NOT persisted
   * (reset each session); the dialog only writes a complete, valid set.
   */
  overlayModelPaths: string[];
  /** Plain drag pans the view (P toggles). Default on; see defaultToPanFromPersisted. */
  defaultToPan: boolean;
  /**
   * Whether the user has changed `defaultToPan` since pan became the default
   * (set by `toggle` / `set` on that key). Persisted, sticky; see
   * defaultToPanFromPersisted.
   */
  defaultToPanExplicitlySet: boolean;
  /** What a plain scroll does on the video: zoom toward the pointer, or pan. Persisted. */
  scrollWheelAction: ScrollWheelAction;
  palette: string;
  distinctlyColor: ColorTarget;
  markerSize: number;
  /** Node and edge opacity in percent (10-100); labels stay opaque. Persisted. */
  poseOpacity: number;
  /** Segmentation-mask fill opacity in percent (0-100); outlines follow pose opacity. Persisted. */
  maskOpacity: number;
  nodeLabelSize: number;
  insetSize: number;
  insetZoom: number;
  /** Show the zoomed-in magnifier while dragging/placing a node or holding Shift. Persisted. */
  showInset: boolean;
  /**
   * How the Full Configuration windows (Training, Inference, and the
   * Preferences defaults editor) lay out their settings: "full" (one
   * section per heading, with a jump list) or "condensed" (PyQt SLEAP's
   * boxes and order). The last choice is kept. Persisted.
   */
  fullConfigView: "full" | "condensed";
  trailLength: number;
  trailShade: string;
  /** Frames moved by Ctrl+Left/Right (PyQt pref "medium step size"). Persisted. */
  mediumStepSize: number;
  /**
   * The user's own keyboard shortcuts (Help ▸ Keyboard Shortcuts…), by action
   * name; actions not listed keep their defaults (see lib/shortcuts.ts).
   * PyQt keeps these in shortcuts.yaml. Persisted.
   */
  shortcutOverrides: ShortcutOverrides;
  /**
   * The Shortcuts dialog is waiting for a key: the menus drop their shortcuts
   * meanwhile, so the macOS native menu doesn't take a ⌘ key (its accelerator)
   * before the dialog sees it. Not persisted.
   */
  shortcutCaptureActive: boolean;
  /** Frames moved by Ctrl+Shift+Left/Right (PyQt pref "large step size"). Persisted. */
  largeStepSize: number;
  /** What the trail follows: `"centroid"` or a skeleton node name (PyQt `trail node`). Persisted. */
  trailNode: string;
  /** Trail opacity, 0-1 (PyQt `trail alpha`). Persisted. */
  trailAlpha: number;
  /** Older trail segments are fainter (PyQt `trail alpha fade`). Persisted. */
  trailFade: boolean;
  /** Trail line width in screen pixels (PyQt `trail width`). Persisted. */
  trailWidth: number;
  /** Magnifier plays the ±temporalWindow frames around the cursor. Persisted. */
  temporalLoupe: boolean;
  /** The magnifier includes frames before the current one. Persisted. */
  neighborFramesEarlier: boolean;
  /** The magnifier includes frames after the current one. Persisted. */
  neighborFramesLater: boolean;
  /** Frames on each side of the current one the magnifier plays. Persisted. */
  temporalWindow: number;
  /**
   * Intensity window min/max, in the current video's NATIVE units (0-255 for
   * an 8-bit video, uint16 counts, float values; see `lib/intensity.ts`).
   * Transient. Reset to the video's default when the active video changes to
   * one with a different dtype / native domain.
   */
  lutMin: number;
  lutMax: number;
  /** Display gamma applied after the window (1 = linear; < 1 brightens). Transient. */
  lutGamma: number;
  /** Invert the displayed intensities (after window + gamma). Transient. */
  lutInvert: boolean;
  /** Native sample type of the current video ("uint8" for codec videos). Transient. */
  intensityDtype: PixelDtype;
  /** The current video's untouched window: [0, 255], or a deep video's auto range. Transient. */
  intensityDefault: IntensityWindow;
  /** The shown frame's histogram, over its native range. Transient. */
  frameHistogram: FrameHistogram | null;
  /**
   * True while VideoPlayer has a frame read in flight. Transient (never
   * persisted); read via getState() — do NOT subscribe with a selector or it
   * will re-render on every frame. Used by the seekbar scrub loop to serialize
   * reads: it never issues a new frame while one is loading, so a drag tracks
   * the cursor with one read of latency instead of a growing backlog (#137 perf).
   */
  frameLoading: boolean;
  /**
   * True while the user is dragging the seekbar (scrubbing). Transient (never
   * persisted); read via getState(), don't subscribe. Lets VideoPlayer skip
   * expensive per-frame work (the histogram) during a fast scrub, which would
   * otherwise churn ~10 MB/frame and can OOM-crash the WebView renderer.
   */
  isScrubbing: boolean;
  /**
   * True while the video is playing back (the Seekbar's rAF loop advances the
   * frame). Lifted into the store (from Seekbar-local state) so ANY seek source
   * — seekbar, keyboard nav, transport buttons — can pause playback (rule #3),
   * and so VideoPlayer can drive proactive decode-ahead only while playing.
   */
  isPlaying: boolean;
  /** Playback speed multiplier (seekbar speed button). Persisted. */
  playbackSpeed: number;
  /** Play at the video's own frame rate, or a fixed 30 fps. Persisted. */
  playbackFps: PlaybackFps;
  colormap: string;
  rotation: 0 | 90 | 180 | 270;
  seekbarHeaderGraph: StatisticGraphType;
  seekbarHeaderReduction: Reduction;
  /**
   * Height (px) of the seekbar header graph, user-resizable via the drag handle
   * on its top edge. Persisted; clamped to [MIN, MAX] (see seekbarHeaderHeight).
   */
  seekbarHeaderHeight: number;
  /**
   * Height (px) of the per-track occupancy band below the header, user-resizable
   * via its top-edge drag handle. Persisted. `0` means "auto" — size to the track
   * count (see autoTracksHeight); a manual drag stores an explicit clamped height.
   */
  seekbarTracksHeight: number;
  /**
   * Show the seekbar header graph row (instance counts and the other
   * statistics). Persisted. Even when on, the row stays hidden while the
   * video has no labeled frames to graph (see showSeekbarHeaderRow).
   */
  showSeekbarHeader: boolean;
  /** Which frames stepping/playback/seekbar are confined to (#137). */
  navigationDomain: NavigationDomain;
  /**
   * Skip frames without images: while a `.pkg.slp` video can only show its
   * embedded frames (source video not loaded), the "all frames" scope steps,
   * plays and seeks between those frames only. On by default. Persisted.
   */
  snapToEmbeddedFrames: boolean;
  /**
   * Create local low-res scrub proxies for network (SMB/NAS) videos so
   * scrubbing stays smooth without re-reading the remote file each frame.
   * Desktop-only feature; off by default. Persisted.
   */
  scrubProxyEnabled: boolean;

  // === Video memory & read-ahead (lib/videoBuffers.ts; persisted) ===
  /**
   * Decoded frames each open compressed video (MP4, MOV, MKV, AVI…) keeps in
   * memory. Each is a full frame (width x height x 4 bytes), so this is the
   * main lever on one video's memory use.
   */
  videoFrameCacheSize: number;
  /**
   * Frames an MP4 reader decodes past the frame it was asked for, so stepping
   * forward from there is a cache hit.
   */
  videoDecodeLookahead: number;
  /** While playing, keep the reader decoding ahead of the playhead. */
  decodeAheadOnPlay: boolean;
  /** While stepping or playing, let a reader fetch the neighboring frames early (image sequences). */
  imageReadAhead: boolean;
  /** Memory a TIFF stack's reader may use for decoded pages, in MB. */
  tiffCacheMb: number;
  /**
   * Memory the frame caches of all open videos may use together, in MB. Past
   * it, the least recently viewed video's frames are freed first.
   */
  videoCacheBudgetMb: number;

  // === Image-features suggestions ROI (transient; session-only, NOT persisted) ===
  /**
   * Per-video crop region (source-frame pixels) used by the image-features
   * suggestion method to focus clustering on a field-of-view. Session-only,
   * like every other suggestion-generation parameter.
   */
  imageFeatureRois: Map<Video, CropRect>;
  /** True while the canvas is in ROI-draw mode (drag to set the region). */
  imageFeatureRoiDrawActive: boolean;
  /** Set (or clear, when `rect` is null) the current video's image-features ROI. */
  setImageFeatureRoi: (video: Video, rect: CropRect | null) => void;
  /** Toggle canvas ROI-draw mode. */
  setImageFeatureRoiDrawActive: (active: boolean) => void;
  /**
   * Reset the image-features ROI tool: exit draw-mode and drop ALL drawn
   * regions. The region is transient (used only while generating), so it is
   * cleared whenever the Image Features method/view is left.
   */
  resetImageFeatureRoi: () => void;

  // Per-instance visibility (transient; reset on frame change; NOT persisted)
  hiddenInstances: Set<Instance>;
  viewOnlyInstance: Instance | null;
  showNonVisibleOverride: Map<Instance, boolean>;
  // View-wide display choices (persisted app preferences; replace PyQt's
  // label-QC display modes, see migrateDisplayMode).
  /** Draw only the selected instance (the frame's first until one is selected). */
  showOnlySelectedInstance: boolean;
  /** Whose non-visible nodes Show Non-Visible Nodes draws. */
  nonVisibleNodesScope: NonVisibleNodesScope;
  // Desktop self-update channel (persisted app preference)
  updateChannel: UpdateChannel;
  // The branch the "dev" channel follows (persisted app preference)
  updateBranch: string;
  // What happens when a newer SLEAP is out (persisted app preference; see
  // appUpdateStore.ts's checkAndNotify)
  appInstallMode: AppInstallMode;
  // The last SLEAP version the startup notice was shown for (persisted), so
  // each version is announced once, like lastNotifiedSleapNnVersion.
  lastNotifiedAppUpdateVersion: string | null;
  // Whether the user has EVER manually picked a channel (persisted, sticky).
  // False on a fresh profile — that's the window where AppUpdateSection is
  // allowed to correct updateChannel's hardcoded "stable" default to match
  // whatever channel the running build actually is (detected from its own
  // version string), rather than showing "Stable" on a dev-channel install
  // that was never told otherwise. Once true, auto-detection never fires
  // again — an explicit choice always wins.
  updateChannelExplicitlySet: boolean;
  // Whether the user has EVER selected the "latest" channel (persisted,
  // sticky — sees latest's badge even after switching back to "stable").
  // Gates whether latestUpdateAvailable below contributes to the ambient
  // Environment badge: by default the badge only reflects "stable", so a
  // pre-release doesn't nag someone who never asked for anything but stable
  // releases; opting into "latest" once permanently earns it a say too.
  hasOptedIntoLatestChannel: boolean;
  // Whether the user has dismissed the "install packages" Environment badge
  // (uv missing, or sleap-nn not installed as a uv tool) — persisted, sticky.
  // Unlike hasOptedIntoLatestChannel this is an opt-OUT: someone who only
  // labels and never trains/infers genuinely doesn't need uv/sleap-nn, so
  // dismissing it should mean "never nag me about this again," not just
  // "not right now" (which the badge reappearing on next launch would imply).
  packagesSetupNudgeDismissed: boolean;
  // Help ▸ Share Usage Data (persisted). `null` until the user chooses: the
  // effective default is then "on, unless the browser asks not to be tracked"
  // — always read it through `usageDataEnabled()` (lib/analytics/consent.ts),
  // never as a plain boolean. Kept across Reset Preferences to Defaults: a
  // privacy choice is not a display setting, and a reset must never turn
  // sharing back on for someone who turned it off.
  shareUsageData: UsageDataPreference;
  // Whether the one-time notice explaining usage data has been shown
  // (persisted, sticky). Until it has, nothing is stored or sent (see
  // lib/analytics/client.ts `canSend`).
  usageDataNoticeSeen: boolean;
  // Whether a newer STABLE / LATEST release exists than the one currently
  // running — each checked once at startup against its own channel
  // regardless of updateChannel above, so a user on any channel (or just
  // behind) still gets nudged. Transient — NOT persisted, re-checked every
  // launch. Drives the blinking Environment badge (AppShell + WelcomeScreen),
  // gated by hasOptedIntoLatestChannel above for the "latest" half.
  stableUpdateAvailable: boolean;
  stableUpdateVersion: string | null;
  latestUpdateAvailable: boolean;
  latestUpdateVersion: string | null;

  // === Editing state ===
  instanceInitMethod: InstancePlacementMethod;
  /**
   * State of a node added to the skeleton on instances that already exist
   * (Skeleton panel ▸ New Node). `auto` follows the project's format. The
   * dialog remembers the last choice. Persisted.
   */
  newNodeState: NewNodeState;
  /**
   * Frames panel columns the user showed (true) or hid (false); a column not
   * listed keeps its default. Persisted.
   */
  framesPanelColumns: Record<string, boolean>;
  /** Log viewer toggles (training/inference logs). Persisted. */
  logViewerErrorsOnly: boolean;
  logViewerWrap: boolean;
  logViewerFollow: boolean;
  clipboardTrack: Track | null;
  clipboardInstance: Instance | null;

  // === Video path resolution (persisted preference) ===
  /**
   * Remembered video path prefix swaps (e.g. /root/vast → /Volumes/talmo),
   * learned when the user locates a missing video and reapplied on future opens
   * so projects from the same relocated root auto-resolve without re-locating.
   * Persisted; a deliberate superset of PyQt (see @/lib/videoPrefixSwaps). Read
   * via getState() — don't subscribe with a selector.
   */
  videoPrefixSwaps: VideoPrefixSwap[];

  // === Recent projects (persisted desktop history) ===
  /** Recently opened or saved desktop project files, newest first (persisted). */
  recentProjects: RecentProject[];

  // === Package export frame format (persisted preference) ===
  /**
   * The frame format last chosen in a package export dialog (Export Labels
   * Package, Extract Clip Labels Package): "png" (the default) or "jpg".
   * Persisted, so the dialogs open on the user's last choice. Read via
   * getState() — don't subscribe with a selector.
   */
  packageImageFormat: PackageImageFormat;
  /** The JPEG quality (1-100) last chosen with it (default 95). */
  packageJpegQuality: number;

  // === Remembered prompt answers + export defaults (persisted; see @/lib/promptDefaults) ===
  /** Converting a legacy-codec video so it plays: ask, or the remembered answer. */
  legacyVideoConvert: LegacyVideoAnswer;
  /** How an SLP format 3.0 file opens: ask, Edit (`keep`) or View only. */
  slpFormat3OpenAs: SlpFormat3OpenAnswer;
  /** A different .slp dropped onto an open project: ask, merge, or a new window. */
  slpDropOnProject: SlpDropAnswer;
  /** SLP format the export dialogs (SLP Copy, Labels Package, Upload) open on. */
  exportSlpVersion: SlpVersion;
  /** With SLP 2.x: save unlabeled points as absent, or refuse. */
  exportUnlabeledAs: UnlabeledAs;
  /** Frames a labels package holds by default (Export Labels Package, Upload). */
  exportPackageLevel: ExportPackageLevel;
  /** Export Clips ▸ Encoding (H.264 rate control, key frames, profile, encoder). */
  clipEncodeOptions: ClipEncodeOptions;
  /** Export Clip: open the clip (or its folder) when done (desktop). */
  clipOpenWhenDone: boolean;
  /** Extract Clip: open the new project when done (desktop). */
  extractClipOpenWhenDone: boolean;

  // === Labeling mode state (transient, not persisted) ===
  labelingMode: "select" | "place";
  placementNodeIdx: number | null;

  // === Skeleton-builder state (transient, not persisted) ===
  // Visual skeleton builder: place nodes on the canvas, then connect them into
  // edges. This is a pure scratch buffer -- the clicked node POSITIONS live
  // only here (never inserted into labels.labeledFrames), so no phantom labeled
  // instance is ever saved. The skeleton graph itself is persisted separately
  // via the existing skeleton commands. `builderPositions` is index-aligned to
  // `skeleton.nodes` and holds scene/source-coord positions (null = unplaced).
  skeletonBuildMode: boolean;
  skeletonBuildStage: "place" | "connect";
  builderPositions: ({ x: number; y: number } | null)[];
  /**
   * The skeleton's nodes/edges as they were when `enterSkeletonBuild` was
   * called — lets an unplanned exit (e.g. switching away from the Skeleton
   * panel mid-draw) offer to revert, without relying on the undo stack
   * (which may have other, unrelated commands interleaved). `null` outside
   * an active build session with unresolved unfinished-work state.
   */
  skeletonBuildEntrySnapshot: { nodes: Node[]; edges: Edge[] } | null;
  /**
   * Non-null → show the "keep or discard?" dialog for an unplanned exit that
   * left unfinished work (nodes/edges added since `skeletonBuildEntrySnapshot`
   * was taken). The value is what "Discard" reverts the skeleton to. Escape
   * and "Done" exits never set this — they're deliberate, so they stay quiet.
   */
  skeletonExitPrompt: { nodes: Node[]; edges: Edge[] } | null;

  // Top-down anchor-part picker (Training panel): click a node on the canvas
  // instead of typing its name. `pickRequestId` disambiguates which requester
  // a result belongs to when more than one head-config field could ask for a
  // pick (e.g. switching tabs mid-pick) — a requester only applies a result
  // whose id matches the one `startAnchorPick` returned it.
  pickingAnchor: boolean;
  pickRequestId: number;
  pickedAnchorNode: { nodeName: string; requestId: number } | null;

  /**
   * Whether a track swap (TransposeInstances) propagates forward to
   * subsequent frames instead of only the current one — a persisted
   * preference mirroring legacy SLEAP's "Propagate Track Labels" checkbox.
   * When on, the swap extends from the current frame to the end of the
   * video, or to the active seekbar frame range if one is selected.
   */
  propagateTrackLabels: boolean;
  /**
   * Multi-instance transpose picker: TransposeInstances can auto-pick the
   * pair to swap when a frame has exactly 2 instances, but can't guess with
   * 3+, so the user is asked to click-select exactly 2. `instanceSequencePick`
   * is non-null while picking is active, accumulating instances as they're
   * clicked; `instanceSequenceResult` holds the resolved pair once complete.
   * `instanceSequenceRequestId` disambiguates which pick a result belongs to
   * (same race-avoidance pattern as `pickRequestId` above) — a requester only
   * applies a result whose id matches the one `startInstanceSequencePick`
   * returned it.
   */
  instanceSequenceRequestId: number;
  instanceSequencePick: { requestId: number; seqLen: number; collected: Instance[] } | null;
  instanceSequenceResult: { instances: Instance[]; requestId: number } | null;
  /**
   * Persistent (not just hover-during-pick) crop preview for the currently
   * configured anchor — toggled from the Training panel to check "what would
   * this crop look like" without re-entering pick mode. `anchorPreviewNode`
   * is `null` while inactive; once active, `null` means "Auto" (bbox center)
   * and a string names the anchor node to preview.
   */
  anchorPreviewActive: boolean;
  anchorPreviewNode: string | null;
  /**
   * The actual configured/auto-computed crop size (in source-image px) for
   * the head whose "Preview crop on canvas" toggle is active — see
   * resolveEffectiveCropSize in lib/modelStats.ts. `null` while inactive, or
   * if no project is loaded yet to compute an Auto value from.
   */
  anchorPreviewCropSize: number | null;
  /**
   * Session-only "template layout": a snapshot of the node positions the user
   * DREW in the visual skeleton builder (IMAGE space, index-aligned to
   * `skeleton.nodes`), captured on the builder's Done. When set, the
   * center-based Add Instance placement methods (best / template /
   * force_directed) seed their geometry from this drawn layout instead of the
   * scrambled circle. Transient like the other build-mode fields (NOT in
   * PERSISTED_KEYS) — a fresh session starts back on the circle default.
   */
  skeletonTemplateLayout: ({ x: number; y: number } | null)[] | null;

  // === Frame range ===
  frameRange: [number, number] | null;
  hasFrameRange: boolean;

  // === Loading state ===
  isLoading: boolean;
  loadingMessage: string;
  /**
   * 0–100 determinate load progress for the overlay bar. Transient (not
   * persisted). Set via the 3rd arg of setLoading; reset to 0 when the overlay
   * is dismissed. Stays put across setLoading calls that omit a progress value
   * (e.g. "Locating videos…"), so the bar holds rather than jumping back.
   */
  loadingProgress: number;
  /**
   * When set, the loading overlay shows a Cancel button that calls it (e.g.
   * Export Labels Package). Cleared when the overlay is dismissed.
   */
  loadingCancel: (() => void) | null;

  // === Dialog state ===
  inferenceDialogOpen: boolean;
  newProjectDialogOpen: boolean;
  goToFrameDialogOpen: boolean;
  selectToFrameDialogOpen: boolean;
  deletePredictionsDialogOpen: boolean;
  mergeProjectDialogOpen: boolean;
  /** Path to auto-load into the Merge dialog when it opens (seeded by an .slp drop). */
  mergeProjectSeedPath: string | null;
  /** A file is being dragged over the app window (drives the drop-catcher overlay). */
  windowDragActive: boolean;
  addVideoUrlDialogOpen: boolean;
  exportClipDialogOpen: boolean;
  modelMetricsDialogOpen: boolean;
  sizeDistributionDialogOpen: boolean;
  labelQcDialogOpen: boolean;
  overlayModelsDialogOpen: boolean;
  exportPackageDialogOpen: boolean;
  /** Labels → Extract Clip options dialog: which variant is open, if any. */
  extractClipDialog: "clip" | "package" | null;
  labelingTipsDialogOpen: boolean;
  helpDialogOpen: boolean;
  menuSearchDialogOpen: boolean;
  /**
   * Predict ▸ Training… / Inference…: the panel's Full Configuration window
   * to open once that panel is showing (it owns the window; cleared there).
   */
  configDialogRequest: "training" | "inference" | null;
  diagnosticsDialogOpen: boolean;
  /** The Connect window (PR4b) — paired workers and every job on them. */
  connectWindowOpen: boolean;
  /** Which Connect view section to show when opening ConnectDialog (desktop). */
  connectWindowTab: "workers" | "this-computer";
  quitConfirmOpen: boolean;
  /** Running-remote-job prompt before stopping "Share This Computer"
   *  (see src/lib/managedWorkerStop.ts). */
  workerStopConfirmOpen: boolean;
  workerStopRunningJobs: number;
  workerStopContext: "stop" | "restart" | "quit" | "update" | "other";
  workerStopCanLetFinish: boolean;
  workerStopJobsUncertain: boolean;

  // === Getting-started tutorial (transient, not persisted) ===
  tutorialActive: boolean;
  tutorialStepIndex: number;
  /**
   * Resolved once in `startTutorial` (see `buildTutorialSteps`), so it isn't
   * re-derived mid-run.
   */
  tutorialSteps: TutorialStep[];
  /**
   * Furthest `tutorialStepIndex` reached so far this run (only advanced by
   * `advanceTutorialStep`, never by `previousTutorialStep`). Lets
   * `TutorialOverlay` tell "stepped back to re-read a step already cleared"
   * apart from "still working on the current frontier step" — a step below
   * this mark doesn't need its real-world action redone to move forward again.
   */
  tutorialHighestStepIndex: number;
  /**
   * Set when the last step completes (not on Exit), so `TutorialOverlay`
   * shows the completion card; cleared by `dismissTutorialCompletion` or a
   * new `startTutorial`.
   */
  tutorialCompleted: boolean;
  /**
   * `sidebarMultiPanel` as it was when the tutorial started, or null when no
   * tutorial is running. The tutorial runs in single-panel mode — with several
   * panels stacked, the one it opens for a step can sit far from the highlight
   * ring, which reads as the ring pointing at the wrong thing. Restored on exit
   * or completion, since `sidebarMultiPanel` is a persisted user preference.
   */
  tutorialSavedMultiPanel: boolean | null;

  // === Area delete mode ===
  areaDeleteMode: boolean;

  // === Bounding boxes ===
  /** Box tool: dragging on the canvas draws a new user bounding box. */
  bboxDrawMode: boolean;
  /** Index into the current frame's `bboxes` of the selected box, or null. */
  selectedBboxIdx: number | null;
  /**
   * A box to select once its frame is on screen (after the frame-change clear
   * of `selectedBboxIdx`), e.g. a row of the SAM queue table. Cleared then.
   */
  bboxToSelect: BoundingBox | null;
  /** Box tool: segment each new box with SAM and add the mask. Persisted. */
  samForBoxes: boolean;
  /**
   * SAM boxes are sent as they're drawn, instead of waiting for Segment in the
   * AI labeling panel (lib/sam/samQueue.ts). Persisted.
   */
  samAutoRun: boolean;
  /**
   * Where SAM runs on desktop: sleap-nn on this computer (SAM3's no-sign-in
   * ONNX files, a batch per Segment) or the in-app WebGPU worker. The browser
   * always uses WebGPU. Persisted.
   */
  samBackendChoice: "sleap-nn" | "webgpu";

  // === Segmentation masks ===
  /** ROI tool (O): clicks on the canvas draw a vector ROI (lib/polygonTools.ts). */
  polygonToolMode: boolean;
  /**
   * Mask brush or eraser: dragging on the canvas paints into, or erases from,
   * the selected mask (the brush starts a new mask when none is selected).
   */
  maskPaintTool: "brush" | "eraser" | null;
  /** Brush / eraser diameter (a square tip's side), in frame pixels. Persisted. */
  brushSize: number;
  /** Brush / eraser tip: round or square. Persisted. */
  brushShape: BrushShape;
  /**
   * Category of new masks from the brush and polygon ("" for none). Each new
   * mask is named as its next instance on the frame ("mouse 2").
   */
  maskCategory: string;
  /** Index into the current frame's `masks` of the selected mask, or null. */
  selectedMaskIdx: number | null;
  /** Mask under the pointer in the Masks list, highlighted on the canvas. */
  hoveredMaskIdx: number | null;
  /**
   * The canvas color of each mask on the current frame (index-aligned with
   * `masks`; null where a mask isn't drawn), so the Masks list's swatches match.
   * Published by VideoPlayer.
   */
  maskSwatches: ([number, number, number] | null)[];

  // === Vector ROIs (polygon tool) ===
  /** What the polygon tool draws: a closed polygon or an open polyline. Persisted. */
  roiShape: RoiShape;
  /**
   * New ROIs are static (on the whole video, shown on every frame, as in
   * labelroi) rather than on the current frame only. Persisted.
   */
  roiWholeVideo: boolean;
  /** Draw ROIs (static and frame) on the canvas. Persisted. */
  showRois: boolean;
  /** The selected ROI ({@link RoiKey}: static or current-frame, by index), or null. */
  selectedRoiKey: RoiKey | null;
  /** ROI under the pointer in the ROI list, highlighted on the canvas. */
  hoveredRoiKey: RoiKey | null;
  /** Each drawn ROI's canvas color, by key, for the ROI list's swatches. Published by VideoPlayer. */
  roiSwatches: Record<RoiKey, [number, number, number]>;
  /** Width and height of the displayed frame image (crop size for a cropped video). Published by VideoPlayer. */
  displayedFrameSize: [number, number];
  /** Labels › Bounding Boxes › Boxes from Poses dialog. */
  bboxFromPosesOpen: boolean;
  /** Predict › Evaluate Box Predictions dialog (sleap-nn eval --match_method bbox). */
  boxEvaluationOpen: boolean;
  /** Predict › Detect Boxes dialog (sleap-nn detect-boxes). */
  detectBoxesOpen: boolean;
  /** Category given to boxes drawn with the Box tool (#659); null = none. */
  defaultBboxCategory: string | null;
  /** Labels › Bounding Boxes › Box Categories dialog. */
  boxCategoriesOpen: boolean;
  /** While that dialog is open: the padding to preview on the canvas, else null. */
  bboxPosePreviewPadding: number | null;
  /** With `bboxPosePreviewPadding`: the dialog also boxes predicted instances. */
  bboxPosePreviewIncludePredicted: boolean;
  /** Labels › Masks › Masks from Poses dialog. */
  maskFromPosesOpen: boolean;
  /** While that dialog is open: the settings to preview on the canvas, else null. */
  maskPosePreview: PoseMaskSettings | null;
  /** With `maskPosePreview`: the dialog also makes masks for predicted instances. */
  maskPosePreviewIncludePredicted: boolean;

  // === Debug ===
  debugMode: boolean;

  // === Overlay version ===
  overlayVersion: number;

  // Bumped when a video's backend loads late (deferred embedded backend, opened
  // on first view) so the seekbar/status bar re-read the now-corrected
  // `video.shape[0]` (true source frame count vs. the JSON-seeded stand-in).
  videoRevision: number;

  // Bumped when a background scrub-proxy build hot-swaps `video.backend`
  // (scrub-proxy v2 Thread C). VideoPlayer's frame-load effect depends on it so
  // it re-reads the current frame from the freshly-swapped (frame-exact) proxy.
  backendSwapNonce: number;

  // === Actions ===
  setLabels: (
    labels: Labels,
    filename?: string,
    projectPath?: string,
    projectFile?: File | null,
    projectFileHandle?: FileSystemFileHandle | null
  ) => void;
  setVideo: (video: Video) => void;
  markVideoUpdated: () => void;
  bumpBackendSwapNonce: () => void;
  /**
   * `snap`: a free seek (go to frame, first/last frame) that lands on the
   * nearest embedded frame while "Skip frames without images" applies. Jumps to
   * a specific frame that has data (labeled frame, suggestion) leave it off.
   */
  setFrameIdx: (idx: number, opts?: { keepPlaying?: boolean; snap?: boolean }) => void;
  incrementFrameIdx: (step: number, opts?: { keepPlaying?: boolean }) => void;
  setIsPlaying: (playing: boolean) => void;
  togglePlay: () => void;
  setNavigationDomain: (mode: NavigationDomain) => void;
  cycleNavigationDomain: () => void;
  setScrubProxyEnabled: (enabled: boolean) => void;
  setInstanceHidden: (instance: Instance, hidden: boolean) => void;
  setViewOnlyInstance: (instance: Instance | null) => void;
  setInstanceInvisibleOverride: (instance: Instance, value: boolean | undefined) => void;
  /** Pick whose non-visible nodes are drawn; turns Show Non-Visible Nodes on,
   *  since picking whose to show only makes sense with them shown. */
  setNonVisibleNodesScope: (scope: NonVisibleNodesScope) => void;
  setUpdateChannel: (channel: UpdateChannel) => void;
  dismissPackagesSetupNudge: () => void;
  setStableUpdateInfo: (available: boolean, version: string | null) => void;
  setLatestUpdateInfo: (available: boolean, version: string | null) => void;
  /** Remember a learned video path prefix swap (deduped, newest-first, capped). */
  addVideoPrefixSwap: (swap: VideoPrefixSwap) => void;
  /** Forget one remembered video path fix (Preferences ▸ Files & export). */
  removeVideoPrefixSwap: (swap: VideoPrefixSwap) => void;
  /** Forget every remembered video path fix. */
  clearVideoPrefixSwaps: () => void;
  /** Record a desktop project file path in the recent projects list (deduped, newest-first, capped). */
  addRecentProject: (path: string) => void;
  /**
   * Remove a project path from the recent projects list. By default (an
   * explicit user Remove) the desktop's trusted-project record forgets it too;
   * pass `{ forgetTrust: false }` for automatic removals (file not found), so a
   * project on a disconnected drive stays re-grantable once it is back.
   */
  removeRecentProject: (path: string, opts?: { forgetTrust?: boolean }) => void;
  /** Clear all entries from the recent projects list. */
  clearRecentProjects: () => void;
  resetInstanceVisibility: () => void;
  setInstance: (instance: Instance | null) => void;
  setMergePartner: (instance: Instance | null) => void;
  setLabeledFrame: (frame: LabeledFrame | null) => void;
  setMarkedFrame: (marked: { video: Video; frameIdx: number } | null) => void;
  resetView: () => void;
  /**
   * The user set the canvas view by hand: the Alt+drag zoom box (`view`), or
   * Alt+double-click (`null` = reset to the default view, via `resetView`).
   * Turns off the zoom modes that would snap the view back on the next frame
   * (Fit View to Instances, a pending Fit View to Selection). The one place to
   * clear any further zoom mode (e.g. #481's follow-selection / actual size).
   */
  setViewFromUser: (view: { zoom: number; panX: number; panY: number } | null) => void;

  /**
   * Turn one of View's zoom modes on or off. Fit View to Instances, Fit View
   * to Selection and Actual Size (1:1) are mutually exclusive, as in PyQt:
   * turning one on turns the other two off. Turning Actual Size off resets
   * the view (PyQt `clearZoom`).
   */
  setZoomMode: (mode: ZoomMode, on: boolean) => void;
  markChanged: () => void;
  touchFrame: () => void;
  clearChanges: () => void;
  /** Set a per-track color override (hex) for the active project. Local viewing
   * preference — persisted, never written into the `.slp`. */
  setTrackColor: (trackName: string, hex: string) => void;
  /** Remember the frame format chosen in a package export dialog. */
  setPackageImage: (image: PackageImageOptions) => void;
  /** Clear a track's color override → it reverts to the positional palette color. */
  resetTrackColor: (trackName: string) => void;
  /** Migrate a track's color override across a rename (called by SetTrackName). */
  renameTrackColor: (oldName: string, newName: string) => void;
  setLoading: (loading: boolean, message?: string, progress?: number) => void;
  setLoadingCancel: (cancel: (() => void) | null) => void;
  setInferenceDialogOpen: (open: boolean) => void;
  setNewProjectDialogOpen: (open: boolean) => void;
  setGoToFrameDialogOpen: (open: boolean) => void;
  setSelectToFrameDialogOpen: (open: boolean) => void;
  setDeletePredictionsDialogOpen: (open: boolean) => void;
  setMergeProjectDialogOpen: (open: boolean) => void;
  setMergeProjectSeedPath: (path: string | null) => void;
  setWindowDragActive: (active: boolean) => void;
  setAddVideoUrlDialogOpen: (open: boolean) => void;
  setExportClipDialogOpen: (open: boolean) => void;
  setModelMetricsDialogOpen: (open: boolean) => void;
  setSizeDistributionDialogOpen: (open: boolean) => void;
  setLabelQcDialogOpen: (open: boolean) => void;
  setOverlayModelsDialogOpen: (open: boolean) => void;
  setExportPackageDialogOpen: (open: boolean) => void;
  setExtractClipDialog: (variant: "clip" | "package" | null) => void;
  setLabelingTipsDialogOpen: (open: boolean) => void;
  setHelpDialogOpen: (open: boolean) => void;
  setDiagnosticsDialogOpen: (open: boolean) => void;
  setConnectWindowOpen: (open: boolean, tab?: "workers" | "this-computer") => void;
  setConnectWindowTab: (tab: "workers" | "this-computer") => void;
  setMenuSearchDialogOpen: (open: boolean) => void;
  /** Start the getting-started tutorial from its first step. */
  startTutorial: () => void;
  /** Stop the tutorial at any point (Exit button). */
  exitTutorial: () => void;
  /** Advance to the next tutorial step; past the last one, end the tutorial and show the completion card. */
  advanceTutorialStep: () => void;
  /** Put `sidebarMultiPanel` back to what it was before `startTutorial`; a no-op if nothing is saved. */
  restoreTutorialMultiPanel: () => void;
  /** Go back to the previous tutorial step; a no-op on the first step. */
  previousTutorialStep: () => void;
  /** Close the "Tutorial complete" card. */
  dismissTutorialCompletion: () => void;
  enterPlacementMode: () => void;
  exitPlacementMode: () => void;

  // Skeleton-builder actions (scratch buffer; see field docs above).
  enterSkeletonBuild: () => void;
  /**
   * `promptIfUnfinished`: when true and the skeleton's nodes/edges changed
   * since `enterSkeletonBuild`, sets `skeletonExitPrompt` instead of quietly
   * discarding that info — for an unplanned exit (e.g. leaving the Skeleton
   * panel) where the user hasn't explicitly said "I'm done" or "cancel"
   * (Escape/Done omit this so they stay quiet, as before).
   */
  exitSkeletonBuild: (opts?: { promptIfUnfinished?: boolean }) => void;
  /** Resolve the "keep or discard?" prompt: `keep === false` reverts the
   * skeleton to `skeletonExitPrompt`'s snapshot. Always clears the prompt. */
  resolveSkeletonExitPrompt: (keep: boolean) => void;
  setSkeletonBuildStage: (stage: "place" | "connect") => void;
  setBuilderPosition: (
    nodeIdx: number,
    p: { x: number; y: number } | null
  ) => void;
  syncBuilderPositions: () => void;
  /**
   * Snapshot the current `builderPositions` into `skeletonTemplateLayout` (a
   * distinct array copy). Empty positions → `null`. Called on the builder's
   * Done so the drawn layout becomes the session seed for Add Instance.
   */
  captureSkeletonTemplateLayout: () => void;
  /** Discard the captured template layout (back to the circle default). */
  clearSkeletonTemplateLayout: () => void;
  /**
   * Make `skeleton` (one of `labels.skeletons`) the active skeleton. Not an
   * edit: no undo entry, no unsaved-changes flag. Leaves the visual builder
   * and drops the drawn template layout (it belongs to the old skeleton).
   */
  setActiveSkeleton: (skeleton: Skeleton) => void;
  /**
   * Keep the active skeleton valid after undo/redo: if it is no longer in
   * `labels.skeletons` (e.g. "Add skeleton" was undone), fall back to the first.
   */
  reconcileActiveSkeleton: () => void;

  // Anchor-part picker actions (see field docs above). `startAnchorPick`
  // returns the new request id so the requester can match it against
  // `pickedAnchorNode` later without racing a different requester's pick.
  startAnchorPick: () => number;
  cancelAnchorPick: () => void;
  resolveAnchorPick: (nodeName: string) => void;
  clearPickedAnchorNode: () => void;

  // Multi-instance transpose picker actions (see field docs above).
  // `startInstanceSequencePick` returns the new request id so the requester
  // can match it against `instanceSequenceResult` later.
  startInstanceSequencePick: (seqLen: number) => number;
  pushInstanceSequencePick: (instance: Instance) => void;
  cancelInstanceSequencePick: () => void;
  clearInstanceSequenceResult: () => void;

  /** Show/update the persistent anchor crop preview (see field docs above). */
  setAnchorPreview: (nodeName: string | null, cropSize: number | null) => void;
  /** Hide the persistent anchor crop preview. */
  clearAnchorPreview: () => void;
  togglePanelVisibility: (panelId: string) => void;
  resetPanels: () => void;
  /** Rail click: uncollapse the column and open `panelId` if it's collapsed;
   *  otherwise toggle `panelId` in/out of the open stack. */
  togglePanelOpen: (panelId: string) => void;
  /** Ensure `panelId` is open + expanded and the column uncollapsed (used by
   *  menus that jump to a specific panel, e.g. Training/Inference). */
  openPanel: (panelId: string) => void;
  /** Close a section (✕): remove it from the open stack. */
  closePanel: (panelId: string) => void;
  /** Toggle a section's body between expanded and header-only (chevron). */
  toggleSectionCollapsed: (panelId: string) => void;
  /** Enable/disable multi-panel mode; disabling trims the stack to one panel. */
  setSidebarMultiPanel: (enabled: boolean) => void;
  toggle: (key: keyof AppState) => void;
  set: <K extends keyof AppState>(key: K, value: AppState[K]) => void;
  bumpOverlayVersion: () => void;
}

/** View ▸ zoom modes that keep applying as you move around (see `setZoomMode`). */
export type ZoomMode = "fit" | "followSelection" | "actualSize";

/** The localStorage key the preferences are saved under. */
export const PREFERENCES_STORAGE_KEY = "sleap-app-preferences";

/** Keys persisted to localStorage for user preferences. */
export const PERSISTED_KEYS: (keyof AppState)[] = [
  "palette",
  "edgeStyle",
  "markerSize",
  "poseOpacity",
  "maskOpacity",
  "roiShape",
  "roiWholeVideo",
  "samForBoxes",
  "samAutoRun",
  "samBackendChoice",
  "brushSize",
  "brushShape",
  "nodeLabelSize",
  "showLabels",
  "showEdges",
  "showBboxes",
  "showCentroids",
  "inferenceSettings",
  "runJobsOn",
  "trainingDefaults",
  "modelExportDefaults",
  "qcDefaultSettings",
  "showPoseBboxes",
  "poseBboxPadding",
  "poseBboxIncludePredicted",
  "showMasks",
  "poseMaskSettings",
  "showRois",
  "showNonVisibleNodes",
  "showCrosshair",
  "colorPredicted",
  "showTrackNames",
  "showTrackScore",
  "showMeanNodeScore",
  ...POSE_STYLE_KEYS,
  "showLabelingHints",
  "hasSeenLabelingHintsPrompt",
  "trailLength",
  "mediumStepSize",
  "largeStepSize",
  "shortcutOverrides",
  "trailNode",
  "trailAlpha",
  "trailFade",
  "trailWidth",
  "temporalLoupe",
  "neighborFramesEarlier",
  "neighborFramesLater",
  "temporalWindow",
  "insetSize",
  "insetZoom",
  "showInset",
  "fullConfigView",
  "defaultToPan",
  "defaultToPanExplicitlySet",
  "scrollWheelAction",
  "seekbarHeaderGraph",
  "seekbarHeaderReduction",
  "seekbarHeaderHeight",
  "seekbarTracksHeight",
  "showSeekbarHeader",
  "navigationDomain",
  "snapToEmbeddedFrames",
  "scrubProxyEnabled",
  "videoFrameCacheSize",
  "videoDecodeLookahead",
  "decodeAheadOnPlay",
  "imageReadAhead",
  "tiffCacheMb",
  "videoCacheBudgetMb",
  "showOnlySelectedInstance",
  "nonVisibleNodesScope",
  "updateChannel",
  "updateBranch",
  "appInstallMode",
  "lastNotifiedAppUpdateVersion",
  "updateChannelExplicitlySet",
  "hasOptedIntoLatestChannel",
  "packagesSetupNudgeDismissed",
  "shareUsageData",
  "usageDataNoticeSeen",
  "videoPrefixSwaps",
  "recentProjects",
  "packageImageFormat",
  "packageJpegQuality",
  "legacyVideoConvert",
  "slpFormat3OpenAs",
  "slpDropOnProject",
  "exportSlpVersion",
  "exportUnlabeledAs",
  "exportPackageLevel",
  "clipEncodeOptions",
  "clipOpenWhenDone",
  "extractClipOpenWhenDone",
  // Layout + scale persistence (PyQt saveState/restoreState parity).
  "panelOrder",
  "hiddenPanels",
  "sidebarCollapsed",
  "sidebarSide",
  "sidebarOpenPanels",
  "sidebarCollapsedSections",
  "sidebarMultiPanel",
  "uiScale",
  "sidebarPanelWidth",
  "sidebarSectionWeights",
  "propagateTrackLabels",
  "trackColorOverrides",
  // Settings that used to reset on every reload (see persistedUiState.ts).
  "distinctlyColor",
  "instanceInitMethod",
  "playbackSpeed",
  "playbackFps",
  "newNodeState",
  "framesPanelColumns",
  "logViewerErrorsOnly",
  "logViewerWrap",
  "logViewerFollow",
];

/**
 * Resolve the persisted navigation mode, migrating the pre-tri-state
 * `navigateLabeledOnly` boolean (#137) to the `navigationDomain` enum. An
 * explicit persisted `navigationDomain` always wins.
 */
export function navigationDomainFromPersisted(p: {
  navigationDomain?: string;
  navigateLabeledOnly?: boolean;
}): NavigationDomain {
  const valid: NavigationDomain[] = ["all", "labeled", "suggested", "imaged"];
  if (p.navigationDomain && (valid as string[]).includes(p.navigationDomain)) {
    return p.navigationDomain as NavigationDomain;
  }
  // Migrate the pre-tri-state boolean; unknown/corrupt values fall back to "all".
  return p.navigateLabeledOnly ? "labeled" : "all";
}

/**
 * Resolve the persisted pan-mode preference. Pan became the default after
 * select mode had been: every older store holds `defaultToPan` (it was saved
 * whether or not the user touched it), so an old `false` can't be told apart
 * from "never changed" and takes the new default, while an old `true` was a
 * choice and stays (it's the default now anyway). Once the user changes the
 * setting, `defaultToPanExplicitlySet` is saved with it and the stored value
 * wins.
 *
 * Why a flag set on change, not a "migrated" marker set on load: a saving
 * window only writes the fields it changed (crossWindowStorage), so a value
 * rewritten while loading is never saved. The stale stored `false` stays in
 * place and is read as "never changed" each launch until the user picks.
 */
export function defaultToPanFromPersisted(p: {
  defaultToPan?: unknown;
  defaultToPanExplicitlySet?: unknown;
}): boolean {
  if (p.defaultToPanExplicitlySet === true && typeof p.defaultToPan === "boolean") return p.defaultToPan;
  return true;
}

export const useAppStore = create<AppState>()(
  subscribeWithSelector(
    persist(
    immer((set, get) => ({
      // Project state
      labels: null,
      filename: null,
      projectPath: null,
      projectFile: null,
      projectFileHandle: null,
      hasChanges: false,
      editSeq: 0,
      trackColorOverrides: {},
      labelsDraftPath: null,
      pendingExport: false,
      projectLoaded: false,
      quickOpenMedia: null,

      // Selection state
      video: null,
      frameIdx: 0,
      instance: null,
      mergePartner: null,
      labeledFrame: null,
      skeleton: null,
      lastInteractedFrame: null,
      markedFrame: null,
      frameInteractionStack: [],

      // UI layout state
      uiScale: 1,
      sidebarCollapsed: false,
      sidebarSide: "right",
      sidebarOpenPanels: [...DEFAULT_OPEN_PANELS],
      sidebarCollapsedSections: [],
      sidebarMultiPanel: true,
      panelOrder: [...DEFAULT_PANEL_ORDER],
      hiddenPanels: [],
      sidebarPanelWidth: SIDEBAR_WIDTH_DEFAULT,
      sidebarSectionWeights: {},

      // View state
      showInstances: true,
      showLabels: true,
      showEdges: true,
      showBboxes: true,
      showCentroids: true,
      inferenceSettings: null,
      runJobsOn: DEFAULT_RUN_JOBS_ON,
      trainingDefaults: { ...DEFAULT_TRAINING_DEFAULTS },
      modelExportDefaults: { ...DEFAULT_MODEL_EXPORT },
      qcDefaultSettings: null,
      showPoseBboxes: false,
      poseBboxPadding: 0,
      poseBboxIncludePredicted: false,
      showMasks: true,
      // DEFAULT_POSE_MASK_SETTINGS (poseMasks.ts), inlined to keep sleap-io.js out of the store's imports.
      poseMaskSettings: { method: "shapes", nodeRadius: 10, edgeRadius: 6, hullRadius: 10, quadSegs: 8 },
      showRois: true,
      showNonVisibleNodes: true,
      visibleSceneRect: null,
      showCrosshair: false,
      edgeStyle: "Line" as EdgeStyle,
      fit: false,
      fitSelection: false,
      followSelection: false,
      actualSize: false,
      resetViewNonce: 0,
      userView: null,
      userViewNonce: 0,
      colorPredicted: false,
      showMeanNodeScore: false,
      ...POSE_STYLE_DEFAULTS,
      showTrackNames: true,
      showTrackScore: false,
      showLabelingHints: true,
      hasSeenLabelingHintsPrompt: false,
      overlayModelOutputs: false,
      overlayModelPaths: [],
      defaultToPan: true,
      defaultToPanExplicitlySet: false,
      scrollWheelAction: "zoom" as ScrollWheelAction,
      palette: "standard",
      distinctlyColor: "auto" as ColorTarget,
      markerSize: 4,
      poseOpacity: 100,
      maskOpacity: 35,
      nodeLabelSize: 12,
      insetSize: 400,
      insetZoom: 2,
      showInset: true,
      fullConfigView: "full",
      trailLength: 0,
      trailShade: "Normal",
      mediumStepSize: STEP_SIZES.medium,
      largeStepSize: STEP_SIZES.large,
      shortcutOverrides: {},
      shortcutCaptureActive: false,
      // PyQt prefs.py defaults.
      trailNode: "centroid",
      trailAlpha: 1,
      trailFade: true,
      trailWidth: 4,
      temporalLoupe: false,
      neighborFramesEarlier: true,
      neighborFramesLater: true,
      temporalWindow: 2,
      lutMin: 0,
      lutMax: 255,
      lutGamma: 1,
      lutInvert: false,
      intensityDtype: "uint8" as PixelDtype,
      intensityDefault: [0, 255] as IntensityWindow,
      frameHistogram: null,
      frameLoading: false,
      isScrubbing: false,
      isPlaying: false,
      playbackSpeed: 1,
      playbackFps: "video" as PlaybackFps,
      colormap: "grayscale",
      rotation: 0 as 0 | 90 | 180 | 270,
      seekbarHeaderGraph: "instance-count" as StatisticGraphType,
      seekbarHeaderReduction: "sum" as Reduction,
      seekbarHeaderHeight: SEEKBAR_HEADER_DEFAULT_HEIGHT,
      seekbarTracksHeight: 0, // 0 = auto-size to track count
      showSeekbarHeader: true,
      navigationDomain: "all" as NavigationDomain,
      snapToEmbeddedFrames: true,
      scrubProxyEnabled: false,
      // The per-video sizes are sleap-io.js's own defaults; the total is this
      // app's (see lib/videoBuffers.ts).
      videoFrameCacheSize: 120,
      videoDecodeLookahead: 60,
      decodeAheadOnPlay: true,
      imageReadAhead: true,
      tiffCacheMb: 256,
      videoCacheBudgetMb: 2048,

      // Per-instance visibility (transient) + view-wide display choices (persisted)
      hiddenInstances: new Set<Instance>(),
      viewOnlyInstance: null,
      showNonVisibleOverride: new Map<Instance, boolean>(),
      showOnlySelectedInstance: false,
      nonVisibleNodesScope: "all",
      updateChannel: "stable",
      updateBranch: DEFAULT_DEV_BRANCH,
      appInstallMode: "notify",
      lastNotifiedAppUpdateVersion: null,
      updateChannelExplicitlySet: false,
      hasOptedIntoLatestChannel: false,
      packagesSetupNudgeDismissed: false,
      shareUsageData: null,
      usageDataNoticeSeen: false,
      stableUpdateAvailable: false,
      stableUpdateVersion: null,
      latestUpdateAvailable: false,
      latestUpdateVersion: null,

      // Editing state
      instanceInitMethod: "best" as InstancePlacementMethod,
      newNodeState: "auto" as NewNodeState,
      framesPanelColumns: {},
      logViewerErrorsOnly: false,
      logViewerWrap: true,
      logViewerFollow: true,
      clipboardTrack: null,
      clipboardInstance: null,

      // Video path resolution (persisted preference)
      videoPrefixSwaps: [] as VideoPrefixSwap[],

      // Recent projects (persisted desktop history)
      recentProjects: [] as RecentProject[],

      // Package export frame format (persisted preference)
      packageImageFormat: DEFAULT_PACKAGE_IMAGE.format,
      packageJpegQuality: DEFAULT_PACKAGE_IMAGE.quality,

      // Remembered prompt answers + export defaults (persisted preferences)
      legacyVideoConvert: "ask" as LegacyVideoAnswer,
      slpFormat3OpenAs: "ask" as SlpFormat3OpenAnswer,
      slpDropOnProject: "ask" as SlpDropAnswer,
      exportSlpVersion: "auto" as SlpVersion,
      exportUnlabeledAs: "absent" as UnlabeledAs,
      exportPackageLevel: "training" as ExportPackageLevel,
      clipEncodeOptions: DEFAULT_CLIP_ENCODE_OPTIONS,
      clipOpenWhenDone: true,
      extractClipOpenWhenDone: true,

      // Labeling mode state (transient)
      labelingMode: "select" as "select" | "place",
      placementNodeIdx: null as number | null,

      // Skeleton-builder state (transient scratch buffer)
      skeletonBuildMode: false,
      skeletonBuildStage: "place" as "place" | "connect",
      builderPositions: [] as ({ x: number; y: number } | null)[],
      skeletonBuildEntrySnapshot: null as { nodes: Node[]; edges: Edge[] } | null,
      skeletonExitPrompt: null as { nodes: Node[]; edges: Edge[] } | null,
      skeletonTemplateLayout: null as ({ x: number; y: number } | null)[] | null,

      // Anchor-part picker (transient)
      pickingAnchor: false,
      pickRequestId: 0,
      pickedAnchorNode: null as { nodeName: string; requestId: number } | null,
      anchorPreviewActive: false,
      anchorPreviewNode: null as string | null,
      anchorPreviewCropSize: null as number | null,

      // Track-swap propagation preference + multi-instance transpose picker
      propagateTrackLabels: false,
      instanceSequenceRequestId: 0,
      instanceSequencePick: null as { requestId: number; seqLen: number; collected: Instance[] } | null,
      instanceSequenceResult: null as { instances: Instance[]; requestId: number } | null,

      // Frame range
      frameRange: null,
      hasFrameRange: false,

      // Loading state
      isLoading: false,
      loadingMessage: "",
      loadingProgress: 0,
      loadingCancel: null,

      // Dialog state
      inferenceDialogOpen: false,
      newProjectDialogOpen: false,
      goToFrameDialogOpen: false,
      selectToFrameDialogOpen: false,
      deletePredictionsDialogOpen: false,
      mergeProjectDialogOpen: false,
      mergeProjectSeedPath: null,
      windowDragActive: false,
      addVideoUrlDialogOpen: false,
      exportClipDialogOpen: false,
      modelMetricsDialogOpen: false,
      sizeDistributionDialogOpen: false,
      labelQcDialogOpen: false,
      overlayModelsDialogOpen: false,
      exportPackageDialogOpen: false,
      extractClipDialog: null,
      labelingTipsDialogOpen: false,
      helpDialogOpen: false,
      menuSearchDialogOpen: false,
      configDialogRequest: null,
      diagnosticsDialogOpen: false,
      connectWindowOpen: false,
      connectWindowTab: "workers",
      quitConfirmOpen: false,
      workerStopConfirmOpen: false,
      workerStopRunningJobs: 0,
      workerStopContext: "stop",
      workerStopCanLetFinish: true,
      workerStopJobsUncertain: false,

      tutorialActive: false,
      tutorialStepIndex: 0,
      tutorialSteps: [],
      tutorialHighestStepIndex: 0,
      tutorialCompleted: false,
      tutorialSavedMultiPanel: null,

      // Area delete mode
      areaDeleteMode: false,
      bboxDrawMode: false,
      selectedBboxIdx: null,
      bboxToSelect: null,
      samForBoxes: false,
      samAutoRun: false,
      samBackendChoice: "sleap-nn",
      polygonToolMode: false,
      maskPaintTool: null,
      brushSize: 16,
      brushShape: "round" as BrushShape,
      maskCategory: "",
      selectedMaskIdx: null,
      hoveredMaskIdx: null,
      maskSwatches: [],
      roiShape: "polygon" as RoiShape,
      roiWholeVideo: true,
      selectedRoiKey: null,
      hoveredRoiKey: null,
      roiSwatches: {},
      displayedFrameSize: [0, 0] as [number, number],
      bboxFromPosesOpen: false,
      boxEvaluationOpen: false,
      detectBoxesOpen: false,
      defaultBboxCategory: null,
      boxCategoriesOpen: false,
      bboxPosePreviewPadding: null,
      bboxPosePreviewIncludePredicted: false,
      maskFromPosesOpen: false,
      maskPosePreview: null,
      maskPosePreviewIncludePredicted: false,

      // Debug
      debugMode: false,

      // Overlay version (bumped to force re-render)
      overlayVersion: 0,
      videoRevision: 0,
      backendSwapNonce: 0,

      // Actions
      setLabels: (labels, filename, projectPath, projectFile, projectFileHandle) => {
        set((state) => {
          state.labels = labels;
          state.filename = filename ?? null;
          state.projectPath = projectPath ?? null;
          state.projectFile = projectFile ?? null;
          state.projectFileHandle = projectFileHandle ?? null;
          state.projectLoaded = true;
          state.hasChanges = false;
          // Only openMedia.ts marks a project as opened-from-media, after this.
          state.quickOpenMedia = null;
          // A newly-loaded project has no labels draft yet (and no stale one
          // from a previous project) — the first large-pkg ⌘S writes one.
          state.labelsDraftPath = null;
          state.pendingExport = false;

          // A clip selected in the previous project means nothing here.
          state.frameRange = null;
          // A new project starts paused, whatever the previous one was doing.
          state.isPlaying = false;

          // Set first video and skeleton
          if (labels.videos.length > 0) {
            state.video = labels.videos[0];
          }
          if (labels.skeletons.length > 0) {
            state.skeleton = labels.skeletons[0];
          }
          // A pkg.slp video showing only its embedded frames opens on the first.
          state.frameIdx = snapSeekTarget(
            labels.videos[0] ?? null,
            state.navigationDomain,
            state.snapToEmbeddedFrames,
            0
          );
          state.instance = null;
          state.labeledFrame = null;
          // setLabels sets video/frame directly (not via setVideo), so drop any
          // stale identity-keyed transients from the previous project.
          clearTransientVisibility(state);
        });
        // Prune this project's color overrides for tracks that no longer exist
        // (e.g. deleted between sessions). Uses committed (plain) state; no-op
        // when nothing is stale.
        const s = get();
        const key = resolveProjectKey(s.projectPath, s.filename);
        const validNames = (labels.tracks ?? []).map((t) => t.name);
        const pruned = pruneTrackColorOverrides(s.trackColorOverrides, key, validNames);
        if (pruned !== s.trackColorOverrides) {
          set((state) => {
            state.trackColorOverrides = pruned;
          });
        }
      },

      setVideo: (video) =>
        set((state) => {
          if (video !== state.video) {
            // Per-instance visibility is scoped to the current frame/video —
            // reset it whenever the video actually changes.
            clearTransientVisibility(state);
            // The seekbar clip selection is frame numbers of the old video;
            // keeping it would let "Delete Predictions from Clip" (or Extract
            // Clip) apply it to a different video.
            state.frameRange = null;
          }
          state.video = video;
          // Mirror legacy SLEAP's switch_frame(video): jump to the video's
          // last labeled frame rather than hardcoding frame 0. Many pkg.slp
          // videos only embed specific labeled source frames (not a
          // contiguous range from 0) — landing on an unembedded frame 0
          // makes getFrame() return null and silently leaves the PREVIOUS
          // video's frame on screen (looks like the click did nothing).
          let targetFrameIdx = 0;
          const frames = state.labels?.labeledFrames;
          if (frames) {
            for (let i = frames.length - 1; i >= 0; i--) {
              if (frames[i].video === video) {
                targetFrameIdx = frames[i].frameIdx;
                break;
              }
            }
          }
          // A pkg.slp video showing only its embedded frames: land on one.
          state.frameIdx = snapSeekTarget(
            video,
            state.navigationDomain,
            state.snapToEmbeddedFrames,
            targetFrameIdx
          );
          state.instance = null;
          state.labeledFrame = null;
        }),

      imageFeatureRois: new Map(),
      imageFeatureRoiDrawActive: false,
      setImageFeatureRoi: (video, rect) =>
        set((state) => {
          // Draft Video/Map types are structurally identical to the runtime ones.
          const rois = state.imageFeatureRois as Map<Video, CropRect>;
          if (rect) rois.set(video, rect);
          else rois.delete(video);
        }),
      setImageFeatureRoiDrawActive: (active) =>
        set((state) => {
          state.imageFeatureRoiDrawActive = active;
        }),
      resetImageFeatureRoi: () =>
        set((state) => {
          state.imageFeatureRoiDrawActive = false;
          state.imageFeatureRois = new Map();
        }),

      markVideoUpdated: () =>
        set((state) => {
          state.videoRevision += 1;
        }),

      bumpBackendSwapNonce: () =>
        set((state) => {
          state.backendSwapNonce += 1;
        }),

      setFrameIdx: (idx, opts) => {
        if (opts?.snap) {
          const { video, navigationDomain, snapToEmbeddedFrames } = get();
          idx = snapSeekTarget(video, navigationDomain, snapToEmbeddedFrames, idx);
        }
        set((state) => {
          // Rule #3 (scrub-proxy v2): a seek pauses playback. Every user-driven
          // seek funnels through here, so pausing centrally covers the seekbar,
          // keyboard nav, and transport buttons. The playback loop's own advance
          // passes { keepPlaying: true } so it doesn't pause itself each frame.
          if (!opts?.keepPlaying && state.isPlaying) {
            state.isPlaying = false;
          }
          const video = state.video;
          let next: number;
          if (video && video.shape) {
            const maxFrame = (video.shape[0] ?? 1) - 1;
            next = Math.max(0, Math.min(idx, maxFrame));
          } else {
            // No shape info — allow any non-negative index
            next = Math.max(0, idx);
          }
          if (next !== state.frameIdx) {
            // Per-instance visibility is scoped to the current frame — reset it
            // whenever the frame actually changes (SLEAP QC-panel parity). Guard
            // on the clamped target so an out-of-range idx at the boundary is a
            // no-op rather than a spurious clear.
            clearTransientVisibility(state);
          }
          state.frameIdx = next;
          state.instance = null;
          // Compute labeledFrame synchronously to avoid race condition during fast scrubbing
          if (state.labels && state.video) {
            const frames = state.labels.find({ video: state.video as Video, frameIdx: state.frameIdx });
            state.labeledFrame = frames.length > 0 ? frames[0] : null;
          } else {
            state.labeledFrame = null;
          }
        });
      },

      incrementFrameIdx: (step, opts) => {
        const { video, frameIdx, navigationDomain, snapToEmbeddedFrames, labels, editSeq } =
          get();
        if (!video) return;

        // Confined navigation (#137): in "labeled"/"imaged" mode, step within
        // that domain so arrow keys, prev/next, and playback skip the dead gaps.
        // A null domain ("all", or "imaged" on a full video) or an empty/
        // exhausted one falls through to dense stepping so we never trap.
        // Cached on editSeq so held arrow keys / playback ticks reuse one scan
        // instead of re-walking every frame each step (Cluster B).
        // "Skip frames without images" turns "all" into "imaged" on a pkg.slp
        // video whose source isn't loaded.
        const domain = cachedNavigableDomain(
          labels,
          video,
          effectiveNavigationDomain(video, navigationDomain, snapToEmbeddedFrames),
          editSeq
        );
        if (domain && domain.length > 0) {
          const target = stepLabeled(domain, frameIdx, step);
          if (target !== null) {
            get().setFrameIdx(target, opts);
            return;
          }
        }

        const maxFrame = video.shape ? (video.shape[0] ?? 1) - 1 : Infinity;
        let newIdx = frameIdx + step;
        if (maxFrame !== Infinity) {
          // Wrap around
          if (newIdx < 0) newIdx = maxFrame;
          if (newIdx > maxFrame) newIdx = 0;
        } else {
          if (newIdx < 0) newIdx = 0;
        }
        get().setFrameIdx(newIdx, opts);
      },

      setIsPlaying: (playing) =>
        set((state) => {
          state.isPlaying = playing;
        }),

      togglePlay: () =>
        set((state) => {
          // Nothing to play without a video: a Space tap on the Welcome screen
          // must not leave playback armed for the next project.
          state.isPlaying = state.video ? !state.isPlaying : false;
        }),

      setNavigationDomain: (mode) =>
        set((state) => {
          state.navigationDomain = mode;
        }),

      setScrubProxyEnabled: (enabled) =>
        set((state) => {
          state.scrubProxyEnabled = enabled;
        }),

      cycleNavigationDomain: () =>
        set((state) => {
          const order: NavigationDomain[] = ["all", "labeled", "suggested", "imaged"];
          const i = order.indexOf(state.navigationDomain);
          let next = order[(i + 1) % order.length];
          // While "Skip frames without images" already makes "all" step through
          // the embedded frames, "imaged" would look and act the same: skip it.
          if (
            next === "imaged" &&
            embeddedSnapActive(state.video as Video | null, "all", state.snapToEmbeddedFrames)
          ) {
            next = "all";
          }
          state.navigationDomain = next;
        }),

      setInstanceHidden: (instance, hidden) =>
        set((state) => {
          if (hidden) state.hiddenInstances.add(instance);
          else state.hiddenInstances.delete(instance);
          state.viewOnlyInstance = null; // clicking any Visibility box exits view-only
        }),

      setViewOnlyInstance: (instance) =>
        set((state) => {
          state.viewOnlyInstance = instance;
        }),

      setInstanceInvisibleOverride: (instance, value) =>
        set((state) => {
          if (value === undefined) state.showNonVisibleOverride.delete(instance);
          else state.showNonVisibleOverride.set(instance, value);
        }),

      setNonVisibleNodesScope: (scope) =>
        set((state) => {
          state.nonVisibleNodesScope = scope;
          state.showNonVisibleNodes = true;
        }),

      setUpdateChannel: (channel) =>
        set((state) => {
          state.updateChannel = channel;
          // An explicit pick permanently disables the auto-detect default in
          // AppUpdateSection (see updateChannelExplicitlySet's own comment).
          state.updateChannelExplicitlySet = true;
          // Sticky: once earned, "latest" keeps a say in the ambient badge
          // even if the user later switches back to "stable" — never unset.
          if (channel === "latest") state.hasOptedIntoLatestChannel = true;
        }),

      dismissPackagesSetupNudge: () =>
        set((state) => {
          state.packagesSetupNudgeDismissed = true;
        }),

      setStableUpdateInfo: (available, version) =>
        set((state) => {
          state.stableUpdateAvailable = available;
          state.stableUpdateVersion = version;
        }),

      setLatestUpdateInfo: (available, version) =>
        set((state) => {
          state.latestUpdateAvailable = available;
          state.latestUpdateVersion = version;
        }),

      addVideoPrefixSwap: (swap) => {
        // Compute from the finalized array (not the immer draft) so the pure
        // merge helper sees plain objects, then reassign.
        const next = mergeVideoPrefixSwap(get().videoPrefixSwaps, swap);
        set((state) => {
          state.videoPrefixSwaps = next;
        });
      },

      removeVideoPrefixSwap: (swap) =>
        set((state) => {
          state.videoPrefixSwaps = state.videoPrefixSwaps.filter(
            (s) => s.oldPrefix !== swap.oldPrefix || s.newPrefix !== swap.newPrefix
          );
        }),

      clearVideoPrefixSwaps: () =>
        set((state) => {
          state.videoPrefixSwaps = [];
        }),

      addRecentProject: (path) => {
        if (!path.trim()) return;
        const next = recordRecentProject(get().recentProjects, path);
        set((state) => {
          state.recentProjects = next;
        });
      },

      removeRecentProject: (path, opts) => {
        // An explicit Remove also drops it from the desktop's trusted-project
        // record (fs-scope re-grants), so it is neither kept nor re-grantable.
        if (isTauri && opts?.forgetTrust !== false) {
          void import("@/lib/fsGrants").then((m) => m.forgetTrustedProjects([path]));
        }
        const current = get().recentProjects;
        const next = dropRecentProject(current, path);
        if (next.length === current.length) return;
        set((state) => {
          state.recentProjects = next;
        });
      },

      clearRecentProjects: () => {
        // Clearing the history forgets every trusted project (fs-scope
        // re-grants), including ones only an autosave draft still points at.
        if (isTauri) {
          void import("@/lib/fsGrants").then((m) => m.forgetTrustedProjects());
        }
        if (get().recentProjects.length === 0) return;
        set((state) => {
          state.recentProjects = [];
        });
      },

      resetInstanceVisibility: () =>
        set((state) => {
          clearTransientVisibility(state);
        }),

      setInstance: (instance) =>
        set((state) => {
          state.instance = instance;
          // Selecting a pose drops a box selection, so Delete Instance (which
          // deletes a selected box first) acts on what was picked last.
          if (instance) state.selectedBboxIdx = null;
        }),

      setMergePartner: (instance) =>
        set((state) => {
          state.mergePartner = instance;
        }),

      setLabeledFrame: (frame) =>
        set((state) => {
          state.labeledFrame = frame;
        }),

      setMarkedFrame: (marked) =>
        set((state) => {
          state.markedFrame = marked;
        }),

      // Reset the main video canvas view to its default (zoom = 1, no pan,
      // fit-frame). One-shot: bump a nonce that VideoPlayer subscribes to.
      resetView: () =>
        set((state) => {
          state.resetViewNonce += 1;
          // The view is no longer 1:1, so View ▸ Actual Size un-checks.
          state.actualSize = false;
        }),

      setZoomMode: (mode, on) =>
        set((state) => {
          const wasActualSize = state.actualSize;
          if (on) {
            state.fit = false;
            state.followSelection = false;
            state.actualSize = false;
          }
          state[mode] = on;
          if (mode === "actualSize" && !on && wasActualSize) state.resetViewNonce += 1;
        }),

      setViewFromUser: (view) => {
        set((state) => {
          state.fit = false;
          state.fitSelection = false;
          // #481's zoom modes would snap the view straight back too.
          state.followSelection = false;
          state.actualSize = false;
          if (view) {
            state.userView = { ...view };
            state.userViewNonce += 1;
          }
        });
        if (!view) get().resetView();
      },

      markChanged: () => {
        // Record the active frame as dirty for the incremental autosave BEFORE
        // the set() — a plain Map write on the NON-reactive tracker (no render).
        // Commands add precise scope via CommandContext; this is the baseline
        // that guarantees an edit bypassing the command layer (a drag commit, a
        // context-menu point toggle) is never missed by the delta journal. An
        // edit that instead changes project structure (videos/tracks/skeletons/
        // suggestions) must call dirtyFrameTracker.markStructural() itself.
        const { video, frameIdx } = get();
        if (video) dirtyFrameTracker.markFrame(video, frameIdx);
        set((state) => {
          state.hasChanges = true;
          state.editSeq += 1;
          state.lastInteractedFrame = state.frameIdx;
        });
      },

      touchFrame: () =>
        set((state) => {
          if (!state.video || !state.labels) return;
          const vidIdx = state.labels.videos.indexOf(state.video);
          const key = `${vidIdx}:${state.frameIdx}`;
          const idx = state.frameInteractionStack.indexOf(key);
          if (idx !== -1) state.frameInteractionStack.splice(idx, 1);
          state.frameInteractionStack.push(key);
        }),

      clearChanges: () =>
        set((state) => {
          state.hasChanges = false;
        }),

      setPackageImage: (image) => {
        const { format, quality } = normalizePackageImage(image.format, image.quality);
        set((state) => {
          state.packageImageFormat = format;
          state.packageJpegQuality = quality;
        });
      },

      setTrackColor: (trackName, hex) => {
        // `get()` returns committed (plain, non-draft) state, so the pure
        // reducer operates on plain data; the result is assigned to the draft.
        // Cap the retained projects (LRU) so the persisted blob can't grow
        // unbounded (the browser has no "close project" signal).
        const s = get();
        const key = resolveProjectKey(s.projectPath, s.filename);
        const next = capTrackColorOverrides(
          setTrackColorOverride(s.trackColorOverrides, key, trackName, hex),
        );
        set((state) => {
          state.trackColorOverrides = next;
        });
      },

      resetTrackColor: (trackName) => {
        const s = get();
        const key = resolveProjectKey(s.projectPath, s.filename);
        const next = resetTrackColorOverride(s.trackColorOverrides, key, trackName);
        set((state) => {
          state.trackColorOverrides = next;
        });
      },

      renameTrackColor: (oldName, newName) => {
        // Keep a track's color override attached across a rename (overrides are
        // keyed by track name). Called from the SetTrackName command.
        const s = get();
        const key = resolveProjectKey(s.projectPath, s.filename);
        const next = renameTrackColorOverride(s.trackColorOverrides, key, oldName, newName);
        if (next === s.trackColorOverrides) return;
        set((state) => {
          state.trackColorOverrides = next;
        });
      },

      setLoading: (loading, message, progress) =>
        set((state) => {
          state.isLoading = loading;
          state.loadingMessage = message ?? "";
          // Determinate progress: update only when a value is supplied, so
          // messages without a percent (e.g. "Locating videos…") hold the bar
          // rather than snapping it to 0. Reset once the overlay is dismissed.
          if (progress !== undefined) state.loadingProgress = progress;
          if (!loading) {
            state.loadingProgress = 0;
            state.loadingCancel = null;
          }
        }),

      setLoadingCancel: (cancel) =>
        set((state) => {
          state.loadingCancel = cancel;
        }),

      setInferenceDialogOpen: (open) =>
        set((state) => {
          state.inferenceDialogOpen = open;
        }),

      setNewProjectDialogOpen: (open) =>
        set((state) => {
          state.newProjectDialogOpen = open;
        }),

      setGoToFrameDialogOpen: (open) =>
        set((state) => {
          state.goToFrameDialogOpen = open;
        }),

      setSelectToFrameDialogOpen: (open) =>
        set((state) => {
          state.selectToFrameDialogOpen = open;
        }),

      setDeletePredictionsDialogOpen: (open) =>
        set((state) => {
          state.deletePredictionsDialogOpen = open;
        }),
      setMergeProjectDialogOpen: (open) =>
        set((state) => {
          state.mergeProjectDialogOpen = open;
        }),
      setMergeProjectSeedPath: (path) =>
        set((state) => {
          state.mergeProjectSeedPath = path;
        }),
      setWindowDragActive: (active) =>
        set((state) => {
          state.windowDragActive = active;
        }),

      setAddVideoUrlDialogOpen: (open) =>
        set((state) => {
          state.addVideoUrlDialogOpen = open;
        }),

      setExportClipDialogOpen: (open) =>
        set((state) => {
          state.exportClipDialogOpen = open;
        }),

      setModelMetricsDialogOpen: (open) =>
        set((state) => {
          state.modelMetricsDialogOpen = open;
        }),

      setSizeDistributionDialogOpen: (open) =>
        set((state) => {
          state.sizeDistributionDialogOpen = open;
        }),

      setLabelQcDialogOpen: (open) =>
        set((state) => {
          state.labelQcDialogOpen = open;
        }),

      setOverlayModelsDialogOpen: (open) =>
        set((state) => {
          state.overlayModelsDialogOpen = open;
        }),

      setExportPackageDialogOpen: (open) =>
        set((state) => {
          state.exportPackageDialogOpen = open;
        }),

      setExtractClipDialog: (variant) =>
        set((state) => {
          state.extractClipDialog = variant;
        }),

      setLabelingTipsDialogOpen: (open) =>
        set((state) => {
          state.labelingTipsDialogOpen = open;
        }),

      setMenuSearchDialogOpen: (open) =>
        set((state) => {
          state.menuSearchDialogOpen = open;
        }),

      setHelpDialogOpen: (open) =>
        set((state) => {
          state.helpDialogOpen = open;
        }),

      setDiagnosticsDialogOpen: (open) =>
        set((state) => {
          state.diagnosticsDialogOpen = open;
        }),

      setConnectWindowOpen: (open, tab) =>
        set((state) => {
          state.connectWindowOpen = open;
          if (tab) {
            state.connectWindowTab = tab;
          } else if (open) {
            state.connectWindowTab = "workers";
          }
        }),

      setConnectWindowTab: (tab) =>
        set((state) => {
          state.connectWindowTab = tab;
        }),

      startTutorial: () => {
        // Resolved once here, not re-derived mid-run. The desktop app also
        // gets the environment check up front; the browser build has no local
        // environment. Expects no project to be open — menu entry points go
        // through `requestStartTutorial`, which offers a new window otherwise.
        const steps = buildTutorialSteps(isTauri);
        // A restart mid-run keeps the preference saved by the first start.
        const saved = get().tutorialSavedMultiPanel ?? get().sidebarMultiPanel;
        get().setSidebarMultiPanel(false);
        set((state) => {
          state.tutorialSavedMultiPanel = saved;
          state.tutorialActive = true;
          state.tutorialStepIndex = 0;
          state.tutorialSteps = steps;
          state.tutorialHighestStepIndex = 0;
          state.tutorialCompleted = false;
        });
        if (steps[0]?.panelId) get().openPanel(steps[0].panelId);
      },

      exitTutorial: () => {
        set((state) => {
          state.tutorialActive = false;
        });
        get().restoreTutorialMultiPanel();
      },

      restoreTutorialMultiPanel: () => {
        const saved = get().tutorialSavedMultiPanel;
        if (saved === null) return;
        set((state) => {
          state.tutorialSavedMultiPanel = null;
        });
        get().setSidebarMultiPanel(saved);
      },

      advanceTutorialStep: () => {
        const steps = get().tutorialSteps;
        const nextIndex = get().tutorialStepIndex + 1;
        if (nextIndex >= steps.length) {
          set((state) => {
            state.tutorialActive = false;
            state.tutorialCompleted = true;
          });
          get().restoreTutorialMultiPanel();
          return;
        }
        set((state) => {
          state.tutorialStepIndex = nextIndex;
          state.tutorialHighestStepIndex = Math.max(state.tutorialHighestStepIndex, nextIndex);
        });
        const nextStep = steps[nextIndex];
        if (nextStep?.panelId) get().openPanel(nextStep.panelId);
      },

      previousTutorialStep: () => {
        const prevIndex = get().tutorialStepIndex - 1;
        if (prevIndex < 0) return;
        set((state) => {
          state.tutorialStepIndex = prevIndex;
        });
        const prevStep = get().tutorialSteps[prevIndex];
        if (prevStep?.panelId) get().openPanel(prevStep.panelId);
      },

      dismissTutorialCompletion: () =>
        set((state) => {
          state.tutorialCompleted = false;
        }),

      enterPlacementMode: () =>
        set((state) => {
          const inst = state.instance;
          if (!inst) return;
          state.labelingMode = "place";
          // Find first unplaced node
          const firstNaN = inst.points.findIndex(
            (p) => isNaN(p.xy[0]) || isNaN(p.xy[1])
          );
          state.placementNodeIdx = firstNaN !== -1 ? firstNaN : 0;
        }),

      exitPlacementMode: () =>
        set((state) => {
          state.labelingMode = "select";
          state.placementNodeIdx = null;
        }),

      // Enter the visual skeleton builder. Seeds one null slot per skeleton
      // node (scratch positions, index-aligned). Also clears place-labeling so
      // the two modes never fight over canvas clicks. Snapshots the current
      // nodes/edges so an unplanned exit can offer to revert to them.
      enterSkeletonBuild: () =>
        set((state) => {
          state.skeletonBuildMode = true;
          state.skeletonBuildStage = "place";
          state.builderPositions = state.skeleton
            ? state.skeleton.nodes.map(() => null)
            : [];
          state.labelingMode = "select";
          state.placementNodeIdx = null;
          state.skeletonBuildEntrySnapshot = state.skeleton
            ? { nodes: [...state.skeleton.nodes], edges: [...state.skeleton.edges] }
            : { nodes: [], edges: [] };
        }),

      // Exit the builder and discard the scratch buffer. MUST NOT touch labels
      // or skeleton -- the net-neutral invariant (no phantom labeled instance).
      // `promptIfUnfinished`: for an unplanned exit, ask "keep or discard?"
      // instead of silently leaving whatever was added since entry in place.
      exitSkeletonBuild: (opts) =>
        set((state) => {
          state.skeletonBuildMode = false;
          state.skeletonBuildStage = "place";
          state.builderPositions = [];

          const entry = state.skeletonBuildEntrySnapshot;
          const changedSinceEntry =
            !!entry &&
            !!state.skeleton &&
            (state.skeleton.nodes.length !== entry.nodes.length ||
              state.skeleton.edges.length !== entry.edges.length);

          if (opts?.promptIfUnfinished && changedSinceEntry && entry) {
            state.skeletonExitPrompt = entry;
          }
          state.skeletonBuildEntrySnapshot = null;
        }),

      // Resolve the "keep or discard?" prompt. Discard reverts the skeleton
      // to the pre-build snapshot and marks the project changed (same as any
      // other skeleton edit); keep leaves it exactly as drawn.
      //
      // The skeleton mutation itself happens on the REAL object via `get()`,
      // not inside the `set()` draft below — matching how every other
      // skeleton edit in this app works (CommandContext's `ctx.state` is
      // also plain `useAppStore.getState()`, mutated directly). `Skeleton` is
      // a sleap-io.js class instance, not a plain object/array/Map/Set, so
      // Immer doesn't draft it; mutating it "through" a draft would silently
      // mutate the same live object anyway, so do it explicitly and use
      // `set()` only for the plain fields that Immer actually tracks.
      resolveSkeletonExitPrompt: (keep) => {
        const { skeleton, skeletonExitPrompt: prompt } = get();
        const discarding = !keep && !!prompt && !!skeleton;
        if (discarding) {
          skeleton.nodes = [...prompt.nodes];
          skeleton.edges = [...prompt.edges];
          skeleton.rebuildCache(skeleton.nodes);
          // Skeleton structure changed → the compact frame delta can't express
          // it; force a full base snapshot on the next incremental autosave.
          dirtyFrameTracker.markStructural();
        }
        set((state) => {
          if (discarding) {
            state.hasChanges = true;
            state.editSeq += 1;
            state.lastInteractedFrame = state.frameIdx;
            state.overlayVersion += 1;
          }
          state.skeletonExitPrompt = null;
        });
      },

      setSkeletonBuildStage: (stage) =>
        set((state) => {
          state.skeletonBuildStage = stage;
        }),

      // Replace one scratch position immutably (new array so React/Zustand sees
      // the change). Growing past the current length back-fills with nulls.
      setBuilderPosition: (nodeIdx, p) =>
        set((state) => {
          const next = state.builderPositions.slice();
          for (let i = next.length; i < nodeIdx; i++) next[i] = null;
          next[nodeIdx] = p;
          state.builderPositions = next;
        }),

      // Reconcile the scratch buffer length with the current skeleton: append
      // null for newly added nodes, drop extras for removed ones, preserving
      // surviving entries by index.
      syncBuilderPositions: () =>
        set((state) => {
          const n = state.skeleton ? state.skeleton.nodes.length : 0;
          const next = state.builderPositions.slice(0, n);
          for (let i = next.length; i < n; i++) next[i] = null;
          state.builderPositions = next;
        }),

      // Capture the drawn builder layout as a session-only template (a distinct
      // deep copy, so later builder edits don't mutate the snapshot). Empty
      // positions → null. The center-based Add Instance methods seed from this
      // in place of the scrambled circle (see @/lib/instancePlacement).
      captureSkeletonTemplateLayout: () =>
        set((state) => {
          state.skeletonTemplateLayout =
            state.builderPositions.length > 0
              ? state.builderPositions.map((p) => (p ? { x: p.x, y: p.y } : null))
              : null;
        }),

      clearSkeletonTemplateLayout: () =>
        set((state) => {
          state.skeletonTemplateLayout = null;
        }),

      setActiveSkeleton: (skeleton) => {
        const { labels, skeleton: current, skeletonBuildMode } = get();
        if (!labels || skeleton === current) return;
        if (!labels.skeletons.includes(skeleton)) return;
        if (skeletonBuildMode) get().exitSkeletonBuild();
        set((state) => {
          state.skeleton = skeleton;
          state.skeletonTemplateLayout = null;
          state.overlayVersion += 1;
        });
      },

      reconcileActiveSkeleton: () => {
        const { labels, skeleton } = get();
        if (!labels || (skeleton && labels.skeletons.includes(skeleton))) return;
        const next = labels.skeletons[0] ?? null;
        if (next === skeleton) return;
        set((state) => {
          state.skeleton = next;
          state.skeletonTemplateLayout = null;
        });
      },

      // Anchor-part picker (Training panel). See field docs above for the
      // request-id race-avoidance rationale.
      startAnchorPick: () => {
        const id = get().pickRequestId + 1;
        set((state) => {
          state.pickingAnchor = true;
          state.pickRequestId = id;
          state.pickedAnchorNode = null;
        });
        return id;
      },

      cancelAnchorPick: () =>
        set((state) => {
          state.pickingAnchor = false;
        }),

      resolveAnchorPick: (nodeName) =>
        set((state) => {
          state.pickingAnchor = false;
          state.pickedAnchorNode = { nodeName, requestId: state.pickRequestId };
        }),

      clearPickedAnchorNode: () =>
        set((state) => {
          state.pickedAnchorNode = null;
        }),

      // Multi-instance transpose picker. See field docs above for the
      // request-id race-avoidance rationale.
      startInstanceSequencePick: (seqLen) => {
        const id = get().instanceSequenceRequestId + 1;
        set((state) => {
          state.instanceSequenceRequestId = id;
          state.instanceSequencePick = { requestId: id, seqLen, collected: [] };
          state.instanceSequenceResult = null;
        });
        return id;
      },

      pushInstanceSequencePick: (instance) => {
        // Read the dedupe/completion check off `get()` (the real, already-
        // finalized state) rather than the immer draft inside `set()` — Immer
        // drafts plain-object array elements (unlike class instances, which
        // it treats as atomic), so `state.instanceSequencePick.collected`
        // inside a producer can hold draft-wrapped copies that fail a `===`
        // reference check against the raw `instance` argument.
        const pick = get().instanceSequencePick;
        if (!pick) return;
        // Ignore a re-click on an already-collected instance — otherwise
        // clicking the same instance twice would "complete" the sequence
        // with itself.
        if (pick.collected.includes(instance)) return;
        const collected = [...pick.collected, instance];
        set((state) => {
          if (collected.length >= pick.seqLen) {
            state.instanceSequenceResult = { instances: collected, requestId: pick.requestId };
            state.instanceSequencePick = null;
          } else {
            state.instanceSequencePick = { ...pick, collected };
          }
        });
      },

      cancelInstanceSequencePick: () =>
        set((state) => {
          state.instanceSequencePick = null;
        }),

      clearInstanceSequenceResult: () =>
        set((state) => {
          state.instanceSequenceResult = null;
        }),

      setAnchorPreview: (nodeName, cropSize) =>
        set((state) => {
          state.anchorPreviewActive = true;
          state.anchorPreviewNode = nodeName;
          state.anchorPreviewCropSize = cropSize;
        }),

      clearAnchorPreview: () =>
        set((state) => {
          state.anchorPreviewActive = false;
          state.anchorPreviewNode = null;
          state.anchorPreviewCropSize = null;
        }),

      // Toggle a sidebar panel's visibility (#135). Hiding the currently-active
      // panel auto-switches the active panel to the next visible one; hiding the
      // last visible panel is allowed (the strip goes empty, recoverable from the
      // Panels menu).
      togglePanelVisibility: (panelId) =>
        set((state) => {
          const hidden = new Set(state.hiddenPanels);
          if (hidden.has(panelId)) {
            hidden.delete(panelId);
          } else {
            hidden.add(panelId);
            // Hiding a panel removes it from the rail entirely, so it can't stay
            // open in the stack — close its section (and any collapsed marker).
            state.sidebarOpenPanels = state.sidebarOpenPanels.filter(
              (id) => id !== panelId,
            );
            state.sidebarCollapsedSections =
              state.sidebarCollapsedSections.filter((id) => id !== panelId);
          }
          state.hiddenPanels = [...hidden];
        }),

      // Restore the default panel order, visibility and sizes ("Reset to defaults", #135).
      resetPanels: () =>
        set((state) => {
          state.panelOrder = [...DEFAULT_PANEL_ORDER];
          state.hiddenPanels = [];
          state.sidebarOpenPanels = [...DEFAULT_OPEN_PANELS];
          state.sidebarCollapsedSections = [];
          state.sidebarPanelWidth = SIDEBAR_WIDTH_DEFAULT;
          state.sidebarSectionWeights = {};
        }),

      // Rail click: reveal a collapsed column (opening the clicked panel too),
      // otherwise toggle the clicked panel in/out of the open stack.
      togglePanelOpen: (panelId) =>
        set((state) => {
          // Single-panel mode (default): classic one-at-a-time rail. A click
          // shows exactly that panel; clicking the sole open panel hides the
          // column.
          if (!state.sidebarMultiPanel) {
            const soleOpen =
              state.sidebarOpenPanels.length === 1 &&
              state.sidebarOpenPanels[0] === panelId;
            if (!state.sidebarCollapsed && soleOpen) {
              state.sidebarCollapsed = true;
            } else {
              state.sidebarCollapsed = false;
              state.sidebarOpenPanels = [panelId];
              state.sidebarCollapsedSections = [];
            }
            return;
          }
          // Multi-panel mode: accordion. A rail click focuses the clicked panel
          // (open + expanded) and minimizes every OTHER open panel to a header
          // strip. Re-clicking the currently-expanded panel collapses it. The
          // per-panel chevron (toggleSectionCollapsed), resize, and close (X)
          // stay independent, so interacting with one open panel never affects
          // its neighbors. Panels are removed from the stack only via closePanel.
          if (state.sidebarCollapsed) {
            state.sidebarCollapsed = false;
            if (!state.sidebarOpenPanels.includes(panelId)) {
              state.sidebarOpenPanels = [...state.sidebarOpenPanels, panelId];
            }
            state.sidebarCollapsedSections = state.sidebarOpenPanels.filter(
              (id) => id !== panelId,
            );
            return;
          }
          const isOpen = state.sidebarOpenPanels.includes(panelId);
          const isExpanded =
            isOpen && !state.sidebarCollapsedSections.includes(panelId);
          if (isExpanded) {
            // Re-click the expanded panel → collapse it to a header strip.
            state.sidebarCollapsedSections = [
              ...state.sidebarCollapsedSections,
              panelId,
            ];
            return;
          }
          // Open (if needed) + expand the clicked panel, minimize the rest.
          if (!isOpen) {
            state.sidebarOpenPanels = [...state.sidebarOpenPanels, panelId];
          }
          state.sidebarCollapsedSections = state.sidebarOpenPanels.filter(
            (id) => id !== panelId,
          );
        }),

      // Programmatically open + expand a panel and reveal the column. In single
      // mode this shows exactly that panel; in multi mode it's added to the stack.
      openPanel: (panelId) =>
        set((state) => {
          state.sidebarCollapsed = false;
          if (!state.sidebarMultiPanel) {
            state.sidebarOpenPanels = [panelId];
            state.sidebarCollapsedSections = [];
            return;
          }
          if (!state.sidebarOpenPanels.includes(panelId)) {
            state.sidebarOpenPanels = [...state.sidebarOpenPanels, panelId];
          }
          state.sidebarCollapsedSections =
            state.sidebarCollapsedSections.filter((id) => id !== panelId);
        }),

      closePanel: (panelId) =>
        set((state) => {
          state.sidebarOpenPanels = state.sidebarOpenPanels.filter(
            (id) => id !== panelId,
          );
          state.sidebarCollapsedSections =
            state.sidebarCollapsedSections.filter((id) => id !== panelId);
        }),

      toggleSectionCollapsed: (panelId) =>
        set((state) => {
          state.sidebarCollapsedSections = toggleId(
            state.sidebarCollapsedSections,
            panelId,
          );
        }),

      setSidebarMultiPanel: (enabled) =>
        set((state) => {
          state.sidebarMultiPanel = enabled;
          // Collapsing back to one-at-a-time: keep the topmost open panel (first
          // in panelOrder), drop the rest and any stale collapsed markers.
          if (!enabled && state.sidebarOpenPanels.length > 1) {
            const keep = state.panelOrder.find((id) =>
              state.sidebarOpenPanels.includes(id),
            );
            state.sidebarOpenPanels = keep
              ? [keep]
              : state.sidebarOpenPanels.slice(0, 1);
            state.sidebarCollapsedSections =
              state.sidebarCollapsedSections.filter((id) =>
                state.sidebarOpenPanels.includes(id),
              );
          }
        }),

      toggle: (key) =>
        set((state) => {
          const val = state[key];
          if (typeof val === "boolean") {
            (state as Record<string, unknown>)[key] = !val;
          }
          if (key === "defaultToPan") state.defaultToPanExplicitlySet = true;
        }),

      set: (key, value) =>
        set((state) => {
          (state as Record<string, unknown>)[key] = value;
          if (key === "defaultToPan") state.defaultToPanExplicitlySet = true;
        }),

      bumpOverlayVersion: () =>
        set((state) => {
          state.overlayVersion += 1;
        }),
    })),
    {
      name: PREFERENCES_STORAGE_KEY,
      // Saves merge with what other windows saved instead of overwriting it.
      storage: crossWindowStorage<Partial<AppState>>(),
      partialize: (state) =>
        Object.fromEntries(
          PERSISTED_KEYS.map((key) => [key, state[key]])
        ) as Partial<AppState>,
      // Default zustand merge is shallow, which replaces the persisted panel
      // arrays wholesale — so an order/visibility blob from an older build would
      // silently drop panels added since. Reconcile those two arrays against the
      // current panel set; everything else keeps the shallow-merge behavior.
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<AppState> & {
          navigateLabeledOnly?: boolean;
          // PyQt-style label-QC display mode, migrated into the display choices.
          qcDisplayMode?: unknown;
          // Legacy single-open-panel field, migrated into sidebarOpenPanels.
          sidebarActivePanel?: string;
          // Export Clip's Quality preset from earlier builds, migrated into clipEncodeOptions.
          clipExportQuality?: string;
        };
        // A hand-edited or corrupt package frame format reads as PNG, and its
        // JPEG quality is clamped to 1-100.
        const packageImage = normalizePackageImage(
          p.packageImageFormat ?? current.packageImageFormat,
          p.packageJpegQuality ?? current.packageJpegQuality,
        );
        const merged = {
          ...current,
          ...p,
          // The model-output overlay is a transient action, not a saved pref:
          // always start OFF + unset. This also clears any value persisted before
          // these keys were removed from PERSISTED_KEYS.
          overlayModelOutputs: false,
          overlayModelPaths: [],
          // Migrate the pre-tri-state #137 boolean to the navigationDomain enum.
          navigationDomain: navigationDomainFromPersisted(p),
          // Pan became the default; see defaultToPanFromPersisted.
          defaultToPan: defaultToPanFromPersisted(p),
          defaultToPanExplicitlySet: p.defaultToPanExplicitlySet === true,
          scrollWheelAction: oneOf(p.scrollWheelAction, SCROLL_WHEEL_ACTIONS, current.scrollWheelAction),
          snapToEmbeddedFrames:
            typeof p.snapToEmbeddedFrames === "boolean"
              ? p.snapToEmbeddedFrames
              : current.snapToEmbeddedFrames,
          // A hand-edited or corrupt step size would make Ctrl+arrow jump
          // nowhere (or NaN frames): fall back to the default.
          mediumStepSize: isValidStepSize(p.mediumStepSize) ? p.mediumStepSize : current.mediumStepSize,
          largeStepSize: isValidStepSize(p.largeStepSize) ? p.largeStepSize : current.largeStepSize,
          packageImageFormat: packageImage.format,
          packageJpegQuality: packageImage.quality,
          // Hand-edited or older values fall back to their defaults.
          runJobsOn: sanitizeRunJobsOn(p.runJobsOn ?? current.runJobsOn),
          trainingDefaults: sanitizeTrainingDefaults(p.trainingDefaults ?? current.trainingDefaults),
          modelExportDefaults: sanitizeModelExportDefaults(p.modelExportDefaults ?? current.modelExportDefaults),
          // Remembered answers and export defaults: an unknown value (hand
          // edited, or from a newer build) means the default.
          legacyVideoConvert: oneOf(p.legacyVideoConvert, LEGACY_VIDEO_ANSWERS, current.legacyVideoConvert),
          slpFormat3OpenAs: oneOf(p.slpFormat3OpenAs, SLP_FORMAT3_OPEN_ANSWERS, current.slpFormat3OpenAs),
          slpDropOnProject: oneOf(p.slpDropOnProject, SLP_DROP_ANSWERS, current.slpDropOnProject),
          exportSlpVersion: oneOf(p.exportSlpVersion, SLP_VERSIONS, current.exportSlpVersion),
          exportUnlabeledAs: oneOf(p.exportUnlabeledAs, UNLABELED_AS, current.exportUnlabeledAs),
          exportPackageLevel: oneOf(p.exportPackageLevel, PACKAGE_LEVELS, current.exportPackageLevel),
          // An older build's Quality preset becomes its explicit quantizer.
          clipEncodeOptions:
            p.clipEncodeOptions === undefined && p.clipExportQuality === undefined
              ? current.clipEncodeOptions
              : migrateClipEncodeOptions(p.clipEncodeOptions, p.clipExportQuality),
          clipOpenWhenDone:
            typeof p.clipOpenWhenDone === "boolean" ? p.clipOpenWhenDone : current.clipOpenWhenDone,
          extractClipOpenWhenDone:
            typeof p.extractClipOpenWhenDone === "boolean"
              ? p.extractClipOpenWhenDone
              : current.extractClipOpenWhenDone,
          // Only well-formed keys for actions this build has.
          shortcutOverrides: sanitizeOverrides(p.shortcutOverrides),
          recentProjects: sanitizeRecentProjects(p.recentProjects),
          panelOrder: reconcilePanelOrder(p.panelOrder),
          hiddenPanels: reconcileHiddenPanels(p.hiddenPanels),
          // Seed the open-panel stack: a stored set wins; a legacy single
          // active panel migrates when no set was stored (see migrateOpenPanels).
          sidebarOpenPanels: migrateOpenPanels(
            p.sidebarOpenPanels,
            p.sidebarActivePanel,
          ),
          sidebarCollapsedSections: reconcileOpenPanels(
            p.sidebarCollapsedSections,
          ),
          // Out-of-range or malformed values from an older build or a
          // hand-edited file fall back to the defaults.
          ...sanitizePersistedUiState(p, current),
          // Clamped, and an old `boldLines: true` turned into the widths it drew.
          ...sanitizePoseStyle(p as Record<string, unknown>, current),
          ...migrateDisplayMode(p, current),
        };
        delete (merged as { navigateLabeledOnly?: boolean }).navigateLabeledOnly;
        delete (merged as { boldLines?: boolean }).boldLines;
        delete (merged as { qcDisplayMode?: unknown }).qcDisplayMode;
        delete (merged as { sidebarActivePanel?: string }).sidebarActivePanel;
        delete (merged as { clipExportQuality?: string }).clipExportQuality;
        return merged;
      },
    },
    )
  )
);

/**
 * Persisted fields each window keeps to itself when another window changes
 * them: which sidebar panels are open, folded or collapsed right now. They're
 * still saved, so the next launch starts as the last window left them.
 */
export const WINDOW_LOCAL_KEYS: readonly (keyof AppState)[] = [
  "sidebarCollapsed",
  "sidebarOpenPanels",
  "sidebarCollapsedSections",
];

// Preferences changed in another window (shortcuts, recent projects, display
// settings…) apply here too, and this window never saves stale ones back.
followOtherWindows(useAppStore, { localOnly: WINDOW_LOCAL_KEYS });
