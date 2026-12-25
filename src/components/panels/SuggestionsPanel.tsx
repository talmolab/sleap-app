/**
 * Suggestions panel: lists suggested frames for labeling.
 *
 * Shows video name and frame index for each suggestion with sorting,
 * score display, and configurable generation methods.
 */

import {
  useState,
  useMemo,
  useReducer,
  useRef,
  useEffect,
  useLayoutEffect,
} from "react";
import { useAppStore } from "../../stores/appStore";
import { computeVirtualWindow } from "../../lib/virtualWindow";
import {
  suggestionExists,
  addSuggestionFrame,
  removeSuggestionAt,
  labeledSummary,
  mergeSuggestions,
  shuffleSuggestions,
  removeUnlabeledSuggestions,
  userLabeledFramesAsSuggestions,
} from "../../lib/suggestionEdits";
import { toast } from "@/lib/notify";
import { dirtyFrameTracker } from "@/lib/autosaveDirty";
import { cn } from "@/lib/utils";
import { frameHasUserLabels } from "@/lib/frameLabeling";
import { isDoneFor, targetKey } from "@/lib/doneFrames";
import { doneTargetLabel, projectTargetsAt } from "@/lib/frameDoneUi";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { PredictedInstance } from "@talmolab/sleap-io.js";
import type { Labels, SuggestionFrame, Video } from "../../types";
import {
  runSuggestionGeneration,
  poseSuggestionBlockedMessage,
  type GenerationMethod,
  type GenerateParams,
} from "../../lib/suggestionStrategies";
import {
  runImageFeatureSuggestions,
  type ImageFeaturesParams,
  type ProgressPhase,
} from "../../lib/imageFeatures";
import { refuseEditIfViewOnly } from "@/lib/slpAccess";

/** Extract just the basename from a file path. */
function basename(path: string | string[]): string {
  const p = Array.isArray(path) ? path[0] ?? "" : path;
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

/** Row height (px) assumed until a real row is measured (tests have no layout). */
const DEFAULT_ROW_HEIGHT = 18;

type SortColumn = "index" | "video" | "frame" | "score";
type SortDir = "asc" | "desc";

/**
 * What the generation progress bar renders. Both generation paths normalize
 * into this shape so there is ONE bar, not one per strategy family.
 *
 * `pct` is null for a phase with no measurable total (image_features
 * clustering, which is a single opaque worker call) — the bar then sits full
 * and relies on the shimmer to show it's still working.
 */
interface GenProgress {
  pct: number | null;
  label: string;
}

/** Normalize an image_features tick into {@link GenProgress}. */
function decodeProgress(
  phase: ProgressPhase,
  done: number,
  total: number,
): GenProgress {
  if (phase === "clustering") return { pct: null, label: "Clustering…" };
  return {
    pct: total > 0 ? (done / total) * 100 : 0,
    label: `Decoding ${done}/${total}`,
  };
}

/**
 * Per-frame prediction-score summary shown in the Score column.
 *
 * All values are over the frame's PREDICTED instances' `PredictedInstance.score`
 * (SLEAP's instance/grouping score — NOT bounded to [0, 1] and distinct from
 * per-point confidence).
 */
interface FrameScoreInfo {
  /**
   * Lowest instance score in the frame — the weakest instance, and the value
   * the `prediction_score` method actually compares against its Score limit (it
   * counts instances at/below the limit). Shown as the Score column value so a
   * generated row never appears to exceed the limit.
   */
  min: number;
  /** Mean instance score — frame-level quality; matches the Frames panel. */
  mean: number;
  /** All predicted-instance scores, ascending (for the breakdown tooltip). */
  scores: number[];
}

/**
 * Summarize a suggested frame's predicted-instance scores, or `null` when the
 * frame has no scored predictions.
 */
export function computeFrameScore(
  suggestion: SuggestionFrame,
  labels: {
    find: (opts: { video: Video; frameIdx: number }) => {
      instances: { score?: number }[];
      bboxes?: { score?: number; isPredicted?: boolean }[];
    }[];
  } | null
): FrameScoreInfo | null {
  if (!labels) return null;

  const frames = labels.find({
    video: suggestion.video,
    frameIdx: suggestion.frameIdx,
  });
  if (frames.length === 0) return null;

  // Predicted poses; on a frame a box detector predicted (boxes, no poses),
  // the predicted boxes' scores instead.
  const poses = frames[0].instances.filter(
    (inst) => inst instanceof PredictedInstance
  );
  const predicted: { score?: number }[] =
    poses.length > 0 ? poses : (frames[0].bboxes ?? []).filter((b) => b.isPredicted);
  if (predicted.length === 0) return null;

  const scores: number[] = [];
  for (const inst of predicted) {
    if (typeof inst.score === "number" && !isNaN(inst.score)) {
      scores.push(inst.score);
    }
  }
  if (scores.length === 0) return null;

  scores.sort((a, b) => a - b);
  const mean = scores.reduce((sum, s) => sum + s, 0) / scores.length;
  return { min: scores[0], mean, scores };
}

/** One suggestion plus what its table row shows. */
interface SuggestionEntry {
  suggestion: SuggestionFrame;
  /** Index into `labels.suggestions` (the table may be sorted differently). */
  originalIndex: number;
  score: FrameScoreInfo | null;
  hasLabels: boolean;
  isNegative: boolean;
}

/**
 * One suggestions-table row. It asks the store whether it is the current frame
 * itself, so a frame change re-renders only the rows whose highlight flips, not
 * the whole panel (#711).
 */
function SuggestionRow({
  entry,
  selected,
  onSelect,
}: {
  entry: SuggestionEntry;
  selected: boolean;
  onSelect: (entry: SuggestionEntry) => void;
}) {
  const { suggestion, score } = entry;
  const isCurrent = useAppStore(
    (s) => s.video === suggestion.video && s.frameIdx === suggestion.frameIdx
  );
  const videoName = basename(suggestion.video.filename);

  return (
    <TableRow
      onClick={() => onSelect(entry)}
      className={cn(
        "cursor-pointer border-b-0",
        selected || isCurrent
          ? "bg-orange-500/10 border-l-2 border-l-orange-500 text-foreground"
          : "hover:bg-muted/50 text-foreground"
      )}
    >
      <TableCell className="py-0.5 px-2 text-xs overflow-hidden">
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="block truncate">{videoName}</span>
          </TooltipTrigger>
          <TooltipContent side="left">{videoName}</TooltipContent>
        </Tooltip>
      </TableCell>
      <TableCell className="py-0.5 px-2 text-xs text-right tabular-nums">
        {suggestion.frameIdx}
      </TableCell>
      <TableCell className="py-0.5 px-2 text-xs text-right tabular-nums text-muted-foreground">
        {suggestion.group || "0"}
      </TableCell>
      <TableCell className="py-0.5 px-1 text-xs text-center">
        {entry.hasLabels && (
          <span
            className={cn(
              "inline-block w-2 h-2 rounded-full",
              entry.isNegative ? "bg-red-500" : "bg-green-500",
            )}
            title={entry.isNegative ? "Negative (background) frame" : "Has user labels"}
          />
        )}
      </TableCell>
      <TableCell className="py-0.5 px-2 text-xs text-right tabular-nums text-muted-foreground">
        {score ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="cursor-help underline decoration-dotted decoration-muted-foreground/50 underline-offset-2">
                {score.mean.toFixed(2)}
              </span>
            </TooltipTrigger>
            <TooltipContent side="left">
              <div className="tabular-nums">
                Instances: {score.scores.map((v) => v.toFixed(2)).join(", ")}
                <br />
                min {score.min.toFixed(2)}
              </div>
            </TooltipContent>
          </Tooltip>
        ) : (
          "--"
        )}
      </TableCell>
    </TableRow>
  );
}

