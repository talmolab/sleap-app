/**
 * CommandContext - central command executor with undo/redo.
 *
 * Mirrors SLEAP's CommandContext pattern: a single entry point for executing
 * commands that mutate the data model and signal which parts of the UI need
 * to update. Includes frame-level undo/redo via instance snapshots.
 */

import {
  Category,
  LabeledFrame,
  type Instance,
  type Labels,
  type PointMetadata,
} from "@talmolab/sleap-io.js";

/** The category catalog, by value (see `UndoSnapshot.categories`). */
function captureCategories(labels: Labels): { name: string; metadata: Record<string, string> }[] {
  return (labels.categories ?? []).map((c) => ({ name: c.name, metadata: { ...c.metadata } }));
}
import { useAppStore, type AppState } from "../stores/appStore";
import { UpdateTopic } from "../types";
import type { Skeleton, SuggestionFrame, Track, Video } from "../types";
import type { Command } from "./types";
import { toast } from "@/lib/notify";
import { humanizeCommandName } from "@/lib/humanizeCommand";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { countCommand } from "@/lib/analytics";
import { captureSourceMark, clonePointMetadata, copySourceMark } from "@/lib/slpFormat";
import { refuseEditIfViewOnly } from "@/lib/slpAccess";
import { pointsPending, waitForPoints } from "@/lib/pointsLoading";
import { frameTrackHolders, staticRoiHolders, type TrackHolder } from "@/lib/trackHolders";

/** Record of an executed command for change tracking. */
export interface ChangeRecord {
  commandName: string;
  topics: UpdateTopic[];
  timestamp: number;
}

/** Snapshot of a single frame's state for undo/redo. */
export interface SingleFrameData {
  videoRef: Video;
  frameIdx: number;
  instances: Instance[];
  /** Negative (background) flag, so Mark-Frame-as-Negative is undoable. */
  isNegative: boolean;
  /**
   * The snapshotted frame's open-time format 3.0 choice (a token from
   * `captureSourceMark`, not the frame itself), for a frame undo re-creates.
   */
  sourceMark?: object | null;
  /**
   * Every other list the frame carries — bounding boxes, centroids, masks,
   * label images, ROIs, and any list a newer sleap-io.js adds — keyed by its
   * `LabeledFrame` field name. Without these, restoring a frame wiped them
   * (#487). Links between them (a box's `instance`, a user mask's
   * `fromPredicted`, ...) point at the clones in this snapshot.
   */
  annotations: FrameAnnotations;
  /**
   * The frame's other own fields that aren't lists (none in sleap-io.js
   * 0.5.17; e.g. per-frame metadata a newer version adds). Plain objects are
   * copied one level deep.
   */
  extras: Record<string, unknown>;
}

/** A frame's annotation lists other than `instances`, by field name. */
type FrameAnnotations = Record<string, object[]>;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/** `LabeledFrame` fields that aren't annotation lists. */
const FRAME_KEY_FIELDS = new Set(["video", "frameIdx", "instances", "isNegative"]);

/** The annotation lists `lf` carries (every own array field but `instances`). */
function annotationLists(lf: LabeledFrame): FrameAnnotations {
  const out: FrameAnnotations = {};
  for (const [key, value] of Object.entries(lf)) {
    if (!FRAME_KEY_FIELDS.has(key) && Array.isArray(value)) out[key] = value;
  }
  return out;
}

/** The frame's own non-list fields other than its key and negative flag. */
function frameExtras(lf: LabeledFrame): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(lf)) {
    if (FRAME_KEY_FIELDS.has(key) || Array.isArray(value)) continue;
    out[key] = isPlainObject(value) ? { ...value } : value;
  }
  return out;
}

/** One frame's tracks, by position over {@link frameTrackHolders}. */
interface FrameTrackRefs {
  videoRef: Video;
  frameIdx: number;
  tracks: (Track | null)[];
}

/**
 * A track-assignment-only snapshot: which track each instance/annotation held,
 * by position, on the frames a track command touched, plus the project's
 * static ROIs. Holds one reference per object instead of a copy of the frame,
 * so Delete Track on a large tracked project stays cheap.
 */
interface TrackRefsData {
  frames: FrameTrackRefs[];
  staticRois: (Track | null)[];
}

/** One frame of an `editedFrames` snapshot. */
interface EditedFrame {
  videoRef: Video;
  frameIdx: number;
  /** The frame's contents, or null if it didn't exist. */
  data: SingleFrameData | null;
}

