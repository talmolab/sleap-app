/**
 * The Training panel's "Skeletons to train" list on a project with several
 * skeletons (layout A): tick a skeleton to train it, its place in the
 * training order, its model type, and up/down buttons to reorder (the order
 * is set at training time, not saved). Below it, "Settings for [skeleton]"
 * picks whose Model Type & Configs, Data and Hyperparameters the panel shows.
 * While or after a queue runs, each row says how far its run got.
 */

import { ArrowDown, ArrowUp, Check, Circle, Loader2, Minus, X } from "lucide-react";
import { HelpTooltip } from "@/components/panels/PanelSection";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  trainingModelTypeLabel,
  type SkeletonQueueEntry,
  type SkeletonQueueRunStatus,
  type SkeletonQueueState,
} from "@/lib/skeletonTrainingQueue";

const STATUS_LABEL: Record<SkeletonQueueRunStatus, string> = {
  pending: "waiting",
  running: "training",
  completed: "trained",
  failed: "failed",
  skipped: "not run",
};

function StatusIcon({ status }: { status: SkeletonQueueRunStatus }) {
  const cls = "h-3 w-3 shrink-0";
  switch (status) {
    case "running":
      return <Loader2 className={`${cls} animate-spin text-blue-400`} />;
    case "completed":
      return <Check className={`${cls} text-green-400`} />;
    case "failed":
      return <X className={`${cls} text-red-400`} />;
    case "skipped":
      return <Minus className={`${cls} text-muted-foreground`} />;
    default:
      return <Circle className={`${cls} text-muted-foreground`} />;
  }
}

export function SkeletonQueueSection({
  entries,
  unpicked,
  onToggle,
  onMove,
  settingsTag,
  onShowSettings,
  startedFrom,
  queue,
  disabled,
  workerFile,
}: {
  /** Every skeleton, in training order. */
  entries: readonly SkeletonQueueEntry[];
  /** Tags of skeletons the user unticked. */
  unpicked: ReadonlySet<string>;
  onToggle: (tag: string, picked: boolean) => void;
  onMove: (tag: string, by: -1 | 1) => void;
  /** The skeleton whose settings the panel shows. */
  settingsTag: string | null;
  onShowSettings: (tag: string) => void;
  /** "Started from mouse's settings": the shown skeleton's settings were copied from it. */
  startedFrom: string | null;
  /** The store's queue (running, or the last one's summary), or null. */
  queue: SkeletonQueueState | null;
  /** A run is going: the list is read-only. */
  disabled: boolean;
  /** Remote training on a worker-side file: that file is trained as before. */
  workerFile: boolean;
}) {
  if (workerFile) {
    return (
      <p className="text-[10px] text-muted-foreground" data-testid="skeleton-queue-worker-file">
        This project has several skeletons. A labels file on the worker is trained as it is; to
        train each skeleton of this project, send this window&apos;s labels.
      </p>
    );
  }
  const statusOf = (tag: string) => queue?.runs.find((r) => r.tag === tag)?.status ?? null;
  const isPicked = (e: SkeletonQueueEntry) => !e.problem && !unpicked.has(e.tag);
  const picked = entries.filter(isPicked);
  const shown = entries.find((e) => e.tag === settingsTag) ?? null;
  return (
    <div className="space-y-1.5" data-testid="skeleton-queue">
      <span className="text-[10px] font-medium text-muted-foreground">Skeletons to train</span>
      <ul className="space-y-0.5 rounded-md border border-border p-1">
        {entries.map((e, i) => {
          const status = statusOf(e.tag);
          const on = isPicked(e);
          const position = on ? picked.indexOf(e) + 1 : null;
          return (
            <li key={e.tag} className="text-xs" data-testid={`skeleton-queue-${e.tag}`}>
              <div className="flex items-center gap-1.5">
                <Checkbox
                  checked={on}
                  disabled={disabled || !!e.problem}
                  onCheckedChange={(v) => onToggle(e.tag, v === true)}
                  aria-label={`Train ${e.name}`}
                />
                <span
                  className="w-3 text-right text-[10px] tabular-nums text-muted-foreground"
                  data-testid={`skeleton-queue-position-${e.tag}`}
                >
                  {position ?? "–"}
                </span>
                <span className={on ? "text-foreground" : "text-muted-foreground"}>{e.name}</span>
                <span className="text-[10px] text-muted-foreground">
                  {e.nodeCount} node{e.nodeCount === 1 ? "" : "s"}
                </span>
                <span
                  className="rounded bg-muted px-1 text-[10px] text-muted-foreground"
                  data-testid={`skeleton-queue-type-${e.tag}`}
                >
                  {trainingModelTypeLabel(e.modelType)}
                </span>
                {status ? (
                  <span
                    className="ml-auto flex items-center gap-1 text-[10px] text-muted-foreground"
                    data-testid={`skeleton-queue-status-${e.tag}`}
                  >
                    <StatusIcon status={status} />
                    {STATUS_LABEL[status]}
                  </span>
                ) : (
                  <span className="ml-auto flex">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-5 w-5"
                      disabled={disabled || i === 0}
                      onClick={() => onMove(e.tag, -1)}
                      aria-label={`Move ${e.name} up`}
                    >
                      <ArrowUp className="h-3 w-3" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-5 w-5"
                      disabled={disabled || i === entries.length - 1}
                      onClick={() => onMove(e.tag, 1)}
                      aria-label={`Move ${e.name} down`}
                    >
                      <ArrowDown className="h-3 w-3" />
                    </Button>
                  </span>
                )}
              </div>
              {e.problem && <p className="pl-9 text-[10px] text-yellow-400">{e.problem}</p>}
              {!e.problem && e.done && on && (
                <p className="pl-9 text-[10px] text-muted-foreground" data-testid={`skeleton-queue-done-${e.tag}`}>
                  Trains on the {e.done.frames} frame{e.done.frames === 1 ? "" : "s"} marked done for it
                  {e.done.labeledNotDone > 0 && (
                    <span className="text-yellow-400">
                      ; {e.done.labeledNotDone} labeled frame{e.done.labeledNotDone === 1 ? " isn't" : "s aren't"} marked done and {e.done.labeledNotDone === 1 ? "is" : "are"} left out
                    </span>
                  )}
                  .
                </p>
              )}
              {!e.problem && e.warning && on && (
                <p className="pl-9 text-[10px] text-yellow-400" data-testid={`skeleton-queue-warning-${e.tag}`}>
                  ⚠ {e.warning}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {picked.length > 0 && (
        <div className="flex items-center gap-1.5">
          <span className="shrink-0 text-[10px] text-muted-foreground flex items-center gap-1">
            Settings for
            <HelpTooltip text={`Model Type, Data and Hyperparameters below are ${shown ? `${shown.name}'s` : "this skeleton's"}. Where it runs and the labels file are shared. Each skeleton trains on its own instances. Inference after training is off: predict with the Inference panel afterwards.`} />
          </span>
          <Select value={settingsTag ?? undefined} onValueChange={onShowSettings} disabled={disabled}>
            <SelectTrigger className="h-7 text-xs" data-testid="skeleton-settings-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {picked.map((e) => (
                <SelectItem key={e.tag} value={e.tag}>
                  {e.name} · {trainingModelTypeLabel(e.modelType)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {shown && startedFrom && (
        <p className="text-[10px] text-muted-foreground" data-testid="skeleton-settings-started-from">
          Started from {startedFrom}&apos;s settings.
        </p>
      )}
    </div>
  );
}
