/**
 * Bottom status bar showing current state information.
 * Includes UI scale controls on the right side.
 */

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { PredictedInstance } from "@talmolab/sleap-io.js";
import { useAppStore } from "../../stores/appStore";
import { useSlpAccessNonce, useSlpFormatStore } from "@/stores/slpFormatStore";
import {
  isManagedWorkerActive,
  useManagedWorkerStore,
  type ManagedWorkerStatus,
} from "@/stores/managedWorkerStore";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Crosshair, Minus, Pencil, Plus, Settings } from "lucide-react";
import { openPreferences } from "@/stores/preferencesStore";
import { isTauri } from "../../platform/index";
import { AiConnectedIndicator } from "./AiConnectedIndicator";
import { SkeletonCountMarker } from "./SkeletonCountMarker";
import { FrameDoneMarker } from "./FrameDoneMarker";
import { computeStatusStats, formatLabeledCount, instancesToShowCount } from "@/lib/statusStats";
import {
  describeFormat3Features,
  inspectProjectFormat,
  isHeavyProject,
  maybeNotifyFormat3Upgrade,
} from "@/lib/slpFormatStatus";
import { useShortcut } from "@/lib/shortcutPrefs";
import { formatShortcut } from "@/lib/formatShortcut";
import { cn } from "@/lib/utils";

/** Concise label for the clickable Desktop managed-worker StatusBar pill. */
export function formatManagedWorkerStatusPill(status: ManagedWorkerStatus): string {
  if (status.state === "starting") return "Sharing · Starting…";
  if (status.running_jobs > 0) {
    return `Sharing · ${status.running_jobs} job${status.running_jobs === 1 ? "" : "s"}`;
  }
  if (status.network_scope === "remote") return "Sharing · Remote";
  return "Sharing · Idle";
}

/*
 * Text tones in the status bar follow one rule:
 *   - values (the project name, counts, frame numbers, track names, the zoom
 *     percentage) are `text-foreground`;
 *   - the words around them ("Video", "Frame", "Labeled:", "in video"),
 *     neutral chips and icon controls are `text-muted-foreground`, brightening
 *     on hover when they're clickable.
 * Colour (amber, red, sky, emerald) is kept for state that needs attention.
 *
 * Everything uses the app's UI font. `.tabular-nums` is remapped to a
 * monospace font in index.css, so fixed-width digits here use the bare
 * `font-variant-numeric` property instead.
 */
const TABULAR = "[font-variant-numeric:tabular-nums]";

/** How long after an edit a heavy project's format is inspected (see below). */
const HEAVY_FORMAT_STATUS_DELAY_MS = 400;

/** A value inside a status-bar item (see the tone rule above). */
function V({ children }: { children: ReactNode }) {
  return <span className="text-foreground">{children}</span>;
}

/**
 * "Loading poses 43%" with a small bar, while a large predictions file's
 * poses are still being read in the background (see lib/pointsLoading.ts).
 * Its own component, so progress updates re-render only this.
 */
function PointsLoadingMarker() {
  const load = useAppStore((s) => s.pointsLoad);
  if (!load || load.total <= 0) return null;
  const pct = Math.min(100, Math.floor((100 * load.loaded) / load.total));
  return (
    <>
      <Separator orientation="vertical" className="h-3.5" />
      <span
        className="whitespace-nowrap inline-flex items-center gap-1.5"
        title="This project opened before all of its poses were read. Frames you go to are read first; editing, saving and exporting wait until every pose is in."
        role="status"
        aria-live="off"
      >
        Loading poses
        <span
          className="inline-block h-1 w-16 rounded-full bg-muted overflow-hidden"
          aria-hidden="true"
        >
          <span
            className="block h-full bg-sky-500 transition-[width] duration-150"
            style={{ width: `${pct}%` }}
          />
        </span>
        <span className={cn("text-foreground", TABULAR)}>{pct}%</span>
      </span>
    </>
  );
}