/** Snapshot of frame state for undo/redo. */
interface UndoSnapshot {
  commandName: string;
  /**
   * What the Edit menu and the ⌘Z toast call this step, when not the
   * humanized command name (e.g. "the AI agent: nose was on the ear"). Autosave
   * still classifies by `commandName`.
   */
  label?: string;
  /** Single frame data (for regular commands). */
  frame: SingleFrameData | null;
  /** Multi-frame data (for bulk operations like DeleteAllPredictions). */
  allFrames: SingleFrameData[] | null;
  /**
   * Bounded multi-frame data for a bulk op that can PROVABLY never touch
   * anything outside this set (e.g. PropagateTrackLabels, which only ever
   * reassigns `.track` on existing instances in one video from the current
   * frame onward — never creating/deleting frames or touching other videos).
   * Unlike `allFrames`, restoring this patches only the listed (video,
   * frameIdx) frames in place instead of wiping and rebuilding every labeled
   * frame in the project. Mutually exclusive with `allFrames`/`frame`.
   */
  scopedFrames: SingleFrameData[] | null;
  /**
   * Track assignments only, for a command that changes nothing but `.track`
   * (Delete Track / Delete All Tracks): restored in place, by position. Safe
   * because undo is last-in-first-out, so the frames have exactly the objects
   * they had right after the command. Mutually exclusive with the above.
   */
  trackRefs?: TrackRefsData | null;
  /**
   * The frames one bulk edit touched, each as it was before (null: the frame
   * didn't exist). For edits that may create or delete frames anywhere in the
   * project (AI edits): restoring patches, re-creates or removes just these,
   * instead of an `allFrames` copy of the whole project (#590 review: one AI
   * call per instance on a big project would keep 100 full copies).
   * Mutually exclusive with the above.
   */
  editedFrames?: EditedFrame[] | null;
  /** Tracks array snapshot (by reference, order matters). */
  tracks: Track[];
  /** Track names captured by value, so a rename (SetTrackName) is undoable. */
  trackNames: string[];
  /**
   * The box category catalog (`Labels.categories`) captured by value (name and
   * metadata of each entry), so adding, renaming, recoloring or removing a
   * category is undoable (#659). Optional: snapshots taken without labels.
   */
  categories?: { name: string; metadata: Record<string, string> }[];
  /**
   * The project's skeletons, by reference, so undo reverts a merge or Add
   * Skeleton that added one.
   */
  skeletons: Skeleton[];
  /**
   * The project's videos and suggestions, by reference, recorded only by a
   * command that changes them (merges, the edit-list label shift; see
   * {@link CommandContext.takeAllFramesSnapshot}'s `projectLists`). Adding or
   * removing a video and editing suggestions aren't undo steps, so every other
   * step must leave those lists as they are: undoing an instance edit used to
   * drop a video added or suggestions generated after it.
   */
  videos?: Video[];
  suggestions?: SuggestionFrame[];
  /** Index of selected instance in the current frame's instances array. */
  selectedIdx: number;
  /** The video that was active when the snapshot was taken. */
  activeVideo: Video | null;
  /** The frame index that was active. */
  activeFrameIdx: number;
  /**
   * State outside the labeled frames that this step changed (e.g. every
   * video's grayscale setting): undo calls `undo()`, redo calls `redo()`. It
   * travels with the step between the two stacks.
   */
  sideEffect?: { undo(): void; redo(): void };
}

/**
 * Copy one object (instance, box, centroid, mask, label image, ROI, ...)
 * keeping its class, WeakMap format-3.0 source mark, and EVERY own field —
 * scores, tracking score, identity, category, names, metadata, links — so
 * nothing a newer sleap-io.js field holds is lost.
 *
 * Small mutable containers are copied so a later edit of the live object never
 * leaks into the snapshot: plain arrays (`_names`, `scale`, `offset`), plain
 * objects (`metadata`; an instance's `pointMetadata`, column by column), Maps
 * (a label image's `objects`, with each entry object copied), and — when
 * `copyTypedArrays` — typed arrays (an instance's point columns, including
 * `_labeled`, which point edits write in place). Annotation payloads (mask
 * RLE, label-image pixels, score maps, ROI geometry, embeddings) are shared:
 * they're large and nothing edits them in place.
 */
function cloneObject<T extends object>(src: T, copyTypedArrays: boolean): T {
  const copy = Object.create(Object.getPrototypeOf(src)) as Record<string, unknown>;
  for (const [key, value] of Object.entries(src)) {
    if (Array.isArray(value)) {
      copy[key] = [...value];
    } else if (value instanceof Map) {
      copy[key] = new Map(
        [...value].map(([k, v]) => [k, isPlainObject(v) ? { ...v } : v] as const),
      );
    } else if (
      copyTypedArrays &&
      ArrayBuffer.isView(value) &&
      typeof (value as unknown as { slice?: unknown }).slice === "function"
    ) {
      copy[key] = (value as unknown as Uint8Array).slice();
    } else if (key === "pointMetadata" && isPlainObject(value)) {
      // Its columns are arrays: shared, an edit of one would reach the other.
      copy[key] = clonePointMetadata(value as PointMetadata);
    } else if (isPlainObject(value)) {
      copy[key] = { ...value };
    } else {
      copy[key] = value;
    }
  }
  copySourceMark(src, copy);
  return copy as T;
}

/**
 * Re-point every link in `obj` (and in its Maps' entry objects, e.g. a label
 * image object's `instance`) that targets an object cloned in the same pass:
 * an annotation's `instance`, a user instance's `fromPredicted`, a user mask's
 * `fromPredicted`. Links to anything not cloned (tracks, skeletons, a
 * prediction on a frame outside the snapshot) keep their target.
 */
function relink(obj: Record<string, unknown>, clones: Map<object, object>): void {
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value !== "object" || value === null) continue;
    const clone = clones.get(value);
    if (clone) {
      obj[key] = clone;
    } else if (value instanceof Map) {
      for (const entry of value.values()) {
        if (isPlainObject(entry)) relink(entry, clones);
      }
    }
  }
}

/** The parts of a frame a snapshot clones. */
interface FrameContents {
  instances: Instance[];
  annotations: FrameAnnotations;
}

/**
 * Clone several frames' contents in one pass, so every link between them —
 * within a frame or across frames of the same snapshot — follows the clones
 * instead of pointing back at the objects being replaced.
 */
