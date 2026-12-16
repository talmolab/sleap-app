/**
 * Instances panel: lists instances on the current labeled frame.
 *
 * Shows track name, predicted status, visible node count, score,
 * and a color indicator matching the instance's palette color.
 * When an instance is selected, shows a detail panel with metadata
 * and copyable Python points.
 * Supports multi-select via Shift+click (range) and Cmd/Ctrl+click (toggle).
 * The first row picked stays the selected instance; the second is the donor
 * for Labels ▸ Merge Instance (as in PyQt SLEAP).
 */

import { Fragment, useState, useRef, useCallback, useEffect, useMemo } from "react";
import { Clipboard, Check, ChevronDown, ChevronRight, Crosshair, Search, Tag } from "lucide-react";
import { useAppStore } from "../../stores/appStore";
import { useSlpAccessNonce } from "@/stores/slpFormatStore";
import {
  rgbToCSS,
  rgbToHex,
  getInstanceColor,
  hasAssignedTracks,
  PALETTES,
  type RGB,
} from "../../lib/colorPalettes";
import { getActiveTrackOverrides } from "../../lib/trackColorOverrides";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { instanceShowsNonVisible, focusedInstance } from "@/lib/instanceVisibility";
import {
  commandContext,
  AddInstance,
  DeleteSelectedInstance,
  AddInstancesFromAllPredictions,
  SetTrackName,
  SetPointState,
  SetRecordMetadata,
} from "../../commands";
import { cn } from "@/lib/utils";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { PredictedInstance } from "@talmolab/sleap-io.js";
import { usedPredictions } from "@/lib/usedPredictions";
import { instanceNamedPoints } from "@/lib/instancePoints";
import {
  countPointStates,
  formatPointStateSummary,
  getPointState,
  hasPointCoords,
  type PointState,
} from "@/lib/pointState";
import { isViewOnlyLabels, metadataOf } from "@/lib/slpFormat";
import {
  MetadataEditor,
  formatMetadataPreview,
} from "@/components/common/MetadataEditor";
import { meanNodeScore } from "@/lib/meanNodeScore";
import { BboxList } from "./BboxList";
import {
  groupInstancesBySkeleton,
  projectUsesSeveralSkeletons,
  rangeInRowOrder,
} from "@/lib/instanceGroups";
import { MaskList } from "./MaskList";
import { RoiList } from "./RoiList";
import type { Instance, Labels } from "../../types";

function isPredicted(instance: Instance): instance is PredictedInstance {
  return instance instanceof PredictedInstance;
}

function formatPointsAsPython(instance: Instance | PredictedInstance): string {
  const rows = instance.points.map((pt) => {
    if (!pt.visible) return "  [np.nan, np.nan]";
    return `  [${pt.xy[0].toFixed(1)}, ${pt.xy[1].toFixed(1)}]`;
  });
  return `np.array([\n${rows.join(",\n")}\n])`;
}

/**
 * One per-instance visibility toggle, rendered as a clearly-labeled button
 * (#278) instead of a bare checkbox. The visible `text` says what it does
 * (show / solo / show inv); the underlying control is still a native checkbox
 * (kept sr-only) so it stays accessible (role + aria-label) and the wiring
 * tests keep exercising it. Stops click propagation so toggling never also
 * selects the row. Muted (but still clickable) when `muted` is set (view-only
 * greying); show / solo are disabled while Show Only Selected Instance is on.
 */
function VisibilityToggle({
  label,
  text,
  checked,
  disabled,
  muted,
  onChange,
}: {
  label: string;
  text: string;
  checked: boolean;
  disabled: boolean;
  muted?: boolean;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
}) {
  return (
    <label
      // A native title= on a disabled <input> isn't reliably shown on hover, so
      // the read-only hint lives on the enclosing label instead.
      title={disabled ? "Off while View ▸ Show Only Selected Instance is on" : label}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        // shrink-0 so the toggles keep their width instead of squishing to fit a
        // narrow cell (which clipped the labels); the table then overflows and
        // the panel's overflow-auto container scrolls horizontally (#278).
        "inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none select-none transition-colors",
        disabled
          ? "cursor-not-allowed border-border text-muted-foreground opacity-40"
          : checked
            ? "cursor-pointer border-primary/50 bg-primary/15 text-foreground"
            : "cursor-pointer border-border text-muted-foreground hover:bg-muted/50",
        muted && "opacity-40",
      )}
    >
      <input
        type="checkbox"
        aria-label={label}
        className="sr-only"
        checked={checked}
        disabled={disabled}
        onClick={(e) => e.stopPropagation()}
        onChange={onChange}
      />
      {text}
    </label>
  );
}

/**
 * The per-row color swatch. For a tracked, editable instance it becomes a
 * popover to override that TRACK's color (applied everywhere the track is drawn,
 * persisted locally per project). For `[no track]` / read-only rows it's a plain
 * static swatch. The override is a viewing preference, not a label edit → it
 * goes through a store action, not the undoable command stack.
 */
