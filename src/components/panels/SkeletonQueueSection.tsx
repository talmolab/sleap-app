/**
 * The Training panel's "Targets to train" list on a project with several
 * targets (layout A): its skeletons, and the drawn boxes as a box-detector row
 * of its own. Tick a row to train it, its place in the training order, its
 * Task and Approach, and up/down buttons to reorder (the order is set at
 * training time, not saved). The box row picks which box categories its
 * detector learns (all by default). A skeleton row can add a Re-ID run (a
 * sub-row trained just before it, whose model then tracks the row's
 * predictions by appearance). Below it, "Settings for [target]" picks
 * whose Model Type & Configs, Data and Hyperparameters the panel shows.
 * While or after a queue runs, each row says how far its run got.
 */

import { ArrowDown, ArrowUp, Check, Circle, Loader2, Minus, X } from "lucide-react";
import { HelpTooltip } from "@/components/panels/PanelSection";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  type TargetQueueEntry,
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
  onCategories,
  onReid,
  reidTracks = true,
  onMove,
  settingsTag,
  onShowSettings,
  startedFrom,
  queue,
  disabled,
  workerFile,
}: {
  /** Every target, in training order. */
  entries: readonly TargetQueueEntry[];
  /** Tags of targets not ticked. */
  unpicked: ReadonlySet<string>;
  onToggle: (tag: string, picked: boolean) => void;
  /** The box row's classes changed (null: all of them). */
  onCategories?: (tag: string, categories: string[] | null) => void;
  /** A skeleton row's Re-ID run turned on or off. */
  onReid?: (tag: string, on: boolean) => void;
  /** Its predictions are tracked after training (a local queue predicting); false: a remote queue. */
  reidTracks?: boolean;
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
        This project has several targets. A labels file on the worker is trained as it is; to
        train each target of this project, send this window&apos;s labels.
      </p>
    );
  }
  const statusOf = (tag: string) => queue?.runs.find((r) => r.tag === tag)?.status ?? null;
  const rowPicked = (e: TargetQueueEntry) => !e.problem && !unpicked.has(e.tag);
  // A Re-ID sub-row trains with its row.
  const isPicked = (e: TargetQueueEntry): boolean =>
    rowPicked(e) && (!e.reidFor || entries.some((r) => r.tag === e.reidFor && rowPicked(r)));
  const picked = entries.filter(isPicked);
  const rows = entries.filter((e) => !e.reidFor);
  const pickedRows = picked.filter((e) => !e.reidFor);
  const shown = entries.find((e) => e.tag === settingsTag) ?? null;
  const hasBoxRow = entries.some((e) => e.kind === "boxes");
  const toggleClass = (e: TargetQueueEntry, c: string, on: boolean) => {
    const current = e.categories ?? e.classes;
    const next = on ? e.classes.filter((x) => x === c || current.includes(x)) : current.filter((x) => x !== c);
    if (next.length === 0) return; // a detector learns at least one class
    onCategories?.(e.tag, next.length === e.classes.length ? null : next);
  };
  return (
    <div className="space-y-1.5" data-testid="skeleton-queue">
      <span className="text-[10px] font-medium text-muted-foreground">
        {hasBoxRow ? "Targets to train" : "Skeletons to train"}
      </span>
      <ul className="space-y-0.5 rounded-md border border-border p-1">
        {entries.map((e) => {
          const status = statusOf(e.tag);
          const on = isPicked(e);
          if (e.reidFor) {
            return (
              <li key={e.tag} className="text-xs pl-9" data-testid={`skeleton-queue-${e.tag}`}>
                <div className="flex items-center gap-1.5">
                  <span className={on ? "text-foreground" : "text-muted-foreground"}>↳ Re-ID</span>
                  <span
                    className="rounded bg-muted px-1 text-[10px] text-muted-foreground"
                    data-testid={`skeleton-queue-type-${e.tag}`}
                    title="Task · Approach"
                  >
                    {e.pipelineLabel}
                  </span>
                  <HelpTooltip
                    text={
                      reidTracks
                        ? "Trains just before its row, on the same labels. After the row's run predicts, its predictions are tracked by appearance with this model (Entire video, All videos or Selected clip only)."
                        : "Trains just before its row, on the same labels. On a worker nothing is predicted after training, so nothing is tracked: run the Re-ID model with sleap-nn afterwards."
                    }
                  />
                  {status && (
                    <span
                      className="ml-auto flex items-center gap-1 text-[10px] text-muted-foreground"
                      data-testid={`skeleton-queue-status-${e.tag}`}
                    >
                      <StatusIcon status={status} />
                      {STATUS_LABEL[status]}
                    </span>
                  )}
                </div>
                {e.problem && <p className="text-[10px] text-yellow-400">{e.problem}</p>}
              </li>
            );
          }
          const i = rows.indexOf(e);
          const position = on ? pickedRows.indexOf(e) + 1 : null;
          const canReid = e.kind === "skeleton" && !!onReid && (e.reid || e.modelType !== "embedding");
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
                  {e.kind === "boxes"
                    ? `${e.userInstances} box${e.userInstances === 1 ? "" : "es"}`
                    : `${e.nodeCount} node${e.nodeCount === 1 ? "" : "s"}`}
                </span>
                <span
                  className="rounded bg-muted px-1 text-[10px] text-muted-foreground"
                  data-testid={`skeleton-queue-type-${e.tag}`}
                  title="Task · Approach"
                >
                  {e.pipelineLabel}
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
                      disabled={disabled || i === rows.length - 1}
                      onClick={() => onMove(e.tag, 1)}
                      aria-label={`Move ${e.name} down`}
                    >
                      <ArrowDown className="h-3 w-3" />
                    </Button>
                  </span>
                )}
              </div>
              {e.kind === "boxes" && e.classes.length > 0 && (
                <div
                  className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-9 text-[10px] text-muted-foreground"
                  data-testid={`skeleton-queue-categories-${e.tag}`}
                >
                  <span className="flex items-center gap-1">
                    Learns
                    <HelpTooltip text="The box categories this detector learns (sleap-nn's fixed categories). Boxes of other categories are left out of its training. All of them by default." />
                  </span>
                  {e.classes.map((c) => {
                    const on = (e.categories ?? e.classes).includes(c);
                    return (
                      <label key={c} className="flex items-center gap-1">
                        <Checkbox
                          className="h-3 w-3"
                          checked={on}
                          disabled={disabled || (on && (e.categories ?? e.classes).length === 1)}
                          onCheckedChange={(v) => toggleClass(e, c, v === true)}
                          aria-label={`Learn ${c}`}
                        />
                        {c}
                      </label>
                    );
                  })}
                </div>
              )}
              {canReid && (
                <div className="flex items-center gap-1 pl-9 text-[10px] text-muted-foreground">
                  <label className="flex items-center gap-1">
                    <Checkbox
                      className="h-3 w-3"
                      checked={!!e.reid}
                      disabled={disabled}
                      onCheckedChange={(v) => onReid?.(e.tag, v === true)}
                      aria-label={`Train a Re-ID model for ${e.name}`}
                      data-testid={`skeleton-queue-reid-${e.tag}`}
                    />
                    Re-ID model
                  </label>
                  <HelpTooltip text="Also train a Re-ID (appearance embedding) model for this target, from its tracked instances. Its own settings are under Settings for. On this computer, this target's predictions are then tracked by appearance with it." />
                </div>
              )}
              {e.problem && <p className="pl-9 text-[10px] text-yellow-400">{e.problem}</p>}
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
            <HelpTooltip text={`Model Type, Data and Hyperparameters below are ${shown ? `${shown.name}'s` : "this target's"}. Where it runs and the labels file are shared. Each target trains on its own labels. On this computer, each run then predicts with its own models, and its predictions replace only that target's; on a worker, predict with the Inference panel afterwards.`} />
          </span>
          <Select value={settingsTag ?? undefined} onValueChange={onShowSettings} disabled={disabled}>
            <SelectTrigger className="h-7 text-xs" data-testid="skeleton-settings-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {picked.map((e) => (
                <SelectItem key={e.tag} value={e.tag}>
                  {e.name} · {e.pipelineLabel}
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