function cloneFramesContents(frames: FrameContents[]): FrameContents[] {
  const clones = new Map<object, object>();
  const copy = <T extends object>(src: T, copyTypedArrays: boolean): T => {
    const c = cloneObject(src, copyTypedArrays);
    clones.set(src, c);
    return c;
  };
  const out = frames.map(({ instances, annotations }) => ({
    instances: instances.map((inst) => copy(inst, true)),
    annotations: Object.fromEntries(
      Object.entries(annotations).map(([key, list]) => [key, list.map((a) => copy(a, false))]),
    ),
  }));
  for (const clone of clones.values()) relink(clone as Record<string, unknown>, clones);
  return out;
}

/** Snapshot labeled frames (one cloning pass, so cross-frame links survive). */
function captureFrames(frames: LabeledFrame[]): SingleFrameData[] {
  const cloned = cloneFramesContents(
    frames.map((lf) => ({ instances: lf.instances, annotations: annotationLists(lf) })),
  );
  return frames.map((lf, i) => ({
    videoRef: lf.video,
    frameIdx: lf.frameIdx,
    isNegative: lf.isNegative,
    sourceMark: captureSourceMark(lf),
    extras: frameExtras(lf),
    ...cloned[i],
  }));
}

/**
 * Write snapshotted frames back into their live frames. The snapshot is cloned
 * again (one pass for all of them), so it stays reusable for a later redo.
 */
function applyFrames(targets: [LabeledFrame, SingleFrameData][]): void {
  const cloned = cloneFramesContents(targets.map(([, data]) => data));
  targets.forEach(([lf, data], i) => {
    const frame = lf as unknown as Record<string, unknown>;
    lf.instances = cloned[i].instances;
    lf.isNegative = data.isNegative;
    // A frame re-created by undo (it had been deleted) is the same content.
    if (data.sourceMark) copySourceMark(data.sourceMark, lf);
    // Lists added since the snapshot (none today) are emptied, not kept.
    for (const key of Object.keys(annotationLists(lf))) {
      frame[key] = cloned[i].annotations[key] ?? [];
    }
    for (const [key, list] of Object.entries(cloned[i].annotations)) frame[key] = list;
    const savedExtras = data.extras ?? {};
    for (const key of Object.keys(frameExtras(lf))) {
      if (!(key in savedExtras)) delete frame[key];
    }
    for (const [key, value] of Object.entries(savedExtras)) {
      frame[key] = isPlainObject(value) ? { ...value } : value;
    }
  });
}

/** Callbacks that can be registered to react to update topics. */
type UpdateListener = (topics: UpdateTopic[]) => void;

const MAX_UNDO_STACK = 100;

/**
 * Mutating commands that replace the project instead of editing it, which a
 * View only project does not refuse.
 */
const PROJECT_REPLACING_COMMANDS: ReadonlySet<string> = new Set(["NewProject"]);

/**
 * Commands that read every pose of the project without changing it (saves and
 * exports). While a large predictions file's poses are still being read in
 * the background (lib/pointsLoading.ts), these wait for the rest, as edits do.
 */
const WHOLE_PROJECT_COMMANDS: ReadonlySet<string> = new Set([
  "SaveProject",
  "SaveAsProject",
  "SaveAsJson",
  "ExportJson",
  "ExportCSV",
  "ExportAnalysisH5",
  "ExportNwb",
  "ExportPackage",
  "ExportUserLabelsPackage",
  "ExportTrainingPackage",
  "ExportFullPackage",
  "ExtractClipAndLabels",
  "ExtractClipLabelsPackage",
  "CopyTrack",
]);

/** Topics that only move the playhead/camera — never a data edit (#468). */
const NAVIGATION_TOPICS: ReadonlySet<UpdateTopic> = new Set([
  UpdateTopic.Frame,
  UpdateTopic.View,
]);

export class CommandContext {
  /** Stack of executed commands for change tracking. */
  private changeStack: ChangeRecord[] = [];

  /** Undo stack: snapshots of state before each mutating command. */
  private undoStack: UndoSnapshot[] = [];

  /** Redo stack: snapshots for redoing undone commands. */
  private redoStack: UndoSnapshot[] = [];

  /** Listeners notified when topics are signaled. */
  private listeners: Set<UpdateListener> = new Set();

  constructor() {
    // Snapshots hold references into one Labels object (its frames, videos,
    // skeletons, tracks) and restore by writing them into whatever `labels` is
    // current, so undoing across a project replacement grafts the old project
    // into the new one. Every replacement (open, New Project, draft restore,
    // open predictions) swaps the `labels` object, so drop history whenever it
    // changes identity.
    useAppStore.subscribe(
      (s) => s.labels,
      () => this.reset(),
    );
  }

  /** Discard the undo and redo history. */
  reset(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }

  /**
   * Take a snapshot of the current frame state. Public so a command using
   * `skipAutoSnapshot` can manage its own single-frame undo (the single-frame
   * analogue of {@link takeAllFramesSnapshot}).
   */
  takeSnapshot(commandName: string): UndoSnapshot {
    const { labels, video, frameIdx, instance } = this.state;
    let frame: SingleFrameData | null = null;
    let selectedIdx = -1;

    if (labels && video) {
      const frames = labels.find({ video, frameIdx });
      if (frames.length > 0) {
        const lf = frames[0];
        frame = captureFrames([lf])[0];
        if (instance) {
          selectedIdx = lf.instances.indexOf(instance);
        }
      }
    }

    return {
      commandName,
      frame,
      allFrames: null,
      scopedFrames: null,
      trackRefs: null,
      tracks: labels ? [...labels.tracks] : [],
      trackNames: labels ? labels.tracks.map((t) => t.name) : [],
      categories: labels ? captureCategories(labels) : [],
      skeletons: labels ? [...labels.skeletons] : [],
      selectedIdx,
      activeVideo: video,
      activeFrameIdx: frameIdx,
    };
  }