export function TrackColorSwatch({
  color,
  palette,
  trackName,
  editable,
}: {
  color: RGB;
  palette: string;
  trackName: string | null;
  editable: boolean;
}) {
  const setTrackColor = useAppStore((s) => s.setTrackColor);
  const resetTrackColor = useAppStore((s) => s.resetTrackColor);

  if (!editable || !trackName) {
    return (
      <div className="w-3 h-3 rounded-sm" style={{ backgroundColor: rgbToCSS(color) }} />
    );
  }

  // A palette's first 32 colors (Glasbey palettes have 256).
  const presets = (PALETTES[palette] ?? PALETTES.standard).slice(0, 32);
  return (
    <Popover>
      <PopoverTrigger asChild onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="w-3 h-3 rounded-sm cursor-pointer ring-offset-1 ring-offset-background hover:ring-2 hover:ring-ring"
          style={{ backgroundColor: rgbToCSS(color) }}
          title="Click to set track color"
          aria-label={`Set color for track ${trackName}`}
        />
      </PopoverTrigger>
      <PopoverContent
        className="w-48 p-2"
        align="start"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-1.5 truncate text-[11px] font-medium text-muted-foreground">
          Track: {trackName}
        </div>
        <div className="mb-2 grid grid-cols-8 gap-1">
          {presets.map((c, i) => (
            <button
              key={i}
              type="button"
              className="h-4 w-4 rounded-sm border border-black/10"
              style={{ backgroundColor: rgbToCSS(c) }}
              title={rgbToHex(c)}
              aria-label={`Set track color ${rgbToHex(c)}`}
              onClick={() => setTrackColor(trackName, rgbToHex(c))}
            />
          ))}
        </div>
        <div className="flex items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-1 text-[11px]">
            <input
              type="color"
              value={rgbToHex(color)}
              onChange={(e) => setTrackColor(trackName, e.target.value)}
              className="h-5 w-6 cursor-pointer bg-transparent p-0"
            />
            Custom
          </label>
          <button
            type="button"
            className="text-[11px] text-muted-foreground underline hover:text-foreground"
            onClick={() => resetTrackColor(trackName)}
          >
            Reset to auto
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function InstanceRow({
  instance,
  index,
  frameInstanceTracks,
  isSelected,
  onSelect,
  palette,
  trackColorOverrides,
  labels,
  distinctlyColor,
  colorPredicted,
  projectHasTracks,
  showMeanNodeScore,
  visibilityChecked,
  viewOnlyChecked,
  invisibleNodesChecked,
  viewOnlyActive,
  readOnly,
  onToggleVisibility,
  onToggleViewOnly,
  onToggleInvisibleNodes,
}: {
  instance: Instance | PredictedInstance;
  index: number;
  frameInstanceTracks: unknown[];
  isSelected: boolean;
  onSelect: (e: React.MouseEvent) => void;
  palette: string;
  trackColorOverrides: Record<string, string>;
  labels: Labels | null;
  distinctlyColor: string;
  colorPredicted: boolean;
  projectHasTracks: boolean;
  showMeanNodeScore: boolean;
  visibilityChecked: boolean;
  viewOnlyChecked: boolean;
  invisibleNodesChecked: boolean;
  viewOnlyActive: boolean;
  readOnly: boolean;
  onToggleVisibility: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onToggleViewOnly: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onToggleInvisibleNodes: (e: React.ChangeEvent<HTMLInputElement>) => void;
}) {
  const predicted = isPredicted(instance);
  const color = getInstanceColor(
    palette,
    distinctlyColor,
    index,
    instance.track,
    labels?.tracks ?? [],
    predicted,
    colorPredicted,
    projectHasTracks,
    frameInstanceTracks,
    trackColorOverrides,
  );
  const trackName = instance.track?.name ?? "[no track]";
  const counts = countPointStates(instance);
  const visibleNodes = counts.visible;
  const totalNodes = counts.total;
  const notLabelled = counts.unlabeled;
  const metaPreview = formatMetadataPreview(metadataOf(instance));
  const score = predicted ? (instance as PredictedInstance).score : null;
  const nodeScore = showMeanNodeScore && predicted ? meanNodeScore(instance.points) : null;

  // Inline track rename (double-click the name; propagates to all instances).
  const [editingTrack, setEditingTrack] = useState(false);
  const [trackDraft, setTrackDraft] = useState("");
  // Track rename and color stay editable whatever is drawn (`readOnly` only
  // locks the show / solo toggles).
  const canRenameTrack = !!instance.track;
  const commitTrackName = () => {
    setEditingTrack(false);
    if (instance.track) {
      commandContext.execute(SetTrackName, {
        track: instance.track,
        name: trackDraft,
      });
    }
  };

  return (
    <TableRow
      onClick={onSelect}
      className={cn(
        "cursor-pointer border-b-0",
        isSelected
          ? "bg-orange-500/10 border-l-2 border-l-orange-500 text-foreground"
          : "hover:bg-muted/50 text-foreground",
      )}
    >
      <TableCell className="py-0.5 px-2">
        <TrackColorSwatch
          color={color}
          palette={palette}
          trackName={instance.track?.name ?? null}
          editable={!!instance.track}
        />
      </TableCell>
      <TableCell className="py-0.5 px-2 text-xs">
        {editingTrack ? (
          <input
            autoFocus
            value={trackDraft}
            onChange={(e) => setTrackDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitTrackName();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setEditingTrack(false);
              }
            }}
            onBlur={commitTrackName}
            className="w-full rounded border border-border bg-background px-1 py-0 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
        ) : (
          <span
            onDoubleClick={(e) => {
              if (!canRenameTrack) return;
              e.stopPropagation();
              setTrackDraft(instance.track?.name ?? "");
              setEditingTrack(true);
            }}
            title={canRenameTrack ? "Double-click to rename track" : undefined}
          >
            {trackName}
          </span>
        )}
      </TableCell>
      <TableCell className="py-0.5 px-2 text-xs">
        <span className="inline-flex items-center gap-1">
          <Badge
            variant={predicted ? "secondary" : "outline"}
            className="text-[10px] px-1.5 py-0"
          >
            {predicted ? "pred" : "user"}
          </Badge>
          {metaPreview && (
            <span
              title={`Metadata: ${metaPreview}`}
              aria-label="Has metadata"
              className="inline-flex text-muted-foreground"
            >
              <Tag className="h-2.5 w-2.5" />
            </span>
          )}
        </span>
      </TableCell>
      <TableCell
        className="py-0.5 px-2 text-xs text-right tabular-nums"
        title={formatPointStateSummary(counts)}
      >
        {visibleNodes}/{totalNodes}
        {notLabelled > 0 && <span className="text-muted-foreground">*</span>}
      </TableCell>
      <TableCell className="py-0.5 px-2 text-xs text-right tabular-nums text-muted-foreground">
        {score !== null ? score.toFixed(2) : "--"}
      </TableCell>
      {showMeanNodeScore && (
        <TableCell className="py-0.5 px-2 text-xs text-right tabular-nums text-muted-foreground">
          {nodeScore !== null ? nodeScore.toFixed(2) : "--"}
        </TableCell>
      )}
      <TableCell className="py-0.5 px-2">
        {/* One row, never stacked; the table (in the panel's overflow-auto
            container) scrolls horizontally when the sidebar is too narrow to
            show all three toggles (#278 feedback). */}
        <div className="flex flex-nowrap justify-end gap-1">
          <VisibilityToggle
            label="Visibility"
            text="show"
            checked={visibilityChecked}
            disabled={readOnly}
            muted={viewOnlyActive}
            onChange={onToggleVisibility}
          />
          <VisibilityToggle
            label="View Only"
            text="solo"
            checked={viewOnlyChecked}
            disabled={readOnly}
            onChange={onToggleViewOnly}
          />
          <VisibilityToggle
            label="Invisible Nodes"
            text="show inv"
            checked={invisibleNodesChecked}
            disabled={false}
            onChange={onToggleInvisibleNodes}
          />
        </div>
      </TableCell>
    </TableRow>
  );
}

