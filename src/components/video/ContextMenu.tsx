/**
 * Right-click context menu for the video canvas.
 *
 * Shows context-sensitive actions for the clicked instance/node:
 * - Toggle node visibility
 * - Delete instance
 * - Assign to track
 * - Add new instance
 * - Mark frame as negative (background)
 * - Merge another user instance into the selected one
 */

import { memo, useEffect, useRef, useState, type AnimationEvent, type ReactNode } from "react";
import { Instance, PredictedInstance } from "@talmolab/sleap-io.js";
import { useAppStore } from "../../stores/appStore";
import {
  commandContext,
  AddInstance,
  DeleteSelectedInstance,
  CopyInstance,
  PasteInstance,
  DeleteFramePredictions,
  AddTrack,
  SetInstanceTrack,
  ToggleNodeVisibility,
  SetPointState,
  MergeInstance,
} from "../../commands";
import {
  getPointState,
  hasPointCoords,
  nextCyclePointState,
  POINT_STATE_LABELS,
  type PointState,
} from "@/lib/pointState";
import { cn } from "@/lib/utils";
import { formatShortcut } from "@/lib/formatShortcut";
import { currentShortcut } from "@/lib/shortcutPrefs";
import { requestToggleNegativeFrame } from "@/lib/negativeFrame";
import { isDoneFor } from "@/lib/doneFrames";
import { currentDoneTarget, doneTargetLabel, toggleFrameDoneForCurrentTarget } from "@/lib/frameDoneUi";
import type { InstancePlacementMethod } from "../../types";

interface ContextMenuProps {
  x: number;
  y: number;
  /** Scene/frame coordinates of the click that opened this menu. */
  sceneLocation: [number, number];
  instanceIdx: number | null;
  nodeIdx: number | null;
  selectedNodes?: Set<string>;
  onToggleSelectedNodesVisibility?: () => void;
  onSetSelectedNodesState?: (state: PointState) => void;
  /** Asks to close: the parent sets `closing` and keeps the menu mounted. */
  onClose: () => void;
  /** True while the menu fades out after `onClose`. */
  closing?: boolean;
  /** The fade-out has finished: the parent unmounts the menu now. */
  onClosed?: () => void;
}

/*
 * Open and close fades, matching the Radix menus (see `menu-fade-in` /
 * `menu-fade-out` in index.css). A closing menu takes no pointer events, so
 * a click during the fade reaches whatever is underneath.
 */
const FADE_IN = "animate-[menu-fade-in_100ms_ease-out]";
const FADE_OUT = "pointer-events-none animate-[menu-fade-out_100ms_ease-in_forwards]";
/** Unmount anyway if `animationend` never comes (no animation, hidden tab). */
const FADE_OUT_FALLBACK_MS = 150;

/** Calls `onDone` once `active` has held for the fade-out fallback time. */
function useFadeOutFallback(active: boolean, onDone: () => void) {
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  });
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(() => onDoneRef.current(), FADE_OUT_FALLBACK_MS);
    return () => clearTimeout(t);
  }, [active]);
}

/** True when `e` is this element's own fade-out ending (not a child's). */
function isOwnFadeOutEnd(e: AnimationEvent<HTMLElement>) {
  return e.target === e.currentTarget && e.animationName === "menu-fade-out";
}

/**
 * Holds its children still while `frozen`. A menu item runs its command as
 * the menu starts to fade, and the command changes what the menu would show
 * (Delete Instance drops the instance section); without this the menu would
 * re-lay itself out mid-fade.
 */
const Frozen = memo(
  function Frozen({ children }: { frozen: boolean; children: ReactNode }) {
    return <>{children}</>;
  },
  (_prev, next) => next.frozen
);