  /**
   * Take a snapshot of ALL labeled frames (for bulk operations). Pass
   * `projectLists` for a command that can change the project's videos or
   * suggestions (e.g. `Labels.merge`), so undo restores those lists too.
   */
  takeAllFramesSnapshot(commandName: string, opts?: { projectLists?: boolean }): UndoSnapshot {
    const { labels, video, frameIdx, instance } = this.state;
    let allFrames: SingleFrameData[] = [];
    let selectedIdx = -1;

    if (labels) {
      allFrames = captureFrames(labels.labeledFrames);
      if (video && instance) {
        const frames = labels.find({ video, frameIdx });
        if (frames.length > 0) {
          selectedIdx = frames[0].instances.indexOf(instance);
        }
      }
    }

    return {
      commandName,
      frame: null,
      allFrames,
      scopedFrames: null,
      trackRefs: null,
      tracks: labels ? [...labels.tracks] : [],
      trackNames: labels ? labels.tracks.map((t) => t.name) : [],
      categories: labels ? captureCategories(labels) : [],
      skeletons: labels ? [...labels.skeletons] : [],
      ...(opts?.projectLists && labels
        ? { videos: [...labels.videos], suggestions: [...labels.suggestions] }
        : {}),
      selectedIdx,
      activeVideo: video,
      activeFrameIdx: frameIdx,
    };
  }

  /**
   * Take a snapshot of one video's frames strictly after `minFrameIdx` (and,
   * if given, at or before `maxFrameIdx` — e.g. a user-selected seekbar
   * range), plus the matching `LabeledFrame[]` (sorted by frameIdx) for that
   * same range — a single traversal shared by the snapshot AND the caller's
   * own mutation loop, instead of {@link takeAllFramesSnapshot}'s
   * full-project clone plus a separate `labels.find({video})` scan (which,
   * without a `frameIdx`, falls into sleap-io.js's O(total project frames)
   * linear-scan path).
   *
   * Only safe for a bulk op that can PROVABLY never touch any other video or
   * any frame outside `(minFrameIdx, maxFrameIdx]`, and never creates/deletes
   * frames (see {@link UndoSnapshot.scopedFrames} — currently
   * TransposeInstances/PropagateTrackLabels's track-swap propagation).
   */
  takeVideoFramesSnapshotFrom(
    commandName: string,
    video: Video,
    minFrameIdx: number,
    maxFrameIdx?: number,
  ): { snapshot: UndoSnapshot; frames: LabeledFrame[] } {
    const { labels, video: activeVideo, frameIdx: activeFrameIdx, instance } = this.state;
    let scopedFrames: SingleFrameData[] = [];
    const frames: LabeledFrame[] = [];
    let selectedIdx = -1;

    if (labels) {
      for (const lf of labels.labeledFrames) {
        if (lf.video !== video || lf.frameIdx <= minFrameIdx) continue;
        if (maxFrameIdx !== undefined && lf.frameIdx > maxFrameIdx) continue;
        frames.push(lf);
      }
      scopedFrames = captureFrames(frames);
      frames.sort((a, b) => a.frameIdx - b.frameIdx);

      if (activeVideo && instance) {
        const activeFrames = labels.find({ video: activeVideo, frameIdx: activeFrameIdx });
        if (activeFrames.length > 0) {
          selectedIdx = activeFrames[0].instances.indexOf(instance);
        }
      }
    }

    const snapshot: UndoSnapshot = {
      commandName,
      frame: null,
      allFrames: null,
      scopedFrames,
      trackRefs: null,
      tracks: labels ? [...labels.tracks] : [],
      trackNames: labels ? labels.tracks.map((t) => t.name) : [],
      categories: labels ? captureCategories(labels) : [],
      skeletons: labels ? [...labels.skeletons] : [],
      selectedIdx,
      activeVideo,
      activeFrameIdx,
    };

    return { snapshot, frames };
  }

  /**
   * Snapshot just the frames at `keys` (each as it is now, or null if it
   * doesn't exist), for a bulk edit that only touches those frames but may
   * create or delete some. See {@link UndoSnapshot.editedFrames}. Pass
   * `suggestions` if the edit changes the suggestions list, so undo restores it.
   */
  takeEditedFramesSnapshot(
    commandName: string,
    keys: { video: Video; frameIdx: number }[],
    opts?: { suggestions?: boolean },
  ): UndoSnapshot {
    const { labels, video, frameIdx, instance } = this.state;
    const seen = new Set<string>();
    const unique: { video: Video; frameIdx: number }[] = [];
    const videoIds = new Map<Video, number>();
    for (const k of keys) {
      if (!videoIds.has(k.video)) videoIds.set(k.video, videoIds.size);
      const id = `${videoIds.get(k.video)}:${k.frameIdx}`;
      if (seen.has(id)) continue;
      seen.add(id);
      unique.push(k);
    }
    const live = unique.map((k) => (labels ? (labels.find({ video: k.video, frameIdx: k.frameIdx })[0] ?? null) : null));
    const captured = captureFrames(live.filter((lf): lf is LabeledFrame => lf !== null));
    let next = 0;
    const editedFrames: EditedFrame[] = unique.map((k, i) => ({
      videoRef: k.video,
      frameIdx: k.frameIdx,
      data: live[i] ? captured[next++] : null,
    }));
    let selectedIdx = -1;
    if (labels && video && instance) {
      const current = labels.find({ video, frameIdx })[0];
      if (current) selectedIdx = current.instances.indexOf(instance);
    }
    return {
      commandName,
      frame: null,
      allFrames: null,
      scopedFrames: null,
      trackRefs: null,
      editedFrames,
      tracks: labels ? [...labels.tracks] : [],
      trackNames: labels ? labels.tracks.map((t) => t.name) : [],
      categories: labels ? captureCategories(labels) : [],
      skeletons: labels ? [...labels.skeletons] : [],
      ...(opts?.suggestions && labels ? { suggestions: [...labels.suggestions] } : {}),
      selectedIdx,
      activeVideo: video,
      activeFrameIdx: frameIdx,
    };
  }