export function StatusBar() {
  const filename = useAppStore((s) => s.filename);
  const frameIdx = useAppStore((s) => s.frameIdx);
  const video = useAppStore((s) => s.video);
  const videoRevision = useAppStore((s) => s.videoRevision);
  const labels = useAppStore((s) => s.labels);
  // Re-render on every label edit, and key the stats memo below on it.
  // Commands that mutate an already-referenced LabeledFrame in place (e.g.
  // adding a 2nd+ instance to the same frame) don't swap any subscribed
  // reference, so `labels` alone can't tell the memo when to refresh — the
  // edit counter can. It bumps once per edit (and once per drag gesture, #329).
  const editSeq = useAppStore((s) => s.editSeq);
  const hasChanges = useAppStore((s) => s.hasChanges);
  const instance = useAppStore((s) => s.instance);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  const uiScale = useAppStore((s) => s.uiScale);
  const frameRange = useAppStore((s) => s.frameRange);
  const labelingMode = useAppStore((s) => s.labelingMode);
  const showInstances = useAppStore((s) => s.showInstances);
  const slpAccessNonce = useSlpAccessNonce((s) => s.nonce);
  const managedWorkerStatus = useManagedWorkerStore((s) => s.status);
  const [formatPopoverOpen, setFormatPopoverOpen] = useState(false);

  const platformLabel = isTauri ? "Desktop" : "Browser";
  const showManagedWorkerPill = isTauri && isManagedWorkerActive(managedWorkerStatus);

  // Live SLP format status (SLP 2.x vs SLP 3.0 vs pending upgrade). Keyed on
  // edits, dirty flag, and format access changes — NOT frameIdx — so frame
  // stepping never re-scans the project.
  // A project with millions of points (a long predictions file) is not
  // inspected inside the render: the inspection reads every point, which took
  // half a second on the main thread each time the project opened or an edit
  // landed. It runs shortly after instead, and while the poses are still
  // being read in the background it leaves the per-point counts out.
  const heavy = useMemo(() => isHeavyProject(labels), [labels]);
  const pointsLoading = useAppStore((s) => s.pointsLoad !== null);
  const syncFormatStatus = useMemo(
    () => (heavy ? null : inspectProjectFormat(labels)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [heavy, labels, editSeq, hasChanges, slpAccessNonce]
  );
  const [laterFormatStatus, setLaterFormatStatus] = useState<{
    labels: unknown;
    status: ReturnType<typeof inspectProjectFormat>;
  } | null>(null);
  useEffect(() => {
    if (!heavy || !labels) return;
    const timer = setTimeout(() => {
      setLaterFormatStatus({
        labels,
        status: inspectProjectFormat(labels, { skipPointScan: pointsLoading }),
      });
    }, HEAVY_FORMAT_STATUS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [heavy, labels, editSeq, hasChanges, slpAccessNonce, pointsLoading]);
  const formatStatus = heavy
    ? laterFormatStatus?.labels === labels
      ? laterFormatStatus.status
      : null
    : syncFormatStatus;

  // One-time non-blocking info toast when a 2.x project first acquires
  // SLP 3.0-only data during an editing session.
  useEffect(() => {
    if (labels && formatStatus?.pendingUpgradeFromV2) {
      maybeNotifyFormat3Upgrade(labels, formatStatus);
    }
  }, [labels, formatStatus]);

  // videoRevision dep: a deferred backend opening corrects video.shape[0] to the
  // true source count; re-read it so the status bar shows the real frame total.
  const totalFrames = useMemo(
    () => video?.shape?.[0] ?? null,
    [video, videoRevision]
  );
  // Memoized so a frame step / playback tick / scrub (which re-renders this
  // component to update the frame readout, but doesn't change the counts) does
  // NOT re-scan the whole project. Recomputes only when the counts' real inputs
  // change: labels content (editSeq), the active video, or the frame total.
  const stats = useMemo(
    () => computeStatusStats(labels, video, totalFrames),
    // editSeq is an intentional invalidation signal (not referenced in the
    // callback): labels is mutated in place, so its reference alone won't
    // refresh the counts. Matches the same pattern used across the app.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, video, totalFrames, editSeq]
  );
  const instanceCount = instancesToShowCount(labeledFrame);
  const hidden = instanceCount > 0 && !showInstances;
  const isNegative = labeledFrame?.isNegative ?? false;
  const isPredicted = instance instanceof PredictedInstance;

  // Display string for the "show instances" shortcut, e.g. "KeyH" -> "H".
  const showInstancesKey = formatShortcut(useShortcut("show instances"));
  const goToFrameKey = formatShortcut(useShortcut("goto frame"));
  const placeModeKey = formatShortcut(useShortcut("toggle place mode"));
  // Leaving placement mode goes through the "clear selection" shortcut.
  const clearSelectionKey = formatShortcut(useShortcut("clear selection"));

  const adjustScale = (delta: number) => {
    const newScale = Math.max(0.75, Math.min(1.5, uiScale + delta));
    useAppStore.getState().set("uiScale", Math.round(newScale * 100) / 100);
    document.documentElement.style.setProperty("--ui-scale", String(newScale));
  };

  const resetScale = () => {
    useAppStore.getState().set("uiScale", 1);
    document.documentElement.style.setProperty("--ui-scale", "1");
  };

  const hasProject = Boolean(filename || labels);
  const projectLabel = filename || "Unsaved project";

  return (
    <div className="flex items-center h-7 px-2 text-xs bg-card border-t border-border text-muted-foreground gap-2 shrink-0">
      {/* Left: project info */}
      <div className="flex items-center gap-2 flex-1 min-w-0 select-text">
        {hasProject ? (
          <>
            <span className="text-foreground truncate">
              {projectLabel}
              {hasChanges ? " *" : ""}
            </span>
            {/* Video index / total. Gate on a valid (>=0) index so a broken/
                missing video reference does not render a misleading "Video 0 / N". */}
            {stats.videoIndex >= 0 && (
              <>
                <Separator orientation="vertical" className="h-3.5" />
                <span className="whitespace-nowrap">
                  Video <V>{stats.videoIndex + 1} / {stats.totalVideos}</V>
                </span>
              </>
            )}
            <Separator orientation="vertical" className="h-3.5" />
            <button
              type="button"
              title={goToFrameKey ? `Go to frame (${goToFrameKey})` : "Go to frame"}
              onClick={() => useAppStore.getState().setGoToFrameDialogOpen(true)}
              className="whitespace-nowrap cursor-pointer select-none rounded-sm px-1 -mx-1 hover:text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {/* 0-based frame index (matches the seekbar/overlay convention). */}
              Frame{" "}
              <span className={cn("text-foreground", TABULAR)}>
                {frameIdx.toLocaleString()}
                {totalFrames !== null ? ` / ${(totalFrames - 1).toLocaleString()}` : ""}
              </span>
            </button>
            <Separator orientation="vertical" className="h-3.5" />
            <span className="whitespace-nowrap">
              Labeled: <V>{formatLabeledCount(stats.userInVideo, stats.negativeInVideo)}</V>
              {stats.totalVideos > 1 && (
                <>
                  {" in video, "}
                  <V>{formatLabeledCount(stats.userInProject, stats.negativeInProject)}</V>
                  {" in project"}
                </>
              )}
            </span>
            {stats.predictedInVideo > 0 && (
              <>
                <Separator orientation="vertical" className="h-3.5" />
                <span className="whitespace-nowrap">
                  Predicted:{" "}
                  <V>
                    {stats.predictedInVideo.toLocaleString()} ({stats.predictedPct.toFixed(2)}%)
                  </V>{" "}
                  in video
                </span>
              </>
            )}
            {instanceCount > 0 && (
              <>
                <Separator orientation="vertical" className="h-3.5" />
                <span
                  className={`whitespace-nowrap${hidden ? " text-red-500" : ""}`}
                >
                  {/* While hidden the whole item is red; don't override that. */}
                  {hidden ? instanceCount : <V>{instanceCount}</V>} instance
                  {instanceCount !== 1 ? "s" : ""}
                  {hidden
                    ? showInstancesKey
                      ? ` [Hidden] Press '${showInstancesKey}' to toggle.`
                      : " [Hidden] View ▸ Show Instances to toggle."
                    : ""}
                </span>
              </>
            )}
            <SkeletonCountMarker />
            <PointsLoadingMarker />
            {isNegative && (
              <>
                <Separator orientation="vertical" className="h-3.5" />
                <span className="whitespace-nowrap text-amber-500">
                  [NEGATIVE FRAME]
                </span>
              </>
            )}
            <FrameDoneMarker />
            {frameRange && (
              <>
                <Separator orientation="vertical" className="h-3.5" />
                <span className="whitespace-nowrap">
                  {/* 0-based to stay consistent with the Frame counter above.
                      frameRange stores 0-based inclusive indices. */}
                  Frames{" "}
                  <V>
                    {frameRange[0].toLocaleString()}-{frameRange[1].toLocaleString()}
                  </V>{" "}
                  selected (<V>{(frameRange[1] - frameRange[0] + 1).toLocaleString()}</V>)
                </span>
              </>
            )}
            {instance && (
              <>
                <Separator orientation="vertical" className="h-3.5" />
                <Badge
                  variant={isPredicted ? "outline" : "default"}
                  className={cn(
                    "text-[10px] px-1.5 py-0 h-4 rounded-sm font-normal",
                    // Outline is a neutral chip (muted, like Browser/Desktop);
                    // "User" keeps the primary colour as a state colour.
                    isPredicted && "text-muted-foreground"
                  )}
                >
                  {isPredicted ? "Pred" : "User"}
                </Badge>
                <span className="whitespace-nowrap">
                  {instance.track ? <V>{instance.track.name}</V> : "[no track]"} (
                  <V>
                    {instance.nVisible}/{instance.points.length}
                  </V>{" "}
                  nodes)
                  {isPredicted && (
                    <>
                      {" score "}
                      <V>{instance.score.toFixed(3)}</V>
                    </>
                  )}
                </span>
              </>
            )}
          </>
        ) : (
          <span>No project loaded</span>
        )}
      </div>

      {/* Right: format status pill, platform indicator, interaction mode + UI scale controls */}
      <TooltipProvider delayDuration={300}>
        <div className="flex items-center gap-0.5 shrink-0">
          {hasProject && formatStatus && (
            <>
              <Popover open={formatPopoverOpen} onOpenChange={setFormatPopoverOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    data-testid="status-slp-format-pill"
                    title="View SLP file format details and export options"
                    className={cn(
                      "inline-flex items-center h-4 px-1.5 rounded-sm border text-[10px] font-normal leading-none whitespace-nowrap cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      formatStatus.pendingUpgradeFromV2 || formatStatus.viewOnly
                        ? "border-amber-500/60 bg-amber-500/10 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20"
                        : formatStatus.willWriteFormat3
                          ? "border-sky-500/50 bg-sky-500/10 text-sky-700 dark:text-sky-300 hover:bg-sky-500/20"
                          : "border-border text-muted-foreground hover:text-foreground hover:bg-accent"
                    )}
                  >
                    {formatStatus.pillLabel}
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  side="top"
                  align="end"
                  className="w-80 p-3 text-xs space-y-2.5"
                  data-testid="status-slp-format-popover"
                >
                  <div className="space-y-0.5">
                    <div className="font-medium text-foreground">
                      {formatStatus.pillLabel}
                    </div>
                    <p className="text-muted-foreground">
                      {formatStatus.viewOnly
                        ? "Opened View only. Nothing is written until you allow editing."
                        : formatStatus.pendingUpgradeFromV2
                          ? filename
                            ? "Opened from SLP 2.x; saving will upgrade this project to SLP 3.0."
                            : "Saving will use SLP format 3.0."
                          : formatStatus.willWriteFormat3
                            ? "Project saves in SLP format 3.0."
                            : "Project saves in the SLP 2.x layout."}
                    </p>
                  </div>

                  <Separator />

                  <div className="space-y-1">
                    <div className="font-medium text-foreground">
                      SLP 3.0 features in project
                    </div>
                    {(() => {
                      const features = describeFormat3Features(formatStatus.summary);
                      if (features.length === 0) {
                        return (
                          <p className="text-muted-foreground">
                            None (no unlabeled nodes, occluded nodes, metadata, or carried columns).
                          </p>
                        );
                      }
                      return (
                        <ul className="list-disc pl-4 space-y-0.5 text-muted-foreground">
                          {features.map((f) => (
                            <li key={f}>{f}</li>
                          ))}
                        </ul>
                      );
                    })()}
                  </div>

                  <p className="text-[11px] text-muted-foreground leading-snug">
                    SLP 2.x opens in SLEAP 1.x and all sleap-io versions. SLP 3.0 requires
                    SLEAP 0.2+ or sleap-io &gt;= 0.10.
                  </p>

                  <div className="flex justify-end pt-0.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid="status-export-slp-copy"
                      onClick={() => {
                        setFormatPopoverOpen(false);
                        useSlpFormatStore.getState().openSaveSlpCopyDialog();
                      }}
                    >
                      Export SLP Copy…
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
              <Separator orientation="vertical" className="h-3.5 mx-0.5" />
            </>
          )}
          {showManagedWorkerPill && managedWorkerStatus && (
            <>
              <button
                type="button"
                data-testid="status-managed-worker-pill"
                title="This computer is sharing its GPU via SLEAP Connect — click to manage"
                onClick={() =>
                  useAppStore.getState().setConnectWindowOpen(true, "this-computer")
                }
                className={cn(
                  "inline-flex items-center gap-1 h-4 px-1.5 rounded-sm border text-[10px] font-normal leading-none whitespace-nowrap cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  managedWorkerStatus.state === "starting"
                    ? "border-amber-500/60 bg-amber-500/10 text-amber-400 hover:bg-amber-500/20"
                    : managedWorkerStatus.running_jobs > 0
                      ? "border-sky-500/60 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20"
                      : "border-emerald-500/60 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "h-1.5 w-1.5 rounded-full",
                    managedWorkerStatus.state === "starting"
                      ? "bg-amber-400"
                      : managedWorkerStatus.running_jobs > 0
                        ? "bg-sky-400"
                        : "bg-emerald-400",
                  )}
                />
                {formatManagedWorkerStatusPill(managedWorkerStatus)}
              </button>
              <Separator orientation="vertical" className="h-3.5 mx-0.5" />
            </>
          )}
          {isTauri && <AiConnectedIndicator />}
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge
                variant="outline"
                className="text-[10px] px-1.5 py-0 h-4 rounded-sm font-normal cursor-default text-muted-foreground"
              >
                {platformLabel}
              </Badge>
            </TooltipTrigger>
            <TooltipContent side="top">
              <p>File I/O backend: {isTauri ? "Native filesystem (Tauri plugins)" : "Browser APIs (File System Access / download)"}</p>
            </TooltipContent>
          </Tooltip>
          {hasProject && (
            <>
              <Separator orientation="vertical" className="h-3.5 mx-0.5" />
              <Tooltip>
                {/* The span is the trigger: the button is disabled until an
                    instance is selected, and a disabled button gets no
                    pointer events, so it could never show its own tooltip. */}
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <Button
                      variant={labelingMode === "place" ? "secondary" : "ghost"}
                      size="icon"
                      className="h-5 w-5"
                      data-testid="status-labeling-mode-button"
                      aria-label="Node placement mode"
                      aria-pressed={labelingMode === "place"}
                      disabled={!instance}
                      onClick={() => {
                        const s = useAppStore.getState();
                        if (s.labelingMode === "place") {
                          s.exitPlacementMode();
                        } else if (s.instance) {
                          s.enterPlacementMode();
                        }
                      }}
                    >
                      {labelingMode === "place" ? (
                        <Crosshair className="h-3 w-3" />
                      ) : (
                        <Pencil className="h-3 w-3" />
                      )}
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <p>
                    {labelingMode === "place"
                      ? `Node placement mode is on: click to place each node. Click here${clearSelectionKey ? ` or press ${clearSelectionKey}` : ""} to leave.`
                      : instance
                        ? `Node placement mode${placeModeKey ? ` (${placeModeKey})` : ""}: place the selected instance's nodes one click at a time`
                        : `Node placement mode${placeModeKey ? ` (${placeModeKey})` : ""}: select an instance first`}
                  </p>
                </TooltipContent>
              </Tooltip>
            </>
          )}
          <Separator orientation="vertical" className="h-3.5 ml-0.5 mr-1" />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-5 w-5"
                onClick={() => adjustScale(-0.05)}
              >
                <Minus className="h-3 w-3" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top"><p>Decrease text size</p></TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn("h-5 w-auto min-w-5 px-0.5 text-[10px] text-foreground", TABULAR)}
                onClick={resetScale}
              >
                {Math.round(uiScale * 100)}%
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top"><p>Reset text size</p></TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-5 w-5"
                onClick={() => adjustScale(0.05)}
              >
                <Plus className="h-3 w-3" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top"><p>Increase text size</p></TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-5 w-5"
                aria-label="Preferences"
                onClick={() => openPreferences()}
              >
                <Settings className="h-3 w-3" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top"><p>Preferences (Ctrl/⌘+,)</p></TooltipContent>
          </Tooltip>
        </div>
      </TooltipProvider>
    </div>
  );
}