/** Target video set for generation: all videos or just the current one. */
type GenerationTarget = "all" | "current";

/** Human labels for the method <Select> (keys are GenerationMethod values). */
const METHOD_LABELS: Record<GenerationMethod, string> = {
  stride: "Stride",
  random: "Random",
  frame_chunk: "Frame chunk",
  prediction_score: "Prediction score",
  velocity: "Velocity",
  max_displacement: "Max displacement",
  image_features: "Image features",
};

/** Parse a positive-int input value, falling back to the previous value. */
function parseIntInput(raw: string, prev: number): number {
  const v = parseInt(raw, 10);
  return Number.isNaN(v) ? prev : v;
}

/** Props for {@link SuggestionsPanel}. */
export interface SuggestionsPanelProps {
  /**
   * Initial generation method. Production callers omit this (defaults to
   * "stride"); it exists as a test seam so the render test can mount directly
   * into a non-default method without driving the Radix <Select> popover, which
   * is unreliable in happy-dom.
   */
  initialMethod?: GenerationMethod;
  /**
   * Initial target video set. Production callers omit this (defaults to
   * "current"); a test seam like {@link initialMethod} so a test can mount
   * directly into the all-videos path without driving the Radix Target popover.
   */
  initialTarget?: GenerationTarget;
}