  /**
   * Take a track-assignments-only snapshot of `frames` (plus the project's
   * static ROIs), for a command that changes nothing but `.track` fields and
   * the track list — never creating, deleting or reordering anything. Stores
   * one reference per instance/annotation instead of copying frames (#487
   * review: an all-frames copy made Delete Track take seconds and hundreds of
   * MB per undo step on a large tracked project).
   */
  takeTrackSnapshot(commandName: string, frames: LabeledFrame[]): UndoSnapshot {
    const { labels, video, frameIdx, instance } = this.state;
    let selectedIdx = -1;
    if (labels && video && instance) {
      const current = labels.find({ video, frameIdx })[0];
      if (current) selectedIdx = current.instances.indexOf(instance);
    }
    return {
      commandName,
      frame: null,
      allFrames: null,
      scopedFrames: null,
      trackRefs: {
        frames: frames.map((lf) => ({
          videoRef: lf.video,
          frameIdx: lf.frameIdx,
          tracks: frameTrackHolders(lf).map((h) => h.track ?? null),
        })),
        staticRois: labels ? staticRoiHolders(labels).map((r) => r.track ?? null) : [],
      },
      tracks: labels ? [...labels.tracks] : [],
      trackNames: labels ? labels.tracks.map((t) => t.name) : [],
      categories: labels ? captureCategories(labels) : [],
      skeletons: labels ? [...labels.skeletons] : [],
      selectedIdx,
      activeVideo: video,
      activeFrameIdx: frameIdx,
    };
  }

  /** The live frames a track snapshot covers (frames that no longer exist are skipped). */
  private framesFor(keys: { videoRef: Video; frameIdx: number }[]): (LabeledFrame | null)[] {
    const { labels } = this.state;
    const byVideo = new Map<Video, Map<number, LabeledFrame>>();
    for (const lf of labels?.labeledFrames ?? []) {
      let m = byVideo.get(lf.video);
      if (!m) byVideo.set(lf.video, (m = new Map()));
      m.set(lf.frameIdx, lf);
    }
    return keys.map((k) => byVideo.get(k.videoRef)?.get(k.frameIdx) ?? null);
  }

  /** Push a custom snapshot onto the undo stack. */
  pushUndoSnapshot(snapshot: UndoSnapshot): void {
    this.undoStack.push(snapshot);
    if (this.undoStack.length > MAX_UNDO_STACK) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
    // Record which frames a skip-auto-snapshot command dirtied (incremental
    // autosave). Reads only frame identity off the snapshot — no re-serialize.
    dirtyFrameTracker.markFromSnapshot(snapshot);
  }

  /** Move the view to the video + frame a single-frame snapshot was taken on. */
  private goToSnapshotFrame(snapshot: UndoSnapshot): void {
    const { labels } = this.state;
    const video = snapshot.frame?.videoRef ?? snapshot.activeVideo;
    const frameIdx = snapshot.frame?.frameIdx ?? snapshot.activeFrameIdx;
    if (!labels || !video || !labels.videos.includes(video)) return;
    if (this.state.video !== video) this.state.setVideo(video);
    if (this.state.frameIdx !== frameIdx) this.state.setFrameIdx(frameIdx);
  }

  /**
   * After a multi-frame restore, point `labeledFrame` at the frame on screen.
   * Multi-frame undo leaves the view where it is, so this must be the viewed
   * frame, not the one the snapshot was taken on — otherwise that frame's
   * instances are drawn over the viewed frame's image and edits land there
   * (#487). The snapshot's selection only applies when they are the same frame.
   */
  private showViewedFrame(snapshot: UndoSnapshot): void {
    const { labels, video, frameIdx } = this.state;
    if (!labels || !video) return;
    const lf = labels.find({ video, frameIdx })[0] ?? null;
    this.state.setLabeledFrame(lf);
    const sameFrame = video === snapshot.activeVideo && frameIdx === snapshot.activeFrameIdx;
    this.state.setInstance(
      lf && sameFrame && snapshot.selectedIdx >= 0 && snapshot.selectedIdx < lf.instances.length
        ? lf.instances[snapshot.selectedIdx]
        : null,
    );
  }

