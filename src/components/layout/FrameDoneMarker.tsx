/**
 * Status-bar "Done for: mouse ✓ pellet ☐" for a project with several targets
 * (skeletons and box categories, doneFrames.ts). Each chip marks the frame on
 * screen done (or not) for that target: every one of it on the frame is
 * labeled, and none means it isn't there. A model of that target trains only
 * on frames done for it, once any frame is marked. Renders nothing for a
 * project with a single target, so nothing changes there.
 */
import { useMemo } from "react";
import { Check, ChevronDown, Square } from "lucide-react";
import { Separator } from "@/components/ui/separator";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAppStore } from "@/stores/appStore";
import { isDoneFor, targetKey, type DoneTarget } from "@/lib/doneFrames";
import { currentDoneTarget, doneTargetLabel, projectTargetsAt, toggleFrameDone } from "@/lib/frameDoneUi";
import { useShortcut } from "@/lib/shortcutPrefs";
import { formatShortcut } from "@/lib/formatShortcut";
import { cn } from "@/lib/utils";

/** Targets shown inline; more go in a popover. */
const INLINE_MAX = 3;

export function FrameDoneMarker() {
  const labels = useAppStore((s) => s.labels);
  const editSeq = useAppStore((s) => s.editSeq);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  // The frame's metadata object is replaced on every mark, so this re-renders.
  const frameMeta = useAppStore((s) => s.labeledFrame?.metadata);
  const skeleton = useAppStore((s) => s.skeleton);
  const bboxDrawMode = useAppStore((s) => s.bboxDrawMode);
  const defaultBboxCategory = useAppStore((s) => s.defaultBboxCategory);
  const markKey = formatShortcut(useShortcut("mark done"));

  const targets = useMemo(() => projectTargetsAt(labels, editSeq), [labels, editSeq]);
  const current = useMemo(
    () => currentDoneTarget({ labels, editSeq, skeleton, bboxDrawMode, defaultBboxCategory }),
    [labels, editSeq, skeleton, bboxDrawMode, defaultBboxCategory],
  );
  if (targets.length < 2) return null;
  void frameMeta;

  const chip = (t: DoneTarget) => {
    const done = isDoneFor(labeledFrame, t);
    const isCurrent = current !== null && targetKey(current) === targetKey(t);
    const label = doneTargetLabel(t);
    return (
      <button
        key={targetKey(t)}
        type="button"
        aria-pressed={done}
        data-testid={`frame-done-${targetKey(t)}`}
        title={
          `${done ? "Done" : "Not done"} for ${label}. Click to ${done ? "unmark" : "mark"} this frame` +
          (isCurrent && markKey ? ` (${markKey} marks the current target)` : "") +
          "."
        }
        onClick={() => void toggleFrameDone(t)}
        className={cn(
          "flex items-center gap-0.5 rounded-sm px-1 hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          done ? "text-green-500" : "text-muted-foreground",
          isCurrent && "underline decoration-dotted underline-offset-2",
        )}
      >
        {done ? <Check className="size-3 shrink-0" /> : <Square className="size-3 shrink-0" />}
        <span className={cn("max-w-28 truncate", done && "text-foreground")}>{label}</span>
      </button>
    );
  };
  // A few targets fit inline; more would push the bar's other items off:
  // then the current target's chip, and the rest in a popover.
  const inline = targets.length <= INLINE_MAX ? targets : current ? [current] : [];
  const doneCount = targets.filter((t) => isDoneFor(labeledFrame, t)).length;

  return (
    <>
      <Separator orientation="vertical" className="h-3.5" />
      <span className="flex items-center gap-1 whitespace-nowrap" data-testid="frame-done-marker">
        <span title="Targets this frame is complete for. A model of a target trains only on frames done for it, once any frame is marked.">
          Done for:
        </span>
        {inline.map(chip)}
        {targets.length > INLINE_MAX && (
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                data-testid="frame-done-more"
                title="All targets of this frame"
                className="flex items-center gap-0.5 rounded-sm px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {doneCount}/{targets.length} done
                <ChevronDown className="size-3" />
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" className="w-auto min-w-40 p-1 text-xs">
              <div className="flex flex-col items-stretch">{targets.map(chip)}</div>
            </PopoverContent>
          </Popover>
        )}
      </span>
    </>
  );
}