/** Interactive 4-state status pill + popover for a single node row. */
function NodeStateControl({
  nodeName,
  nodeIdx,
  instance,
  instanceIdx,
  state,
  placed,
  x,
  y,
  editable,
}: {
  nodeName: string;
  nodeIdx: number;
  instance: Instance | PredictedInstance;
  instanceIdx: number;
  state: PointState;
  placed: boolean;
  x: number;
  y: number;
  editable: boolean;
}) {
  const [open, setOpen] = useState(false);

  const label =
    state === "visible"
      ? `${x.toFixed(1)}, ${y.toFixed(1)}`
      : state === "occluded"
        ? "occluded"
        : state === "absent"
          ? "absent"
          : "unlabeled";

  const colorClass =
    state === "visible"
      ? "text-green-500"
      : state === "occluded"
        ? "text-amber-500"
        : state === "absent"
          ? "text-red-500"
          : "text-muted-foreground italic";

  const title =
    state === "occluded"
      ? `Occluded at ${x.toFixed(1)}, ${y.toFixed(1)} (supervise absent)`
      : state === "unlabeled"
        ? placed
          ? `Unlabeled at ${x.toFixed(1)}, ${y.toFixed(1)} (don't supervise)`
          : "Unlabeled (don't supervise — no position)"
        : state === "absent"
          ? "Absent (supervise absent — no position)"
          : `Visible at ${x.toFixed(1)}, ${y.toFixed(1)} (supervise present)`;

  if (!editable) {
    return (
      <span
        data-point-state={state}
        title={title}
        className={cn("tabular-nums text-right", colorClass)}
      >
        {label}
      </span>
    );
  }

  const applyState = (next: PointState) => {
    setOpen(false);
    void commandContext.execute(SetPointState, {
      nodes: [{ instanceIdx, nodeIdx }],
      state: next,
    });
  };

  const placeOnCanvas = () => {
    setOpen(false);
    const store = useAppStore.getState();
    store.setInstance(instance);
    store.set("placementNodeIdx", nodeIdx);
    store.set("labelingMode", "place");
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-point-state={state}
          aria-label={`State for ${nodeName}: ${state}`}
          title={`${title} — click to change state or place on canvas`}
          className={cn(
            "tabular-nums text-right rounded px-1 -mx-1 cursor-pointer hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            colorClass,
          )}
        >
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-48 p-1 text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-2 py-1 text-[10px] font-medium text-muted-foreground truncate">
          {nodeName}
        </div>
        <button
          type="button"
          onClick={placeOnCanvas}
          className="flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left text-xs hover:bg-accent hover:text-accent-foreground"
        >
          <Crosshair className="h-3 w-3 shrink-0" />
          <span>{placed ? "Re-place on canvas" : "Place on canvas"}</span>
        </button>
        <Separator className="my-1" />
        <button
          type="button"
          disabled={!placed}
          title="Supervise present"
          onClick={() => applyState("visible")}
          className={cn(
            "flex w-full items-center justify-between rounded-sm px-2 py-1 text-left text-xs",
            placed
              ? "hover:bg-accent hover:text-accent-foreground"
              : "cursor-not-allowed text-muted-foreground opacity-40",
          )}
        >
          <span className="flex flex-col items-start leading-tight">
            <span className="text-green-500">Visible</span>
            <span className="text-[10px] text-muted-foreground/70" aria-hidden="true">
              supervise present
            </span>
          </span>
          {state === "visible" && <Check className="h-3 w-3 shrink-0" />}
        </button>
        <button
          type="button"
          disabled={!placed}
          title="Supervise absent (keep position)"
          onClick={() => applyState("occluded")}
          className={cn(
            "flex w-full items-center justify-between rounded-sm px-2 py-1 text-left text-xs",
            placed
              ? "hover:bg-accent hover:text-accent-foreground"
              : "cursor-not-allowed text-muted-foreground opacity-40",
          )}
        >
          <span className="flex flex-col items-start leading-tight">
            <span className="text-amber-500">Occluded</span>
            <span className="text-[10px] text-muted-foreground/70" aria-hidden="true">
              supervise absent
            </span>
          </span>
          {state === "occluded" && <Check className="h-3 w-3 shrink-0" />}
        </button>
        <button
          type="button"
          title="Don't supervise (ignored in training)"
          onClick={() => applyState("unlabeled")}
          className="flex w-full items-center justify-between rounded-sm px-2 py-1 text-left text-xs hover:bg-accent hover:text-accent-foreground"
        >
          <span className="flex flex-col items-start leading-tight">
            <span className="italic text-muted-foreground">Unlabeled</span>
            <span className="text-[10px] text-muted-foreground/70" aria-hidden="true">
              don&apos;t supervise
            </span>
          </span>
          {state === "unlabeled" && <Check className="h-3 w-3 shrink-0" />}
        </button>
        <button
          type="button"
          title="Supervise absent (clear position)"
          onClick={() => applyState("absent")}
          className="flex w-full items-center justify-between rounded-sm px-2 py-1 text-left text-xs hover:bg-accent hover:text-accent-foreground"
        >
          <span className="flex flex-col items-start leading-tight">
            <span className="text-red-500">Absent</span>
            <span className="text-[10px] text-muted-foreground/70" aria-hidden="true">
              clear position
            </span>
          </span>
          {state === "absent" && <Check className="h-3 w-3 shrink-0" />}
        </button>
      </PopoverContent>
    </Popover>
  );
}