  /** Restore state from a snapshot. Returns a snapshot of the state being replaced. */
  private restoreSnapshot(snapshot: UndoSnapshot): UndoSnapshot {
    const { labels } = this.state;
    if (!labels) return this.takeSnapshot(snapshot.commandName);

    // A single-frame snapshot belongs to one frame: go there first, so the
    // restored instances are shown on their own frame (not drawn over whatever
    // frame the user browsed to), further edits land there, and the redo
    // snapshot below captures that frame rather than the one being viewed
    // (#487). Plain store navigation — no undo step, redo untouched. Multi-frame
    // snapshots (e.g. Delete Predictions) leave the view where it is.
    if (!snapshot.allFrames && !snapshot.scopedFrames && !snapshot.trackRefs && !snapshot.editedFrames) {
      this.goToSnapshotFrame(snapshot);
    }

    // If this is a multi-frame snapshot, take a matching before-snapshot —
    // scoped to the same (video, frame-range) the original snapshot covered
    // when possible, so undo/redo of a scoped op (e.g. PropagateTrackLabels)
    // never pays for a full-project clone/scan.
    let before: UndoSnapshot;
    const trackFrames = snapshot.trackRefs ? this.framesFor(snapshot.trackRefs.frames) : [];
    if (snapshot.editedFrames) {
      before = this.takeEditedFramesSnapshot(
        snapshot.commandName,
        snapshot.editedFrames.map((f) => ({ video: f.videoRef, frameIdx: f.frameIdx })),
      );
    } else if (snapshot.trackRefs) {
      before = this.takeTrackSnapshot(
        snapshot.commandName,
        trackFrames.filter((lf): lf is LabeledFrame => lf !== null),
      );
    } else if (snapshot.allFrames) {
      before = this.takeAllFramesSnapshot(snapshot.commandName);
    } else if (snapshot.scopedFrames) {
      const scopedVideo = snapshot.scopedFrames[0]?.videoRef ?? null;
      const minFrameIdx =
        snapshot.scopedFrames.length > 0
          ? Math.min(...snapshot.scopedFrames.map((f) => f.frameIdx)) - 1
          : -Infinity;
      before = scopedVideo
        ? this.takeVideoFramesSnapshotFrom(snapshot.commandName, scopedVideo, minFrameIdx).snapshot
        : this.takeSnapshot(snapshot.commandName);
    } else {
      before = this.takeSnapshot(snapshot.commandName);
    }
    // The redo step records the videos/suggestions only if this step did.
    if (snapshot.videos) before.videos = [...labels.videos];
    if (snapshot.suggestions) before.suggestions = [...labels.suggestions];

    // Restore tracks and skeletons, plus the videos/suggestions if this step
    // recorded them, so undoing a merge that added a video/skeleton reverts it
    // instead of leaving an orphan (e.g. status bar stuck on "Video 1 / 2").
    labels.tracks = [...snapshot.tracks];
    snapshot.tracks.forEach((t, i) => {
      if (i < snapshot.trackNames.length) t.name = snapshot.trackNames[i];
    });
    if (snapshot.videos) labels.videos = [...snapshot.videos];
    labels.skeletons = [...snapshot.skeletons];
    if (snapshot.categories) {
      labels.categories = snapshot.categories.map((c) => new Category({ name: c.name, metadata: { ...c.metadata } }));
    }
    if (snapshot.suggestions) labels.suggestions = [...snapshot.suggestions];

    if (snapshot.allFrames) {
      // Multi-frame restore: rebuild all labeled frames
      // First, remove all existing labeled frames
      labels.labeledFrames.length = 0;

      // Restore each frame (one cloning pass, so links between frames hold)
      const restored = snapshot.allFrames.map(
        (frameData) =>
          [new LabeledFrame({ video: frameData.videoRef, frameIdx: frameData.frameIdx }), frameData] as [
            LabeledFrame,
            SingleFrameData,
          ],
      );
      applyFrames(restored);
      for (const [lf] of restored) labels.labeledFrames.push(lf);
      // We rebuilt `labeledFrames` in place (not via io's mutators), so io's
      // internal frame/track indices are stale. They're guarded only by frame
      // COUNT, so when a merge left the count unchanged (e.g. keep_both on an
      // overlapping frame: donor frames all matched existing ones) the guard
      // never fires and `find()` below hands back the pre-undo (merged) frames.
      // Force a rebuild so the view-restore find — and every later find — sees
      // the restored frames.
      labels.reindex();

      this.showViewedFrame(snapshot);
    } else if (snapshot.editedFrames) {
      // Edited-frames restore: put each listed frame back as it was —
      // patched in place, re-created, or removed if it didn't exist. Every
      // other frame is left alone.
      const targets: [LabeledFrame, SingleFrameData][] = [];
      const drop = new Set<LabeledFrame>();
      for (const f of snapshot.editedFrames) {
        const lf = labels.find({ video: f.videoRef, frameIdx: f.frameIdx })[0] ?? null;
        if (!f.data) {
          if (lf) drop.add(lf);
        } else if (lf) {
          targets.push([lf, f.data]);
        } else {
          const made = new LabeledFrame({ video: f.videoRef, frameIdx: f.frameIdx });
          labels.labeledFrames.push(made);
          targets.push([made, f.data]);
        }
      }
      if (drop.size > 0) {
        const kept = labels.labeledFrames.filter((lf) => !drop.has(lf));
        labels.labeledFrames.length = 0;
        labels.labeledFrames.push(...kept);
      }
      applyFrames(targets);
      labels.reindex();

      this.showViewedFrame(snapshot);
    } else if (snapshot.scopedFrames) {
      // Scoped multi-frame restore: patch only the (video, frameIdx) frames
      // this snapshot covers, in place — every frame outside that scope
      // (other videos, or this video's frames at/before the original cutoff)
      // is left untouched, unlike the `allFrames` branch above which wipes
      // and rebuilds every labeled frame in the project. Safe because a
      // scoped snapshot is only ever taken for an op that never creates or
      // deletes frames (see `UndoSnapshot.scopedFrames`), so every entry is
      // guaranteed to already exist.
      const targets: [LabeledFrame, SingleFrameData][] = [];
      for (const frameData of snapshot.scopedFrames) {
        const frames = labels.find({ video: frameData.videoRef, frameIdx: frameData.frameIdx });
        if (frames.length > 0) targets.push([frames[0], frameData]);
      }
      applyFrames(targets);

      this.showViewedFrame(snapshot);
    } else if (snapshot.trackRefs) {
      // Track-only restore: put each holder's track back, by position, in
      // place. Nothing else on any frame changes, so the view and the
      // selected instance stay as they are.
      const restoreTracks = (holders: TrackHolder[], tracks: (Track | null)[]) => {
        const n = Math.min(holders.length, tracks.length);
        for (let i = 0; i < n; i++) holders[i].track = tracks[i];
      };
      snapshot.trackRefs.frames.forEach((data, i) => {
        const lf = trackFrames[i];
        if (lf) restoreTracks(frameTrackHolders(lf), data.tracks);
      });
      restoreTracks(staticRoiHolders(labels), snapshot.trackRefs.staticRois);
    } else if (snapshot.frame) {
      const video = snapshot.frame.videoRef;

      // Find the labeled frame
      const frames = labels.find({ video, frameIdx: snapshot.frame!.frameIdx });

      if (frames.length > 0) {
        // Restore instances on existing frame
        const lf = frames[0];
        applyFrames([[lf, snapshot.frame]]);
        this.state.setLabeledFrame(lf);

        // Restore selection
        if (
          snapshot.selectedIdx >= 0 &&
          snapshot.selectedIdx < lf.instances.length
        ) {
          this.state.setInstance(lf.instances[snapshot.selectedIdx]);
        } else {
          this.state.setInstance(null);
        }
      } else {
        // Frame was deleted, re-create it
        const lf = new LabeledFrame({
          video,
          frameIdx: snapshot.frame.frameIdx,
        });
        applyFrames([[lf, snapshot.frame]]);
        labels.labeledFrames.push(lf);
        this.state.setLabeledFrame(lf);
        this.state.setInstance(null);
      }
    } else {
      // Null frame snapshot = no LabeledFrame should exist
      const video = snapshot.activeVideo;
      if (video) {
        const frames = labels.find({ video, frameIdx: snapshot.activeFrameIdx });
        if (frames.length > 0) {
          const idx = labels.labeledFrames.indexOf(frames[0]);
          if (idx !== -1) labels.labeledFrames.splice(idx, 1);
        }
      }
      this.state.setLabeledFrame(null);
      this.state.setInstance(null);
    }

    // The single-frame branches above also mutate `labeledFrames` directly
    // (re-creating a deleted frame, or splicing one out) or swap a frame's
    // `instances`, any of which can desync io's count-guarded indices. Rebuild
    // once more so subsequent finds/track lookups are correct. (Idempotent with
    // the multi-frame branch's reindex — it just nulls the caches.)
    labels.reindex();

    this.state.markChanged();
    // Undo/redo bypass execute()'s dirty hook, so mark the restored frames dirty
    // here — otherwise an undone/redone edit would be missed by the incremental
    // autosave. The snapshot's scope IS the set of frames the restore rewrote.
    dirtyFrameTracker.markFromSnapshot(snapshot);
    return before;
  }