export function ContextMenu({
  x,
  y,
  sceneLocation,
  nodeIdx,
  selectedNodes,
  onToggleSelectedNodesVisibility,
  onSetSelectedNodesState,
  onClose,
  closing = false,
  onClosed,
}: ContextMenuProps) {
  useFadeOutFallback(closing, () => onClosed?.());
  const labels = useAppStore((s) => s.labels);
  const instance = useAppStore((s) => s.instance);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  const frameIsNegative = useAppStore((s) => s.labeledFrame?.isNegative ?? false);
  const clipboardInstance = useAppStore((s) => s.clipboardInstance);
  // Several targets (skeletons, box categories): Mark Frame Done for the current one.
  const doneTarget = useAppStore((s) => currentDoneTarget(s));
  const frameIsDone = doneTarget !== null && isDoneFor(labeledFrame, doneTarget);
  // Instances need a skeleton with at least one node, else placement produces a
  // null instance. overlayVersion is bumped when the skeleton node count changes.
  useAppStore((s) => s.overlayVersion);
  const skeletonHasNodes = useAppStore((s) => (s.skeleton?.nodes?.length ?? 0) > 0);

  // Close on click outside
  useEffect(() => {
    const handler = () => onClose();
    window.addEventListener("click", handler);
    return () => window.removeEventListener("click", handler);
  }, [onClose]);

  // Close on escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);

  // Clamp menu position to viewport bounds
  const menuRef = useRef<HTMLDivElement>(null);
  const [clampedPos, setClampedPos] = useState({ left: x, top: y });

  useEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = x;
    let top = y;
    if (left + rect.width > vw) {
      left = vw - rect.width;
    }
    if (top + rect.height > vh) {
      top = vh - rect.height;
    }
    if (left < 0) left = 0;
    if (top < 0) top = 0;
    setClampedPos({ left, top });
  }, [x, y]);

  const exec = (cmd: Parameters<typeof commandContext.execute>[0], params?: Record<string, unknown>) => {
    onClose();
    commandContext.execute(cmd, params);
  };

  // A one-off method goes to the command as a parameter, so the saved
  // placement method (a persisted preference) is never touched.
  const addWithMethod = (method: InstancePlacementMethod) => {
    exec(AddInstance, { location: sceneLocation, method });
  };

  const hasInstance = instance !== null;
  const hasNode = hasInstance && nodeIdx !== null;
  const isPredicted = instance instanceof PredictedInstance;
  const tracks = labels?.tracks ?? [];
  // "Merge Instance with ▸": the other user instances on this frame, as in
  // PyQt SLEAP's canvas context menu (labelled by track, else by index).
  const frameInstances = labeledFrame?.instances ?? [];
  const mergeDonors =
    hasInstance && !isPredicted
      ? frameInstances.filter(
          (inst): inst is Instance =>
            inst !== instance && !(inst instanceof PredictedInstance)
        )
      : [];

  return (
    <div
      ref={menuRef}
      data-tutorial-keep-clear
      data-state={closing ? "closed" : "open"}
      className={cn(
        "fixed z-50 min-w-[180px] bg-popover text-popover-foreground border border-border rounded-md shadow-md py-1",
        closing ? FADE_OUT : FADE_IN
      )}
      style={{ left: clampedPos.left, top: clampedPos.top }}
      onClick={(e) => e.stopPropagation()}
      onAnimationEnd={(e) => {
        if (closing && isOwnFadeOutEnd(e)) onClosed?.();
      }}
    >
      <Frozen frozen={closing}>
      {/* Selected nodes state actions */}
      {selectedNodes && selectedNodes.size > 1 && !isPredicted && (
        <>
          <ContextMenuItem
            label={`Cycle ${selectedNodes.size} Selected Nodes State`}
            shortcut={formatShortcut(currentShortcut("toggle node visibility"))}
            onClick={() => {
              onToggleSelectedNodesVisibility?.();
              onClose();
            }}
          />
          <ContextMenuItem
            label={`Mark ${selectedNodes.size} Selected Nodes Visible`}
            onClick={() => {
              onSetSelectedNodesState?.("visible");
              onClose();
            }}
          />
          <ContextMenuItem
            label={`Mark ${selectedNodes.size} Selected Nodes Occluded`}
            onClick={() => {
              onSetSelectedNodesState?.("occluded");
              onClose();
            }}
          />
          <ContextMenuItem
            label={`Mark ${selectedNodes.size} Selected Nodes Unlabeled`}
            shortcut={formatShortcut(currentShortcut("mark node unlabeled"))}
            onClick={() => {
              onSetSelectedNodesState?.("unlabeled");
              onClose();
            }}
          />
          <ContextMenuItem
            label={`Mark ${selectedNodes.size} Selected Nodes Absent`}
            shortcut={formatShortcut(currentShortcut("mark node absent"))}
            onClick={() => {
              onSetSelectedNodesState?.("absent");
              onClose();
            }}
          />
          <ContextMenuSeparator />
        </>
      )}

      {/* Node-specific state actions */}
      {hasNode && !isPredicted && (() => {
        const pt = instance.points[nodeIdx!];
        const nodeState: PointState = pt ? getPointState(pt) : "absent";
        const placed = pt ? hasPointCoords(pt) : false;
        const nextLabel = POINT_STATE_LABELS[nextCyclePointState(nodeState)];
        const setSingleState = (state: PointState) => {
          const lf = useAppStore.getState().labeledFrame;
          const idx = lf ? lf.instances.indexOf(instance) : -1;
          exec(SetPointState, { nodes: [{ instanceIdx: idx, nodeIdx: nodeIdx! }], state });
        };
        return (
          <>
            <ContextMenuItem
              label={`Cycle Node State (→ ${nextLabel})`}
              shortcut={formatShortcut(currentShortcut("toggle node visibility"))}
              disabled={!placed}
              onClick={() => {
                const lf = useAppStore.getState().labeledFrame;
                const idx = lf ? lf.instances.indexOf(instance) : -1;
                exec(ToggleNodeVisibility, { nodes: [{ instanceIdx: idx, nodeIdx: nodeIdx! }] });
              }}
            />
            <ContextMenuItem
              label="Mark Node Visible"
              active={nodeState === "visible"}
              disabled={!placed}
              onClick={() => setSingleState("visible")}
            />
            <ContextMenuItem
              label="Mark Node Occluded"
              active={nodeState === "occluded"}
              disabled={!placed}
              onClick={() => setSingleState("occluded")}
            />
            <ContextMenuItem
              label="Mark Node Unlabeled"
              shortcut={formatShortcut(currentShortcut("mark node unlabeled"))}
              active={nodeState === "unlabeled"}
              onClick={() => setSingleState("unlabeled")}
            />
            <ContextMenuItem
              label="Mark Node Absent"
              shortcut={formatShortcut(currentShortcut("mark node absent"))}
              active={nodeState === "absent"}
              onClick={() => setSingleState("absent")}
            />
            <ContextMenuSeparator />
          </>
        );
      })()}

      {/* Instance actions */}
      {hasInstance && (
        <>
          <ContextMenuItem
            label="Copy Instance"
            shortcut={formatShortcut(currentShortcut("copy instance"))}
            onClick={() => exec(CopyInstance)}
          />
          <ContextMenuItem
            label="Delete Instance"
            shortcut={formatShortcut(currentShortcut("delete instance"))}
            onClick={() => exec(DeleteSelectedInstance)}
          />
          {mergeDonors.length > 0 && (
            <ContextMenuSubmenu
              label="Merge Instance with"
              shortcut={formatShortcut(currentShortcut("merge instance"))}
            >
              {mergeDonors.map((donor) => (
                <ContextMenuItem
                  key={frameInstances.indexOf(donor)}
                  label={
                    donor.track
                      ? `Track: ${donor.track.name}`
                      : `Instance ${frameInstances.indexOf(donor)}`
                  }
                  onClick={() => exec(MergeInstance, { donor })}
                />
              ))}
            </ContextMenuSubmenu>
          )}
          <ContextMenuSeparator />
        </>
      )}

      {/* Track assignment submenu */}
      {hasInstance && !isPredicted && tracks.length > 0 && (
        <>
          <div className="px-2 py-1 text-[10px] text-muted-foreground uppercase tracking-wide">
            Assign Track
          </div>
          {tracks.map((track, i) => (
            <ContextMenuItem
              key={i}
              label={track.name}
              active={instance.track === track}
              onClick={() => exec(SetInstanceTrack, { trackIdx: i })}
            />
          ))}
          <ContextMenuItem
            label="+ New Track"
            onClick={() => exec(AddTrack)}
          />
          <ContextMenuSeparator />
        </>
      )}

      {/* General actions */}
      <ContextMenuSubmenu label="Add Instance" shortcut={formatShortcut(currentShortcut("add instance"))}>
        <ContextMenuItem label="Best" disabled={!skeletonHasNodes} onClick={() => addWithMethod("best")} />
        <ContextMenuItem label="Template" disabled={!skeletonHasNodes} onClick={() => addWithMethod("template")} />
        <ContextMenuItem label="Force Directed" disabled={!skeletonHasNodes} onClick={() => addWithMethod("force_directed")} />
        <ContextMenuItem label="Random" disabled={!skeletonHasNodes} onClick={() => addWithMethod("random")} />
        <ContextMenuItem label="Copy Prior Frame" disabled={!skeletonHasNodes} onClick={() => addWithMethod("prior_frame")} />
        <ContextMenuItem label="Copy Predictions" disabled={!skeletonHasNodes} onClick={() => addWithMethod("prediction")} />
      </ContextMenuSubmenu>
      {clipboardInstance && (
        <ContextMenuItem
          label="Paste Instance"
          shortcut={formatShortcut(currentShortcut("paste instance"))}
          disabled={!skeletonHasNodes}
          onClick={() => exec(PasteInstance)}
        />
      )}
      <ContextMenuSeparator />
      <ContextMenuItem
        label="Delete Predictions"
        onClick={() => exec(DeleteFramePredictions)}
      />
      <ContextMenuItem
        label="Mark Frame as Negative"
        shortcut="N"
        active={frameIsNegative}
        onClick={() => {
          onClose();
          void requestToggleNegativeFrame();
        }}
      />
      {doneTarget && (
        <ContextMenuItem
          label={`Mark Frame Done for ${doneTargetLabel(doneTarget)}`}
          shortcut={formatShortcut(currentShortcut("mark done"))}
          active={frameIsDone}
          onClick={() => {
            onClose();
            void toggleFrameDoneForCurrentTarget();
          }}
        />
      )}
      </Frozen>
    </div>
  );
}