function InstanceDetailPanel({
  instance,
  instanceIdx,
  viewOnly,
}: {
  instance: Instance | PredictedInstance;
  instanceIdx: number;
  viewOnly: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const predicted = isPredicted(instance);
  const trackName = instance.track?.name ?? "Untracked";
  const counts = countPointStates(instance);
  const score = predicted ? (instance as PredictedInstance).score : null;
  // Copy payload stays the plain np.array([...]); the on-screen list below is a
  // human-readable node-name view only (names never enter the clipboard).
  const pointsStr = formatPointsAsPython(instance);
  const namedPoints = instanceNamedPoints(instance);
  const editableNodes = !predicted && !viewOnly && instanceIdx >= 0;

  const handleCopy = async () => {
    await navigator.clipboard.writeText(pointsStr);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="px-2 py-1.5 space-y-1.5">
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground select-text">
        <span>
          <span className="text-foreground">{trackName}</span>
        </span>
        <span>
          {predicted ? "Predicted" : "User"}
          {score !== null && ` (${score.toFixed(2)})`}
        </span>
        <span title={formatPointStateSummary(counts)}>
          Nodes: {counts.visible}/{counts.total}
          {counts.occluded > 0 && ` · ${counts.occluded} occ`}
          {counts.absent > 0 && ` · ${counts.absent} abs`}
          {counts.unlabeled > 0 && ` · ${counts.unlabeled} unl`}
        </span>
      </div>
      <div className="relative">
        <Button
          variant="ghost"
          size="icon"
          className="absolute top-1 right-1 h-6 w-6 z-10"
          onClick={handleCopy}
          title="Copy points as np.array"
        >
          {copied ? (
            <Check className="h-3 w-3" />
          ) : (
            <Clipboard className="h-3 w-3" />
          )}
        </Button>
        {/* Readable named list (node name + interactive 4-state pill). Must stay
            inside a max-h + overflow-auto box so many-node skeletons scroll here
            rather than pushing the Add/Delete/Accept buttons off-screen. */}
        <div className="text-[10px] leading-tight font-mono bg-muted/50 rounded p-2 pr-8 max-h-40 overflow-auto space-y-0.5 select-text">
          {namedPoints.map((pt, i) => {
            const rawPt = instance.points[i];
            const state = rawPt ? getPointState(rawPt) : "absent";
            const placed = rawPt ? hasPointCoords(rawPt) : false;
            return (
              <div
                key={i}
                className="grid grid-cols-[1fr_auto] items-center gap-x-3 whitespace-nowrap"
              >
                <span className="text-foreground truncate">{pt.name}</span>
                <NodeStateControl
                  nodeName={pt.name}
                  nodeIdx={i}
                  instance={instance}
                  instanceIdx={instanceIdx}
                  state={state}
                  placed={placed}
                  x={pt.x}
                  y={pt.y}
                  editable={editableNodes}
                />
              </div>
            );
          })}
        </div>
      </div>
      <MetadataEditor
        label="Instance metadata"
        metadata={instance.metadata}
        readOnly={viewOnly}
        testId="instance-metadata"
        onChange={(next) => {
          if (instanceIdx < 0) return;
          void commandContext.execute(SetRecordMetadata, {
            target: "instance",
            index: instanceIdx,
            metadata: next,
          });
        }}
      />
    </div>
  );
}

export function InstancesPanel() {
  const labels = useAppStore((s) => s.labels);
  const video = useAppStore((s) => s.video);
  const frameIdx = useAppStore((s) => s.frameIdx);
  const currentInstance = useAppStore((s) => s.instance);
  const setInstance = useAppStore((s) => s.setInstance);
  // Re-render on every label edit. Track-mutating commands (AddTrack,
  // SetInstanceTrack, SetTrackName, TransposeInstances) change instance/track
  // data IN PLACE without swapping a subscribed reference, so without this the
  // panel only updates by luck via some other re-render (and not at all on a
  // frame with no incidental repaint — e.g. a negative frame).
  const editSeq = useAppStore((s) => s.editSeq);
  useSlpAccessNonce((s) => s.nonce);
  const viewOnly = isViewOnlyLabels(labels);
  // Instances require a skeleton with at least one node; a node-less skeleton
  // would yield a null instance. Re-evaluates when the node count changes
  // (skeleton commands bump overlayVersion, which notifies this selector).
  const skeletonHasNodes = useAppStore((s) => (s.skeleton?.nodes?.length ?? 0) > 0);
  const palette = useAppStore((s) => s.palette);
  const distinctlyColor = useAppStore((s) => s.distinctlyColor);
  const colorPredicted = useAppStore((s) => s.colorPredicted);
  const showMeanNodeScore = useAppStore((s) => s.showMeanNodeScore);
  const trackColorOverrides = useAppStore((s) =>
    getActiveTrackOverrides(s.trackColorOverrides, s.projectPath, s.filename),
  );
  const projectHasTracks = useMemo(
    () => hasAssignedTracks(labels),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, editSeq]
  );

  // Per-instance visibility state + actions (Task 5). These live in the store
  // keyed by instance object identity and are read/written here; the overlay
  // renderer applies them elsewhere.
  const hiddenInstances = useAppStore((s) => s.hiddenInstances);
  const viewOnlyInstance = useAppStore((s) => s.viewOnlyInstance);
  const showNonVisibleOverride = useAppStore((s) => s.showNonVisibleOverride);
  const showNonVisibleNodes = useAppStore((s) => s.showNonVisibleNodes);
  const showOnlySelectedInstance = useAppStore((s) => s.showOnlySelectedInstance);
  const nonVisibleNodesScope = useAppStore((s) => s.nonVisibleNodesScope);
  const setInstanceHidden = useAppStore((s) => s.setInstanceHidden);
  const setViewOnlyInstance = useAppStore((s) => s.setViewOnlyInstance);
  const setInstanceInvisibleOverride = useAppStore(
    (s) => s.setInstanceInvisibleOverride,
  );
  // Show Only Selected Instance decides which instances are drawn, so the
  // per-instance show / solo toggles have nothing to do while it is on.
  const visibilityReadOnly = showOnlySelectedInstance;

  // Local multi-select state
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    new Set(),
  );
  const lastClickedRef = useRef<number | null>(null);
  // Rows in the order they were picked. The first is the selected instance and
  // the second is Merge Instance's donor (PyQt SLEAP's InstancesTableView:
  // first pick survives, second is merged in).
  const pickOrderRef = useRef<number[]>([]);
  const setMergePartner = useAppStore((s) => s.setMergePartner);

  // Track-name filter (#278). Most useful on many-track / multi-animal frames;
  // the input is hidden for frames with 0-1 instances where it adds nothing.
  const [filter, setFilter] = useState("");

  // Find the labeled frame for current video + frame
  const labeledFrames =
    labels && video ? labels.find({ video, frameIdx }) : [];
  const labeledFrame = labeledFrames.length > 0 ? labeledFrames[0] : null;
  const instances = labeledFrame?.instances ?? [];
  // What View ▸ Show Only Selected Instance and "non-visible nodes of the
  // selected instance" act on (the first row until one is selected).
  const focusInstance = focusedInstance(currentInstance, instances);
  const frameInstanceTracks = instances.map((inst) => inst.track);
  // An accepted prediction stays on the frame, hidden behind its label (as in
  // PyQt SLEAP's instance table): no row, nothing left to accept.
  const used = labeledFrame ? usedPredictions(labeledFrame) : new Set<Instance>();
  const isShown = (i: number) => !used.has(instances[i] as PredictedInstance);
  const shownCount = instances.filter((_, i) => isShown(i)).length;
  const hasPredictions = instances.some((inst, i) => isShown(i) && isPredicted(inst));

  // Several skeletons (mice + pellets): a header per skeleton, its rows under
  // it. Single-skeleton projects (identical copies included) keep the flat list.
  const severalSkeletons = useMemo(
    () => projectUsesSeveralSkeletons(labels),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, editSeq],
  );
  const skeletonGroups =
    severalSkeletons && labels ? groupInstancesBySkeleton(instances, labels.skeletons) : null;
  const grouped = skeletonGroups !== null;
  // Skeleton groups folded shut (by name), kept while the panel is open, so
  // stepping frames keeps e.g. pellets folded away.
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const toggleGroup = (name: string) =>
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  // Rows as shown, so Shift+click selects what's between on screen (never
  // the rows of a folded group).
  const rowOrder = grouped
    ? skeletonGroups.filter((g) => !collapsedGroups.has(g.name)).flatMap((g) => g.indices.filter(isShown))
    : instances.map((_, i) => i).filter(isShown);

  // Only surface the filter when there's enough to filter. When hidden its
  // value is ignored so a stale query can't hide a lone instance.
  const showFilter = shownCount > 1;
  const query = showFilter ? filter.trim().toLowerCase() : "";
  const matchesFilter = useMemo(() => {
    return (inst: Instance | PredictedInstance) =>
      query === "" ||
      (inst.track?.name ?? "[no track]").toLowerCase().includes(query);
  }, [query]);
  const anyMatch = query === "" || instances.some(matchesFilter);

  // Derive the selected index from the store's currentInstance
  const currentIndex = currentInstance
    ? instances.indexOf(currentInstance)
    : -1;

  // Sync local selection when store's instance changes externally
  // (e.g. from canvas click or keyboard shortcut)
  // A multi-row pick survives as long as the selected instance is one of its
  // rows; anything else collapses it to the selected row (and drops the donor).
  useEffect(() => {
    if (currentIndex >= 0) {
      setSelectedIndices((prev) => {
        if (prev.has(currentIndex)) return prev;
        pickOrderRef.current = [currentIndex];
        setMergePartner(null);
        return new Set([currentIndex]);
      });
    } else {
      setSelectedIndices((prev) => {
        if (prev.size === 0) return prev;
        pickOrderRef.current = [];
        setMergePartner(null);
        return new Set();
      });
    }
  }, [currentIndex, setMergePartner]);

  // Clear selection on frame change
  useEffect(() => {
    setSelectedIndices(new Set());
    lastClickedRef.current = null;
    pickOrderRef.current = [];
    setMergePartner(null);
  }, [frameIdx, video, setMergePartner]);

  const handleSelect = useCallback(
    (index: number, e: React.MouseEvent) => {
      const instance = instances[index];
      if (!instance) return;

      let newIndices: Set<number>;
      const range =
        e.shiftKey && lastClickedRef.current !== null
          ? rangeInRowOrder(rowOrder, lastClickedRef.current, index)
          : [];
      if (e.shiftKey && lastClickedRef.current !== null) {
        // Shift+click: select the rows shown from last clicked to current
        newIndices = new Set(selectedIndices);
        for (const i of range) newIndices.add(i);
      } else if (e.metaKey || e.ctrlKey) {
        // Cmd/Ctrl+click: toggle individual instance
        newIndices = new Set(selectedIndices);
        if (newIndices.has(index)) newIndices.delete(index);
        else newIndices.add(index);
      } else {
        // Plain click: single select
        newIndices = new Set([index]);
      }

      // Keep the pick order (drop unpicked rows, append new ones in the order
      // they were added), then: first pick = selected instance, second = donor.
      const order = pickOrderRef.current.filter((i) => newIndices.has(i));
      if (e.shiftKey && lastClickedRef.current !== null) {
        for (const i of range) {
          if (newIndices.has(i) && !order.includes(i)) order.push(i);
        }
      } else if (newIndices.has(index) && !order.includes(index)) {
        order.push(index);
      }
      for (const i of newIndices) if (!order.includes(i)) order.push(i);
      pickOrderRef.current = order;

      setSelectedIndices(newIndices);
      setInstance(order.length > 0 ? (instances[order[0]] ?? null) : null);
      setMergePartner(order.length >= 2 ? (instances[order[1]] ?? null) : null);
      lastClickedRef.current = index;
      // Zoom/pan the canvas viewport to fit the clicked instance. No-op in
      // VideoPlayer if the current selection has no visible points; harmless
      // when a Cmd/Ctrl+click cleared the selection.
      useAppStore.getState().set("fitSelection", true);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [instances, selectedIndices, setInstance, setMergePartner, rowOrder.join(",")],
  );

  return (
    <div className="flex flex-col h-full">
      {showFilter && (
        <div className="relative p-1.5 shrink-0">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter by track..."
            aria-label="Filter instances by track name"
            className="h-7 pl-7 text-xs"
          />
        </div>
      )}
      {/* Plain overflow container (not Radix ScrollArea): its `display:table`
          viewport made the table's `w-full` size to content, so horizontal
          scroll never engaged and the wide Display column clipped (#278). A
          bounded overflow-auto div scrolls both axes reliably in WKWebView.
          min-h (not min-h-0): a scroll container's automatic min-height is 0,
          so without a floor this shrinks away entirely once the selected
          instance's detail panel (below) has room to grow — hiding the table
          instead of the panel scrolling as a whole (#339-class bug). Sized to
          comfortably fit inside the section's own min-h-40 floor (AppShell)
          alongside this panel's other fixed chrome — if this floor were
          bigger than that leaves room for, the panel's natural content would
          exceed the section box, pushing scrolling up to the section's outer
          overflow-auto wrapper instead of this div, and the sticky header
          below only tracks ITS OWN scroll — not the outer one — so it would
          stop sticking. */}
      {/* [&_[data-slot=table-container]]:overflow-visible neutralizes Table's
          own overflow-x-auto wrapper, which otherwise counts as its own
          scroll container (overflow-x:auto forces overflow-y:auto too) and
          steals the sticky thead's "nearest scrolling ancestor" — making
          sticky a no-op since that inner wrapper itself never scrolls. This
          div already handles both axes via overflow-auto. */}
      <div className="flex-1 min-h-24 overflow-auto [&_[data-slot=table-container]]:overflow-visible">
        {shownCount === 0 ? (
          <p className="text-xs text-muted-foreground p-2">
            No instances on this frame.
          </p>
        ) : !anyMatch ? (
          <p className="text-xs text-muted-foreground p-2">
            No instances match "{filter.trim()}".
          </p>
        ) : (
          // min-w-max: grow the table to content width so a narrow sidebar
          // overflows and the panel's overflow-auto container scrolls, instead
          // of clipping the Display toggles (#278).
          <Table className="min-w-max border-separate border-spacing-0">
            <TableHeader className="sticky top-0 z-10 bg-background">
              <TableRow className="border-b hover:bg-transparent">
                <TableHead className="py-1 px-2 text-xs font-normal w-6 h-auto border-b" />
                <TableHead className="py-1 px-2 text-xs font-normal h-auto border-b">
                  Track
                </TableHead>
                <TableHead className="py-1 px-2 text-xs font-normal h-auto border-b">
                  Type
                </TableHead>
                <TableHead className="py-1 px-2 text-xs font-normal text-right h-auto border-b">
                  Nodes
                </TableHead>
                <TableHead className="py-1 px-2 text-xs font-normal text-right h-auto border-b">
                  Score
                </TableHead>
                {showMeanNodeScore && (
                  <TableHead
                    className="py-1 px-2 text-xs font-normal text-right h-auto border-b"
                    title="Average confidence of the nodes the model placed (View ▸ Show Mean Node Score)"
                  >
                    Mean node score
                  </TableHead>
                )}
                <TableHead className="py-1 px-2 text-xs font-normal text-right h-auto border-b">
                  Display
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(() => {
                const renderRow = (inst: Instance | PredictedInstance, i: number) => {
                  // Filter by track name (#278). Skip non-matching rows but keep
                  // the original index `i` so selection/visibility state (both
                  // index- and identity-keyed) stays correct.
                  if (!isShown(i) || !matchesFilter(inst)) return null;
                  const visibilityChecked = showOnlySelectedInstance
                    ? inst === focusInstance
                    : !hiddenInstances.has(inst) &&
                      (!viewOnlyInstance || viewOnlyInstance === inst);
                  return (
                    <InstanceRow
                      key={i}
                      instance={inst}
                      index={i}
                      frameInstanceTracks={frameInstanceTracks}
                      isSelected={selectedIndices.has(i)}
                      onSelect={(e) => handleSelect(i, e)}
                      palette={palette}
                      trackColorOverrides={trackColorOverrides}
                      labels={labels}
                      distinctlyColor={distinctlyColor}
                      colorPredicted={colorPredicted}
                      projectHasTracks={projectHasTracks}
                      showMeanNodeScore={showMeanNodeScore}
                      visibilityChecked={visibilityChecked}
                      viewOnlyChecked={viewOnlyInstance === inst}
                      invisibleNodesChecked={instanceShowsNonVisible(
                        { showNonVisibleOverride, nonVisibleNodesScope, focusInstance },
                        inst,
                        showNonVisibleNodes,
                      )}
                      viewOnlyActive={viewOnlyInstance !== null}
                      readOnly={visibilityReadOnly}
                      onToggleVisibility={(e) =>
                        setInstanceHidden(inst, !e.target.checked)
                      }
                      onToggleViewOnly={() =>
                        setViewOnlyInstance(
                          viewOnlyInstance === inst ? null : inst,
                        )
                      }
                      onToggleInvisibleNodes={(e) =>
                        setInstanceInvisibleOverride(inst, e.target.checked)
                      }
                    />
                  );
                };
                if (!grouped) return instances.map((inst, i) => renderRow(inst, i));
                const colCount = 6 + (showMeanNodeScore ? 1 : 0);
                return skeletonGroups.map((g) => {
                  const rows = g.indices.map((i) => renderRow(instances[i], i));
                  if (rows.every((r) => r === null)) return null;
                  const collapsed = collapsedGroups.has(g.name);
                  const selectedHere = g.indices.filter((i) => selectedIndices.has(i)).length;
                  return (
                    <Fragment key={`group-${g.name}-${g.indices[0]}`}>
                      <TableRow
                        className="hover:bg-transparent border-b-0"
                        data-testid="instance-skeleton-group"
                        data-collapsed={collapsed || undefined}
                      >
                        <TableCell colSpan={colCount} className="pt-1.5 pb-0.5 px-1">
                          <button
                            type="button"
                            className="flex w-full items-center gap-1 rounded px-1 text-left text-[10px] font-medium uppercase tracking-wide text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                            aria-expanded={!collapsed}
                            title={collapsed ? `Show ${g.name} instances` : `Hide ${g.name} instances`}
                            onClick={() => toggleGroup(g.name)}
                          >
                            {collapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
                            {g.name}{" "}
                            <span className="font-normal normal-case">
                              · {g.indices.length}
                              {collapsed && selectedHere > 0 ? ` (${selectedHere} selected)` : ""}
                            </span>
                          </button>
                        </TableCell>
                      </TableRow>
                      {!collapsed && rows}
                    </Fragment>
                  );
                });
              })()}
            </TableBody>
          </Table>
        )}
      </div>

      <BboxList labeledFrame={labeledFrame} />
      <RoiList labeledFrame={labeledFrame} />
      <MaskList labeledFrame={labeledFrame} />

      {currentInstance && (
        <>
          <Separator />
          <InstanceDetailPanel
            instance={currentInstance}
            instanceIdx={currentIndex}
            viewOnly={viewOnly}
          />
        </>
      )}

      {video && (
        <>
          <Separator />
          <div className="px-2 py-1">
            <MetadataEditor
              label="Frame metadata"
              metadata={labeledFrame?.metadata}
              readOnly={viewOnly}
              testId="frame-metadata"
              onChange={(next) => {
                void commandContext.execute(SetRecordMetadata, {
                  target: "frame",
                  metadata: next,
                });
              }}
            />
          </div>
        </>
      )}

      <Separator />
      <div className="flex gap-1 p-2">
        <TooltipProvider delayDuration={300}>
          <Tooltip>
            <TooltipTrigger asChild>
              {/* Wrapper span keeps the tooltip hoverable when the button is
                  disabled (disabled buttons don't emit pointer events). */}
              <span className="inline-flex">
                <Button
                  variant="subtle"
                  size="xs"
                  disabled={!skeletonHasNodes}
                  onClick={() => commandContext.execute(AddInstance)}
                >
                  Add Instance
                </Button>
              </span>
            </TooltipTrigger>
            {!skeletonHasNodes && (
              <TooltipContent side="top">
                <p>Add a node to the skeleton first</p>
              </TooltipContent>
            )}
          </Tooltip>
        </TooltipProvider>
        <Button
          variant="subtle"
          size="xs"
          onClick={() => commandContext.execute(DeleteSelectedInstance)}
        >
          Delete Instance
        </Button>
        <TooltipProvider delayDuration={300}>
          <Tooltip>
            <TooltipTrigger asChild>
              {/* Wrapper span keeps the tooltip hoverable while disabled. */}
              <span className="inline-flex">
                <Button
                  variant="subtle"
                  size="xs"
                  disabled={!hasPredictions}
                  onClick={() =>
                    commandContext.execute(AddInstancesFromAllPredictions)
                  }
                >
                  Accept Predictions
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent side="top">
              <p>
                {hasPredictions
                  ? "Convert all predictions on this frame to editable user instances"
                  : "No predictions on this frame"}
              </p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
    </div>
  );
}