  /**
   * Check if a command mutates data: it has at least one topic other than
   * Frame/View. Frame/View-only commands (Go to frame, next labeled frame, …)
   * just move the playhead or the camera, so they take no undo step, keep the
   * redo stack, and don't dirty the autosave (#468). Their topics are still
   * signalled, so Frame listeners hear about the move.
   */
  private isMutating(command: Command): boolean {
    return command.topics.some((t) => !NAVIGATION_TOPICS.has(t));
  }

  /** Execute a command, track the change, and signal updates. */
  async execute(
    command: Command,
    params?: Record<string, unknown>,
    options?: { undoLabel?: string }
  ): Promise<void> {
    // A project opened View only can't be edited: refuse any data change
    // (the toast offers to allow editing). Opening or starting another
    // project is not an edit of this one.
    if (
      (this.isMutating(command) || command.editsWithoutTopics) &&
      !PROJECT_REPLACING_COMMANDS.has(command.name) &&
      refuseEditIfViewOnly()
    ) {
      return;
    }

    // A project whose poses are still being read (a large predictions file
    // opens before they are all in): an edit, a save or an export would work
    // on, or write, empty poses. They wait for the rest; moving around and
    // opening another project do not.
    // (Checked without awaiting when nothing is pending, the usual case: a
    // synchronous command must still take effect before execute() first yields.)
    if (
      pointsPending() &&
      (this.isMutating(command) ||
        command.editsWithoutTopics ||
        WHOLE_PROJECT_COMMANDS.has(command.name)) &&
      !PROJECT_REPLACING_COMMANDS.has(command.name) &&
      !(await waitForPoints(humanizeCommandName(command.name)))
    ) {
      return;
    }

    // Snapshot before mutating commands for undo
    // (commands with skipAutoSnapshot handle their own snapshots)
    let autoSnapshot: UndoSnapshot | null = null;
    if (this.isMutating(command) && !command.skipAutoSnapshot) {
      autoSnapshot = this.takeSnapshot(command.name);
      if (options?.undoLabel) autoSnapshot.label = options.undoLabel;
      this.undoStack.push(autoSnapshot);
      if (this.undoStack.length > MAX_UNDO_STACK) {
        this.undoStack.shift();
      }
      // Clear redo stack on new action
      this.redoStack.length = 0;
    }

    // Feature usage (a no-op unless usage sharing is on). Counted before the
    // command runs so that an error it throws is reported as following it.
    countCommand(command.name);

    await command.execute(this, params);

    // Record which frames this edit dirtied for the incremental autosave. The
    // auto-snapshot (taken above) already carries the affected-frame identity;
    // skip-auto-snapshot commands mark via their own pushUndoSnapshot instead.
    if (autoSnapshot) dirtyFrameTracker.markFromSnapshot(autoSnapshot);

    // Track the change
    this.changeStack.push({
      commandName: command.name,
      topics: command.topics,
      timestamp: Date.now(),
    });

    // Signal which topics changed
    if (command.topics.length > 0) {
      this.signalUpdate(command.topics);
    }
  }