export function SuggestionsPanel({
  initialMethod = "stride",
  initialTarget = "all",
}: SuggestionsPanelProps = {}) {
  const labels = useAppStore((s) => s.labels);
  const currentVideo = useAppStore((s) => s.video);
  const skeleton = useAppStore((s) => s.skeleton);
  const setVideo = useAppStore((s) => s.setVideo);
  const setFrameIdx = useAppStore((s) => s.setFrameIdx);
  // Image-features ROI crop tool (session-only store state; shared with the canvas).
  const roiDrawActive = useAppStore((s) => s.imageFeatureRoiDrawActive);
  const setRoiDrawActive = useAppStore((s) => s.setImageFeatureRoiDrawActive);
  const setImageFeatureRoi = useAppStore((s) => s.setImageFeatureRoi);
  const imageFeatureRois = useAppStore((s) => s.imageFeatureRois);
  const resetImageFeatureRoi = useAppStore((s) => s.resetImageFeatureRoi);
  // Re-render when labels are edited elsewhere. The edit counter, NOT
  // `overlayVersion`: that one also ticks on every animation frame of a node
  // drag, which rescanned and re-sorted every suggestion each tick (#711).
  // See Seekbar.tsx for the same pattern.
  const editSeq = useAppStore((s) => s.editSeq);
  // Relinking a video changes its filename in place without being an edit.
  const videoRevision = useAppStore((s) => s.videoRevision);

  // --- Generation method + per-method params (PyQt defaults) ---
  const [method, setMethod] = useState<GenerationMethod>(initialMethod);

  // The Image Features "Set region" tool (the canvas ROI-draw crosshair + the
  // drawn region) is only meaningful while the Image Features method is on
  // screen. It lives in GLOBAL store state shared with the canvas — VideoPlayer
  // gates drag-capture on imageFeatureRoiDrawActive — so unless it is actively
  // torn down it leaks: the canvas keeps hijacking drags into ROI mode on every
  // tab. Reset it (exit draw-mode AND drop the transient region) whenever the
  // active method isn't image_features, and on unmount (panel closed / collapsed
  // / hidden, or — single-panel mode — switched away). This also covers "Allow
  // Multiple Panels", where the panel never unmounts: a method change fires the
  // first effect, so the reset doesn't depend on unmount.
  useEffect(() => {
    if (method !== "image_features") resetImageFeatureRoi();
  }, [method, resetImageFeatureRoi]);
  useEffect(() => {
    return () => {
      resetImageFeatureRoi();
    };
  }, [resetImageFeatureRoi]);
  // stride/random per-video count.
  const [perVideo, setPerVideo] = useState<number | "">(20);
  // frame_chunk bounds (0-based, inclusive, like the status bar's frame number).
  const [chunkFrom, setChunkFrom] = useState<number | "">(0);
  const [chunkTo, setChunkTo] = useState<number | "">(999);
  // prediction_score params.
  const [scoreLimit, setScoreLimit] = useState(3);
  const [instanceLimitLower, setInstanceLimitLower] = useState(1);
  const [instanceLimitUpper, setInstanceLimitUpper] = useState(2);
  // velocity params.
  const [velocityNodeIdx, setVelocityNodeIdx] = useState(0);
  const [velocityThreshold, setVelocityThreshold] = useState(0.1);
  // max_displacement param.
  const [displacementThreshold, setDisplacementThreshold] = useState(10);
  // image_features params (PyQt defaults; own state, NOT the stride/random perVideo).
  const [ifSampleCount, setIfSampleCount] = useState(200);
  const [ifSampleMethod, setIfSampleMethod] = useState<"stride" | "random">("stride");
  const [ifScaleCap, setIfScaleCap] = useState(128);
  const [ifNClusters, setIfNClusters] = useState(5);
  const [ifPerCluster, setIfPerCluster] = useState(5);
  const [ifPcaComponents, setIfPcaComponents] = useState(5);
  const [ifSeed, setIfSeed] = useState(0);
  const [ifAdvancedOpen, setIfAdvancedOpen] = useState(false);
  // Generate mode: append to the existing list ("add", default) or replace it.
  const [genMode, setGenMode] = useState<"add" | "replace">("add");
  // Async generation state, shared by BOTH generation paths (the decode+worker
  // image_features run and the main-thread scans).
  const [isGenerating, setIsGenerating] = useState(false);
  const [genProgress, setGenProgress] = useState<GenProgress | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Target (all videos vs current) + optional global frame-range restriction.
  // Default to the CURRENT video: least-surprising for a labeling workflow and,
  // for image_features, avoids decoding every video in a multi-video project.
  const [target, setTarget] = useState<GenerationTarget>(initialTarget);
  const [frameRangeEnabled, setFrameRangeEnabled] = useState(false);
  // 0-based, inclusive (same as frame_chunk).
  const [rangeFrom, setRangeFrom] = useState<number | "">(0);
  const [rangeTo, setRangeTo] = useState<number | "">(999);

  const [sortCol, setSortCol] = useState<SortColumn>("index");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  // markChanged() does not re-render this panel (it doesn't subscribe to
  // hasChanges), so panel-initiated suggestion edits force a re-render here.
  const [, forceUpdate] = useReducer((n: number) => n + 1, 0);
  // Index into labels.suggestions of the currently selected row (null = none).
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);

  const suggestions = labels?.suggestions ?? [];

  // Several targets (skeletons, box categories): list only the suggestions
  // not done yet for one of them ("" = all). See doneFrames.ts.
  const doneTargets = useMemo(() => projectTargetsAt(labels, editSeq), [labels, editSeq]);
  const [notDoneFor, setNotDoneFor] = useState("");
  const notDoneTarget = doneTargets.find((t) => targetKey(t) === notDoneFor) ?? null;

  // Compute scores and sort
  const sortedSuggestions = useMemo<SuggestionEntry[]>(() => {
    // Build data with indices and scores
    const withMeta = suggestions.map((s, i) => ({
      suggestion: s,
      originalIndex: i,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      score: computeFrameScore(s, labels as any),
      // Includes negative (background) frames, which count as labeled (SLEAP #2894).
      hasLabels: frameHasUserLabels(labels, s.video, s.frameIdx),
      isNegative: labels?.find({ video: s.video, frameIdx: s.frameIdx })[0]?.isNegative ?? false,
    }));

    // Sort
    withMeta.sort((a, b) => {
      let cmp = 0;
      switch (sortCol) {
        case "index":
          cmp = a.originalIndex - b.originalIndex;
          break;
        case "video":
          cmp = basename(a.suggestion.video.filename).localeCompare(
            basename(b.suggestion.video.filename)
          );
          break;
        case "frame":
          cmp = a.suggestion.frameIdx - b.suggestion.frameIdx;
          break;
        case "score": {
          // Sort by the displayed value (each frame's mean instance score).
          const sa = a.score?.mean ?? -Infinity;
          const sb = b.score?.mean ?? -Infinity;
          cmp = sa - sb;
          break;
        }
      }
      return sortDir === "asc" ? cmp : -cmp;
    });

    if (notDoneTarget) {
      return withMeta.filter(
        (e) => !isDoneFor(labels?.find({ video: e.suggestion.video, frameIdx: e.suggestion.frameIdx })[0], notDoneTarget),
      );
    }
    return withMeta;
    // editSeq is in the deps so hasLabels/score (and thus the % status line +
    // green dot) recompute when frames are labeled — labels is mutated in
    // place, so its reference alone won't trigger a recompute (cf. Seekbar).
    // videoRevision likewise covers filenames, which the video sort uses.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestions, sortCol, sortDir, labels, editSeq, videoRevision, notDoneTarget]);

  // --- Row windowing: only the rows in view are rendered, with spacer rows
  // standing in for the rest (same approach as FramesPanel, #160). ---
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  // Non-zero default, so windowing also applies before the first measurement.
  const [viewportHeight, setViewportHeight] = useState(400);
  const [rowHeight, setRowHeight] = useState(DEFAULT_ROW_HEIGHT);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    const row = scrollRef.current?.querySelector("tbody tr:not([aria-hidden])");
    const h = row?.getBoundingClientRect().height ?? 0;
    if (h > 0) setRowHeight(h);
  }, [sortedSuggestions]);

  const win = computeVirtualWindow({
    scrollTop,
    viewportHeight,
    rowHeight,
    rowCount: sortedSuggestions.length,
  });

  const navigateToSuggestion = (suggestion: SuggestionFrame) => {
    if (suggestion.video !== currentVideo) {
      setVideo(suggestion.video);
    }
    setFrameIdx(suggestion.frameIdx);
  };

  /** Row click: go to the suggestion and select it. */
  const selectEntry = (entry: SuggestionEntry) => {
    navigateToSuggestion(entry.suggestion);
    setSelectedIdx(entry.originalIndex);
  };

  /** Replace labels.suggestions, mark dirty, and force a re-render. */
  const applySuggestions = (next: SuggestionFrame[]) => {
    if (!labels) return;
    // Suggestions are saved with the project: not changed in View only.
    if (refuseEditIfViewOnly()) return;
    labels.suggestions = next;
    useAppStore.getState().markChanged();
    // Project-level suggestions aren't in the frame journal → structural.
    dirtyFrameTracker.markStructural();
    forceUpdate();
  };

  /**
   * Commit freshly generated suggestions per the Add/Replace mode: "add"
   * appends the new frames to the existing list (deduped); "replace" swaps the
   * list wholesale (the legacy behavior).
   */
  const commitGenerated = (next: SuggestionFrame[]) => {
    if (!labels) return;
    applySuggestions(
      genMode === "add" ? mergeSuggestions(labels.suggestions, next) : next
    );
  };

  /** Tools: add every user-labeled frame to the suggestions (deduped). */
  const addAllLabeledFrames = () => {
    if (!labels) return;
    const before = labels.suggestions.length;
    const merged = mergeSuggestions(
      labels.suggestions,
      userLabeledFramesAsSuggestions(labels.labeledFrames)
    );
    applySuggestions(merged);
    setSelectedIdx(null);
    const added = merged.length - before;
    toast.success(
      added > 0
        ? `Added ${added} labeled frame${added === 1 ? "" : "s"} to suggestions`
        : "No new labeled frames to add"
    );
  };

  /** Tools: shuffle order so users don't over-label one video top-to-bottom. */
  const shuffleAllSuggestions = () => {
    if (!labels || labels.suggestions.length === 0) return;
    applySuggestions(shuffleSuggestions(labels.suggestions, Math.random));
    setSelectedIdx(null);
    toast.success("Shuffled suggestions");
  };

  /** Tools: drop suggestions for frames with no user labeling; keep annotated. */
  const removeUnlabeled = () => {
    if (!labels) return;
    const before = labels.suggestions.length;
    const kept = removeUnlabeledSuggestions(labels.suggestions, (s) =>
      frameHasUserLabels(labels, s.video, s.frameIdx)
    );
    applySuggestions(kept);
    setSelectedIdx(null);
    const removed = before - kept.length;
    toast.info(
      removed > 0
        ? `Removed ${removed} unlabeled suggestion${removed === 1 ? "" : "s"}`
        : "No unlabeled suggestions to remove"
    );
  };

  /** Prev/Next: move to the neighbouring row in the DISPLAYED (sorted/shuffled)
   *  list — NOT the frame-index order the global command uses, which ignores the
   *  table order and other videos — and select it so the landed row highlights
   *  (and Remove targets it). Wraps at the ends. */
  const goToSuggestionOffset = (delta: 1 | -1) => {
    if (sortedSuggestions.length === 0) return;
    const s = useAppStore.getState();
    // Where are we now? Prefer the selected row, else the row matching the
    // current video+frame, else start from the top/bottom.
    let pos = sortedSuggestions.findIndex((e) => e.originalIndex === selectedIdx);
    if (pos === -1) {
      pos = sortedSuggestions.findIndex(
        (e) =>
          e.suggestion.video === s.video && e.suggestion.frameIdx === s.frameIdx
      );
    }
    const len = sortedSuggestions.length;
    const nextPos =
      pos === -1 ? (delta === 1 ? 0 : len - 1) : (pos + delta + len) % len;
    selectEntry(sortedSuggestions[nextPos]);
  };

  const addCurrentFrame = () => {
    if (!labels || !currentVideo) return;
    const { frameIdx } = useAppStore.getState();
    if (suggestionExists(labels.suggestions, currentVideo, frameIdx)) {
      toast.info("This frame is already a suggestion");
      return;
    }
    applySuggestions(
      addSuggestionFrame(labels.suggestions, currentVideo, frameIdx)
    );
    toast.success("Added current frame as a suggestion");
  };

  const removeSelected = () => {
    if (!labels || selectedIdx === null) return;
    applySuggestions(removeSuggestionAt(labels.suggestions, selectedIdx));
    setSelectedIdx(null);
  };

  /**
   * Build GenerateParams from the current panel state, run the selected
   * strategy, and REPLACE labels.suggestions with the result (via the #159
   * applySuggestions helper). Pure dispatch — algorithm lives in
   * lib/suggestionStrategies.
   */
  /**
   * image_features generation: async decode + Worker clustering, with a live
   * 2-phase progress bar and cancellation. On success it replaces the
   * suggestion list exactly like the sync path; abort/error toast and leave the
   * existing suggestions untouched.
   */
  const handleGenerateImageFeatures = async (videos: Video[]) => {
    if (!labels) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setIsGenerating(true);
    setGenProgress(decodeProgress("decoding", 0, 0));
    try {
      const params: ImageFeaturesParams = {
        perVideo: ifSampleCount,
        sampleMethod: ifSampleMethod,
        scaleCap: ifScaleCap,
        pcaComponents: ifPcaComponents,
        nClusters: ifNClusters,
        perCluster: ifPerCluster,
        seed: ifSeed,
        roiByVideo: imageFeatureRois,
      };
      const next = await runImageFeatureSuggestions(labels, videos, params, {
        signal: controller.signal,
        onProgress: (phase, done, total) =>
          setGenProgress(decodeProgress(phase, done, total)),
      });
      commitGenerated(next);
      setSelectedIdx(null);
      toast.success(`Generated ${next.length} suggestion(s)`);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        toast.info("Generation canceled");
      } else {
        console.error("Image-features generation failed:", err);
        toast.error("Image-features generation failed");
      }
    } finally {
      setIsGenerating(false);
      setGenProgress(null);
      abortRef.current = null;
      setRoiDrawActive(false);
    }
  };

  /**
   * Every non-decoding strategy: run through the async orchestrator so these
   * get the same live progress bar + Cancel as image_features.
   *
   * The scan is still main-thread work (it reads the in-memory data model), but
   * it yields between videos and between time-bounded chunks, so on a big
   * project the bar actually moves instead of the UI simply freezing until the
   * toast appears.
   */
  const handleGenerateScan = async (
    activeLabels: Labels,
    params: GenerateParams,
  ) => {
    const controller = new AbortController();
    abortRef.current = controller;
    setIsGenerating(true);
    setGenProgress({ pct: 0, label: "Scanning…" });
    try {
      const next = await runSuggestionGeneration(activeLabels, params, {
        signal: controller.signal,
        onProgress: ({ videoIdx, videoCount, fraction }) =>
          setGenProgress({
            pct: fraction * 100,
            label:
              videoCount > 1
                ? `Scanning video ${Math.min(videoIdx + 1, videoCount)}/${videoCount}`
                : "Scanning frames…",
          }),
      });
      commitGenerated(next);
      setSelectedIdx(null);
      toast.success(`Generated ${next.length} suggestion(s)`);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        toast.info("Generation canceled");
      } else {
        console.error("Suggestion generation failed:", err);
        toast.error("Suggestion generation failed");
      }
    } finally {
      setIsGenerating(false);
      setGenProgress(null);
      abortRef.current = null;
    }
  };

  /** A positive-integer numeric input value (not empty / NaN / < 1). */
  const validPosInt = (v: number | "") =>
    typeof v === "number" && Number.isInteger(v) && v >= 1;
  /** A frame number: a whole number >= 0 (frames count from 0). */
  const validFrame = (v: number | "") =>
    typeof v === "number" && Number.isInteger(v) && v >= 0;
  /** Coerce an empty box to 0 for the params object (only the validated fields matter). */
  const asInt = (v: number | "") => (typeof v === "number" ? v : 0);
  /** number-input onChange that allows an EMPTY box (stored as "") so the user
   *  can clear it and retype; the value is validated on Generate. */
  const onNumInput =
    (setter: (v: number | "") => void) =>
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const n = e.target.valueAsNumber;
      setter(Number.isNaN(n) ? "" : n);
    };

  const handleGenerate = () => {
    if (!labels) return;
    const videos =
      target === "current" && currentVideo
        ? [currentVideo]
        : labels.videos ?? [];
    if (method === "image_features") {
      void handleGenerateImageFeatures(videos);
      return;
    }
    // Node-based methods assume one skeleton for every instance.
    const blocked = poseSuggestionBlockedMessage(labels, method);
    if (blocked) {
      toast.info(blocked);
      return;
    }
    // Validate the numeric inputs the selected method / options require — an
    // empty or invalid (e.g. negative) box aborts with a toast rather than
    // silently coercing (#327).
    if ((method === "stride" || method === "random") && !validPosInt(perVideo)) {
      toast.error("Per video can't be none or invalid");
      return;
    }
    if (
      method === "frame_chunk" &&
      (!validFrame(chunkFrom) || !validFrame(chunkTo))
    ) {
      toast.error("Frame chunk From/To can't be none or invalid");
      return;
    }
    if (
      frameRangeEnabled &&
      (!validFrame(rangeFrom) || !validFrame(rangeTo))
    ) {
      toast.error("Frame range From/To can't be none or invalid");
      return;
    }
    const params: GenerateParams = {
      method,
      videos,
      perVideo: asInt(perVideo),
      frameFrom: asInt(chunkFrom),
      frameTo: asInt(chunkTo),
      scoreLimit,
      instanceLimitLower,
      instanceLimitUpper,
      nodeIdx: velocityNodeIdx,
      threshold: velocityThreshold,
      displacementThreshold,
      frameRange: {
        enabled: frameRangeEnabled,
        frameFrom: asInt(rangeFrom),
        frameTo: asInt(rangeTo),
      },
    };
    void handleGenerateScan(labels, params);
  };

  // % labeled across the (filtered/sorted) suggestion list.
  const summary = labeledSummary(sortedSuggestions.map((e) => e.hasLabels));

  const toggleSort = (col: SortColumn) => {
    if (sortCol === col) {
      setSortDir(sortDir === "asc" ? "desc" : "asc");
    } else {
      setSortCol(col);
      setSortDir("asc");
    }
  };

  const sortIndicator = (col: SortColumn) => {
    if (sortCol !== col) return null;
    return sortDir === "asc" ? " \u25B2" : " \u25BC";
  };

  return (
    <TooltipProvider delayDuration={200}>
    <div className="flex flex-col h-full" data-tutorial="suggestions-panel">
      {/* Generation controls */}
      <div className="@container px-2 py-1.5 border-b border-border space-y-1.5">
        <div className="flex items-center gap-1.5">
          <Badge variant="secondary" className="text-xs shrink-0">
            {suggestions.length} suggestion
            {suggestions.length !== 1 ? "s" : ""}
          </Badge>
        </div>
        <div className="flex items-center gap-1.5">
          <Select
            value={method}
            onValueChange={(v) => setMethod(v as GenerationMethod)}
          >
            <SelectTrigger
              className="h-7 text-xs flex-1"
              size="sm"
              aria-label="Generation method"
              data-tutorial="suggestions-method-select"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="stride">{METHOD_LABELS.stride}</SelectItem>
              <SelectItem value="random">{METHOD_LABELS.random}</SelectItem>
              <SelectItem value="frame_chunk">
                {METHOD_LABELS.frame_chunk}
              </SelectItem>
              <SelectItem value="prediction_score">
                {METHOD_LABELS.prediction_score}
              </SelectItem>
              <SelectItem value="velocity">{METHOD_LABELS.velocity}</SelectItem>
              <SelectItem value="max_displacement">
                {METHOD_LABELS.max_displacement}
              </SelectItem>
              <SelectItem value="image_features">
                {METHOD_LABELS.image_features}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* Per-method parameters */}
        {(method === "stride" || method === "random") && (
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground shrink-0">
              Per video
            </span>
            <Input
              type="number"
              min={1}
              max={10000}
              value={perVideo}
              onChange={onNumInput(setPerVideo)}
              className="h-7 w-16 text-xs"
              aria-label="Per video"
              data-tutorial="suggestions-per-video-input"
            />
          </div>
        )}

        {method === "frame_chunk" && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0">
                From
              </span>
              <Input
                type="number"
                min={0}
                value={chunkFrom}
                onChange={onNumInput(setChunkFrom)}
                className="h-7 w-16 text-xs"
                aria-label="Frame chunk from"
              />
              <span className="text-xs text-muted-foreground shrink-0">To</span>
              <Input
                type="number"
                min={0}
                value={chunkTo}
                onChange={onNumInput(setChunkTo)}
                className="h-7 w-16 text-xs"
                aria-label="Frame chunk to"
              />
            </div>
            {typeof chunkFrom === "number" &&
              typeof chunkTo === "number" &&
              chunkFrom > chunkTo && (
                <p className="text-xs text-destructive">From must be ≤ To</p>
              )}
          </div>
        )}

        {method === "prediction_score" && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0 flex-1">
                Score limit
              </span>
              <Input
                type="number"
                step="0.1"
                min={0}
                value={scoreLimit}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  // Clamp to >= 0; a negative limit qualifies no instances.
                  if (!Number.isNaN(v)) setScoreLimit(Math.max(0, v));
                }}
                className="h-7 w-16 text-xs"
                aria-label="Score limit"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0 flex-1">
                Instances
              </span>
              <Input
                type="number"
                min={0}
                value={instanceLimitLower}
                onChange={(e) =>
                  setInstanceLimitLower(
                    parseIntInput(e.target.value, instanceLimitLower)
                  )
                }
                className="h-7 w-14 text-xs"
                aria-label="Instance limit lower"
              />
              <span className="text-xs text-muted-foreground">to</span>
              <Input
                type="number"
                min={0}
                value={instanceLimitUpper}
                onChange={(e) =>
                  setInstanceLimitUpper(
                    parseIntInput(e.target.value, instanceLimitUpper)
                  )
                }
                className="h-7 w-14 text-xs"
                aria-label="Instance limit upper"
              />
            </div>
            <p className="text-xs text-muted-foreground leading-snug">
              Selects frames with {instanceLimitLower} to {instanceLimitUpper}{" "}
              instances scoring ≤ {scoreLimit}. Score shows each frame's lowest
              instance score.
            </p>
          </div>
        )}

        {method === "velocity" && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0">
                Node
              </span>
              <Select
                value={String(velocityNodeIdx)}
                onValueChange={(v) => setVelocityNodeIdx(parseInt(v, 10))}
              >
                <SelectTrigger
                  className="h-7 text-xs flex-1"
                  size="sm"
                  aria-label="Velocity node"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(skeleton?.nodes ?? []).map((node, i) => (
                    <SelectItem key={i} value={String(i)}>
                      {node.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0 flex-1">
                Threshold
              </span>
              <Input
                type="number"
                step="0.05"
                min={0}
                max={1}
                value={velocityThreshold}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  // Relative threshold in [0, 1]; > 1 makes the
                  // (value-min) > span*threshold test unsatisfiable (no frames).
                  if (!Number.isNaN(v)) {
                    setVelocityThreshold(Math.min(1, Math.max(0, v)));
                  }
                }}
                className="h-7 w-16 text-xs"
                aria-label="Velocity threshold"
              />
            </div>
          </div>
        )}

        {method === "max_displacement" && (
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground shrink-0 flex-1">
              Displacement
            </span>
            <Input
              type="number"
              min={0}
              value={displacementThreshold}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                // Clamp to >= 0; a negative threshold qualifies every frame.
                if (!Number.isNaN(v)) setDisplacementThreshold(Math.max(0, v));
              }}
              className="h-7 w-16 text-xs"
              aria-label="Displacement threshold"
            />
          </div>
        )}

        {method === "image_features" && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0 flex-1">
                Sample
              </span>
              <Input
                type="number"
                min={1}
                max={3000}
                value={ifSampleCount}
                onChange={(e) =>
                  setIfSampleCount(
                    Math.max(1, parseIntInput(e.target.value, ifSampleCount))
                  )
                }
                className="h-7 w-16 text-xs"
                aria-label="Sample count"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0">
                Sample by
              </span>
              <Select
                value={ifSampleMethod}
                onValueChange={(v) => setIfSampleMethod(v as "stride" | "random")}
              >
                <SelectTrigger
                  className="h-7 text-xs flex-1"
                  size="sm"
                  aria-label="Sample method"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="stride">Stride</SelectItem>
                  <SelectItem value="random">Random</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0 flex-1">
                Resolution
              </span>
              <Input
                type="number"
                min={16}
                max={1024}
                value={ifScaleCap}
                onChange={(e) =>
                  setIfScaleCap(
                    Math.max(16, parseIntInput(e.target.value, ifScaleCap))
                  )
                }
                className="h-7 w-16 text-xs"
                aria-label="Resolution cap"
              />
              <span className="text-xs text-muted-foreground">px</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0 flex-1">
                Clusters
              </span>
              <Input
                type="number"
                min={1}
                value={ifNClusters}
                onChange={(e) =>
                  setIfNClusters(
                    Math.max(1, parseIntInput(e.target.value, ifNClusters))
                  )
                }
                className="h-7 w-16 text-xs"
                aria-label="Clusters"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0 flex-1">
                Frames per cluster
              </span>
              <Input
                type="number"
                min={1}
                value={ifPerCluster}
                onChange={(e) =>
                  setIfPerCluster(
                    Math.max(1, parseIntInput(e.target.value, ifPerCluster))
                  )
                }
                className="h-7 w-16 text-xs"
                aria-label="Frames per cluster"
              />
            </div>
            <p className="text-xs text-muted-foreground leading-snug">
              ≈ {ifNClusters * ifPerCluster} suggestions per video.
            </p>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0 flex-1">
                Seed
              </span>
              <Input
                type="number"
                value={ifSeed}
                onChange={(e) => setIfSeed(parseIntInput(e.target.value, ifSeed))}
                className="h-7 w-16 text-xs"
                aria-label="Seed"
              />
              <Button
                variant="subtle"
                size="xs"
                aria-label="Reroll seed"
                title="Reroll seed"
                onClick={() => setIfSeed(Math.floor(Math.random() * 2 ** 31))}
              >
                {"⟳"}
              </Button>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                variant={roiDrawActive ? "default" : "subtle"}
                size="xs"
                disabled={!currentVideo}
                onClick={() => setRoiDrawActive(!roiDrawActive)}
              >
                {roiDrawActive ? "Drawing…" : "Set region"}
              </Button>
              {currentVideo && imageFeatureRois.has(currentVideo) && (
                <Button
                  variant="subtle"
                  size="xs"
                  onClick={() => setImageFeatureRoi(currentVideo, null)}
                >
                  Clear region
                </Button>
              )}
            </div>
            <button
              type="button"
              className="text-xs text-muted-foreground underline decoration-dotted"
              onClick={() => setIfAdvancedOpen((o) => !o)}
            >
              {ifAdvancedOpen ? "▾ Advanced" : "▸ Advanced"}
            </button>
            {ifAdvancedOpen && (
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-muted-foreground shrink-0 flex-1">
                  PCA components
                </span>
                <Input
                  type="number"
                  min={1}
                  value={ifPcaComponents}
                  onChange={(e) =>
                    setIfPcaComponents(
                      Math.max(1, parseIntInput(e.target.value, ifPcaComponents))
                    )
                  }
                  className="h-7 w-16 text-xs"
                  aria-label="PCA components"
                />
              </div>
            )}
          </div>
        )}

        {/* Add vs Replace on generate (by the per-video / count controls) */}
        <div className="flex items-center gap-1.5">
          <span className="text-xs text-muted-foreground shrink-0">
            On Generate
          </span>
          <Button
            variant={genMode === "add" ? "default" : "subtle"}
            size="xs"
            aria-pressed={genMode === "add"}
            onClick={() => setGenMode("add")}
          >
            Add
          </Button>
          <Button
            variant={genMode === "replace" ? "default" : "subtle"}
            size="xs"
            aria-pressed={genMode === "replace"}
            onClick={() => setGenMode("replace")}
          >
            Replace
          </Button>
        </div>

        {/* Target video set */}
        <div className="flex items-center gap-1.5">
          <span className="text-xs text-muted-foreground shrink-0">Target</span>
          <Select
            value={target}
            onValueChange={(v) => setTarget(v as GenerationTarget)}
          >
            <SelectTrigger
              className="h-7 text-xs flex-1"
              size="sm"
              aria-label="Target videos"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All videos</SelectItem>
              <SelectItem value="current">Current video</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* Bulk suggestion tools — fill the width; stack when the panel is narrow */}
        <div className="flex flex-col gap-1 @[18rem]:flex-row">
          <Button
            variant="subtle"
            size="xs"
            className="@[18rem]:flex-1 min-w-0"
            disabled={isGenerating}
            onClick={addAllLabeledFrames}
          >
            Add labeled frames
          </Button>
          <Button
            variant="subtle"
            size="xs"
            className="@[18rem]:flex-1 min-w-0"
            disabled={suggestions.length === 0 || isGenerating}
            onClick={shuffleAllSuggestions}
          >
            Shuffle
          </Button>
          <Button
            variant="subtle"
            size="xs"
            className="@[18rem]:flex-1 min-w-0"
            disabled={suggestions.length === 0 || isGenerating}
            onClick={removeUnlabeled}
          >
            Remove unlabeled
          </Button>
        </div>

        {/* Optional global frame-range restriction */}
        <div className="space-y-1.5">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={frameRangeEnabled}
              onChange={(e) => setFrameRangeEnabled(e.target.checked)}
              className="accent-primary"
            />
            Limit to frame range
          </label>
          {frameRangeEnabled && (
            <>
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-muted-foreground shrink-0">
                  From
                </span>
                <Input
                  type="number"
                  min={0}
                  value={rangeFrom}
                  onChange={onNumInput(setRangeFrom)}
                  className="h-7 w-16 text-xs"
                  aria-label="Frame range from"
                />
                <span className="text-xs text-muted-foreground shrink-0">
                  To
                </span>
                <Input
                  type="number"
                  min={0}
                  value={rangeTo}
                  onChange={onNumInput(setRangeTo)}
                  className="h-7 w-16 text-xs"
                  aria-label="Frame range to"
                />
              </div>
              {typeof rangeFrom === "number" &&
                typeof rangeTo === "number" &&
                rangeFrom > rangeTo && (
                  <p className="text-xs text-destructive">From must be ≤ To</p>
                )}
            </>
          )}
        </div>

        {/* Generate — wide primary action, isolated by dividers (PyQt-style) */}
        <Separator />
        {isGenerating ? (
          <Button
            variant="outline"
            className="w-full h-8 text-xs"
            onClick={() => abortRef.current?.abort()}
          >
            Cancel
          </Button>
        ) : (
          <Button
            className="w-full h-8 text-xs"
            onClick={handleGenerate}
            data-tutorial="generate-suggestions-button"
          >
            Generate Suggestions
          </Button>
        )}
        <Separator />
        {/* Generation progress — one bar for every method: image_features
            reports decode/cluster phases, the scanning strategies report
            per-video (and, where the loop is ours, per-chunk) completion. The
            shimmer sweep signals live work between ticks, and carries the
            phases that have no measurable total (pct === null). */}
        {isGenerating && (
          <div className="space-y-1" data-testid="generation-progress">
            <div className="relative h-1.5 w-full overflow-hidden rounded bg-muted">
              <div
                className="h-full bg-primary transition-all"
                style={{
                  width:
                    genProgress?.pct == null ? "100%" : `${genProgress.pct}%`,
                }}
              />
              <div className="pointer-events-none absolute inset-0 overflow-hidden rounded">
                <div className="progress-shimmer h-full w-1/3 bg-gradient-to-r from-transparent via-white/25 to-transparent" />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              {genProgress?.label ?? "Starting…"}
            </p>
          </div>
        )}
      </div>

      {/* min-h (not min-h-0): a scroll container's automatic min-height is 0,
          so without a floor this shrinks away entirely once the generation
          controls above have room to grow — hiding the suggestions table
          instead of the panel scrolling as a whole (#339-class bug). Sized to
          comfortably fit inside the section's own min-h-40 floor (AppShell)
          alongside this panel's other fixed chrome — if this floor were
          bigger than that leaves room for, the panel's natural content would
          exceed the section box, pushing scrolling up to the section's outer
          overflow-auto wrapper instead of this div, and the sticky header
          below only tracks ITS OWN scroll — not the outer one — so it would
          stop sticking.
          [&_[data-slot=table-container]]:overflow-visible neutralizes
          Table's own overflow-x-auto wrapper, which otherwise counts as its
          own scroll container and steals the sticky thead's "nearest
          scrolling ancestor" — making sticky a no-op. */}
      {doneTargets.length > 1 && suggestions.length > 0 && (
        <div className="flex items-center gap-1.5 px-2 py-1 border-b border-border" data-testid="suggestions-done-filter">
          <span className="text-xs text-muted-foreground shrink-0">Show</span>
          <Select value={notDoneFor || "all"} onValueChange={(v) => setNotDoneFor(v === "all" ? "" : v)}>
            <SelectTrigger className="h-7 text-xs flex-1" size="sm" aria-label="Show suggestions">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All suggestions</SelectItem>
              {doneTargets.map((t) => (
                <SelectItem key={targetKey(t)} value={targetKey(t)}>
                  Not done for {doneTargetLabel(t)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {notDoneTarget && (
            <span className="text-xs text-muted-foreground tabular-nums shrink-0">
              {sortedSuggestions.length} of {suggestions.length}
            </span>
          )}
        </div>
      )}
      <div
        ref={scrollRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="flex-1 min-h-24 overflow-y-auto [&_[data-slot=table-container]]:overflow-visible"
        data-tutorial="suggestions-table"
      >
        {suggestions.length === 0 ? (
          <p className="text-xs text-muted-foreground p-2">
            No suggestions generated. Click "Generate" to create frame
            suggestions.
          </p>
        ) : (
          <Table className="table-fixed border-separate border-spacing-0">
            <TableHeader className="sticky top-0 z-10 bg-background">
              <TableRow className="border-b hover:bg-transparent">
                <TableHead
                  className="py-1 px-2 text-xs font-normal h-auto border-b cursor-pointer select-none"
                  onClick={() => toggleSort("video")}
                >
                  Video{sortIndicator("video")}
                </TableHead>
                <TableHead
                  className="py-1 px-2 text-xs font-normal text-right h-auto w-14 border-b cursor-pointer select-none"
                  onClick={() => toggleSort("frame")}
                >
                  Frame{sortIndicator("frame")}
                </TableHead>
                <TableHead className="py-1 px-2 text-xs font-normal text-right h-auto w-12 border-b">
                  Group
                </TableHead>
                <TableHead className="py-1 px-1 text-xs font-normal text-center h-auto w-14 border-b">
                  Labeled
                </TableHead>
                <TableHead
                  className="py-1 px-2 text-xs font-normal text-right h-auto w-20 border-b cursor-pointer select-none"
                  onClick={() => toggleSort("score")}
                  title="Mean instance score in each frame (hover a row for the full breakdown)"
                >
                  Mean Score{sortIndicator("score")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {win.topPad > 0 && (
                <tr aria-hidden style={{ height: win.topPad }}>
                  <td colSpan={5} style={{ padding: 0, border: 0 }} />
                </tr>
              )}
              {sortedSuggestions.slice(win.startIdx, win.endIdx).map((entry) => (
                <SuggestionRow
                  key={entry.originalIndex}
                  entry={entry}
                  selected={entry.originalIndex === selectedIdx}
                  onSelect={selectEntry}
                />
              ))}
              {win.bottomPad > 0 && (
                <tr aria-hidden style={{ height: win.bottomPad }}>
                  <td colSpan={5} style={{ padding: 0, border: 0 }} />
                </tr>
              )}
            </TableBody>
          </Table>
        )}
      </div>

      <Separator />
      <div className="@container flex flex-col gap-1 p-2">
        {/* Edit row: Add current frame · Remove · Clear all — stack when narrow */}
        <div className="flex flex-col gap-1 @[18rem]:flex-row">
          <Button
            variant="subtle"
            size="xs"
            className="@[18rem]:flex-1 min-w-0"
            disabled={!currentVideo || isGenerating}
            onClick={addCurrentFrame}
          >
            Add current frame
          </Button>
          <Button
            variant="subtle"
            size="xs"
            className="@[18rem]:flex-1 min-w-0"
            disabled={selectedIdx === null || isGenerating}
            onClick={removeSelected}
          >
            Remove
          </Button>
          <Button
            variant="subtle"
            size="xs"
            className="@[18rem]:flex-1 min-w-0"
            disabled={suggestions.length === 0 || isGenerating}
            onClick={() => setClearConfirmOpen(true)}
          >
            Clear all
          </Button>
        </div>
        {/* Nav row: Prev · status · Next */}
        <div className="flex items-center gap-1">
          <Button
            variant="subtle"
            size="xs"
            disabled={suggestions.length === 0}
            onClick={() => goToSuggestionOffset(-1)}
          >
            {"◀"} Prev
          </Button>
          {summary.total > 0 ? (
            <span className="flex-1 text-center text-xs text-muted-foreground">
              {summary.labeled}/{summary.total} labeled (
              {summary.pct.toFixed(1)}%)
            </span>
          ) : (
            <span className="flex-1" />
          )}
          <Button
            variant="subtle"
            size="xs"
            disabled={suggestions.length === 0}
            onClick={() => goToSuggestionOffset(1)}
          >
            Next {"▶"}
          </Button>
        </div>
      </div>

      {/* Clear-all confirmation */}
      <Dialog open={clearConfirmOpen} onOpenChange={setClearConfirmOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Clear suggestions</DialogTitle>
            <DialogDescription>
              Remove all {suggestions.length} suggestions? This cannot be
              undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setClearConfirmOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                applySuggestions([]);
                setSelectedIdx(null);
                toast.info("Suggestions cleared");
                setClearConfirmOpen(false);
              }}
            >
              Clear all
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </TooltipProvider>
  );
}