function ContextMenuItem({
  label,
  shortcut,
  onClick,
  disabled,
  active,
}: {
  label: string;
  shortcut?: string;
  onClick?: () => void;
  disabled?: boolean;
  active?: boolean;
}) {
  return (
    <button
      className={cn(
        "w-full flex items-center justify-between px-2 py-1.5 text-sm text-left rounded-sm",
        disabled
          ? "text-muted-foreground cursor-default"
          : "text-popover-foreground hover:bg-accent hover:text-accent-foreground"
      )}
      onClick={disabled ? undefined : onClick}
      disabled={disabled}
    >
      <span>
        {active && <span className="mr-1.5 text-primary">&#x2713;</span>}
        {label}
      </span>
      {shortcut && (
        <span className="text-muted-foreground ml-4 text-xs">
          {shortcut}
        </span>
      )}
    </button>
  );
}

function ContextMenuSubmenu({
  label,
  shortcut,
  children,
}: {
  label: string;
  shortcut?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // Stays true after `open` goes false, until the fade-out ends.
  const [mounted, setMounted] = useState(false);
  if (open && !mounted) setMounted(true);
  const closing = mounted && !open;
  useFadeOutFallback(closing, () => setMounted(false));
  const timeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const triggerRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top?: number; bottom?: number; left?: number; right?: number }>({});

  useEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const submenuHeight = 220;
    const submenuWidth = 170;
    const pos: typeof position = {};
    if (rect.right + submenuWidth > vw) {
      pos.right = submenuWidth + 2;
    } else {
      pos.left = rect.width + 2;
    }
    if (rect.top + submenuHeight > vh) {
      pos.bottom = 0;
    } else {
      pos.top = 0;
    }
    setPosition(pos);
  }, [open]);

  return (
    <div
      ref={triggerRef}
      className="relative"
      onMouseEnter={() => {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = setTimeout(() => setOpen(true), 150);
      }}
      onMouseLeave={() => {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = setTimeout(() => setOpen(false), 200);
      }}
    >
      <button
        className="w-full flex items-center justify-between px-2 py-1.5 text-sm text-left rounded-sm text-popover-foreground hover:bg-accent hover:text-accent-foreground"
        onClick={() => setOpen(!open)}
      >
        <span>{label}</span>
        <span className="text-muted-foreground ml-4 text-xs flex items-center gap-1">
          {shortcut && <span>{shortcut}</span>}
          <span>&#x25B8;</span>
        </span>
      </button>
      {mounted && (
        <div
          data-tutorial-keep-clear
          data-state={closing ? "closed" : "open"}
          className={cn(
            "absolute min-w-[160px] rounded-md border border-border bg-popover p-1 shadow-lg z-[100]",
            closing ? FADE_OUT : FADE_IN
          )}
          style={position}
          onAnimationEnd={(e) => {
            if (closing && isOwnFadeOutEnd(e)) setMounted(false);
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

function ContextMenuSeparator() {
  return <div className="my-1 border-t border-border mx-1" />;
}