  /** Undo the last mutating command. Returns true if an undo was performed. */
  undo(): boolean {
    const snapshot = this.undoStack.pop();
    if (!snapshot) return false;

    const redoSnapshot = this.restoreSnapshot(snapshot);
    redoSnapshot.label = snapshot.label;
    snapshot.sideEffect?.undo();
    redoSnapshot.sideEffect = snapshot.sideEffect;
    this.redoStack.push(redoSnapshot);
    // Undoing "Add skeleton" removes the active skeleton from the project.
    this.state.reconcileActiveSkeleton();
    // restoreSnapshot reverts the data, but the canvas instance overlay repaints
    // only when `overlayVersion` changes (VideoPlayer's draw effect depends on it)
    // — nothing in the undo path bumped it, so instances a merge added to the
    // current frame stayed drawn after undo. Force the overlay to redraw.
    this.state.bumpOverlayVersion();
    this.signalUpdate([
      UpdateTopic.Labels,
      UpdateTopic.Frame,
      UpdateTopic.Instance,
      UpdateTopic.Tracks,
    ]);
    // Undo/redo are otherwise silent (only the status bar changes) — surface a
    // short, self-replacing toast naming the action so ⌘Z has visible feedback.
    toast.info(`Undid ${snapshot.label ?? humanizeCommandName(snapshot.commandName)}`, {
      id: "undo-redo",
      duration: 1400,
    });
    return true;
  }

  /** Redo the last undone command. Returns true if a redo was performed. */
  redo(): boolean {
    const snapshot = this.redoStack.pop();
    if (!snapshot) return false;

    const undoSnapshot = this.restoreSnapshot(snapshot);
    undoSnapshot.label = snapshot.label;
    snapshot.sideEffect?.redo();
    undoSnapshot.sideEffect = snapshot.sideEffect;
    this.undoStack.push(undoSnapshot);
    this.state.reconcileActiveSkeleton();
    this.state.bumpOverlayVersion();
    this.signalUpdate([
      UpdateTopic.Labels,
      UpdateTopic.Frame,
      UpdateTopic.Instance,
      UpdateTopic.Tracks,
    ]);
    toast.info(`Redid ${snapshot.label ?? humanizeCommandName(snapshot.commandName)}`, {
      id: "undo-redo",
      duration: 1400,
    });
    return true;
  }

  /** Check if undo is available. */
  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  /** Check if redo is available. */
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /**
   * Get the name of the command that would be undone: its undo label when it
   * has one (shown as-is, since humanizing leaves a sentence unchanged).
   */
  get undoCommandName(): string | null {
    const top = this.undoStack[this.undoStack.length - 1];
    return top ? (top.label ?? top.commandName) : null;
  }

  /** Get the name of the command that would be redone (see undoCommandName). */
  get redoCommandName(): string | null {
    const top = this.redoStack[this.redoStack.length - 1];
    return top ? (top.label ?? top.commandName) : null;
  }

  /**
   * What the Edit menu calls the step ⌘Z would undo: its undo label as given
   * (free text, e.g. the AI agent's reason — never re-cased), else the humanized
   * command name.
   */
  get undoLabel(): string | null {
    const top = this.undoStack[this.undoStack.length - 1];
    return top ? (top.label ?? humanizeCommandName(top.commandName)) : null;
  }

  /** The redo counterpart of {@link undoLabel}. */
  get redoLabel(): string | null {
    const top = this.redoStack[this.redoStack.length - 1];
    return top ? (top.label ?? humanizeCommandName(top.commandName)) : null;
  }

  /** Notify listeners that specific topics have changed. */
  signalUpdate(topics: UpdateTopic[]): void {
    for (const listener of this.listeners) {
      listener(topics);
    }
  }

  /** Register a listener for update signals. */
  onUpdate(listener: UpdateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Get the full change history. */
  getChangeStack(): ReadonlyArray<ChangeRecord> {
    return this.changeStack;
  }

  /** Direct access to the Zustand store's getState for reading. */
  get state(): AppState {
    return useAppStore.getState();
  }

  /** Direct access to the Zustand store's setState for writing. */
  setState(
    partial:
      | Partial<AppState>
      | ((state: AppState) => Partial<AppState>)
  ): void {
    useAppStore.setState(partial as Parameters<typeof useAppStore.setState>[0]);
  }
}

/** Singleton command context for the application. */
export const commandContext = new CommandContext();
