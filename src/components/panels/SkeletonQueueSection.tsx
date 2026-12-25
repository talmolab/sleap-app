/**
 * The Training panel's "Skeletons to train" list on a project with several
 * skeletons (layout A): tick a skeleton to train it, its place in the
 * training order, its model type, and up/down buttons to reorder (the order
 * is set at training time, not saved). Below it, "Settings for [skeleton]"
 * picks whose Model Type & Configs, Data and Hyperparameters the panel shows.
 * While or after a queue runs, each row says how far its run got. A project
 * with many skeletons (4+) also gets a search box and Select all / Select
 * none (acting on the skeletons the search shows), and "Settings for" becomes
 * a searchable picker.
 */

import { useState } from "react";
import { ArrowDown, ArrowUp, Check, Circle, Loader2, Minus, Search, X } from "lucide-react";
import { HelpTooltip } from "@/components/panels/PanelSection";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { SearchablePicker, filterPickerItems, usesPicker } from "@/components/common/SearchablePicker";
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

const entryLabel = (e: SkeletonQueueEntry) => e.name;
/** A skeleton is also found by its model type ("centroid", "top-down"...). */
const entryKeywords = (e: SkeletonQueueEntry) => [trainingModelTypeLabel(e.modelType)];

export function SkeletonQueueSection({
  entries,
  unpicked,
  onToggle,
  onSetPicked,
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
  /** Tick (or untick) several skeletons at once: Select all / Select none. */
  onSetPicked: (tags: string[], picked: boolean) => void;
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
  const [query, setQuery] = useState("");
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
  // Many skeletons: a search box, and Select all / none for what it shows.
  const many = usesPicker(entries.length);
  const filtering = many && query.trim() !== "";
  const visible = many ? filterPickerItems(entries, query, entryLabel, entryKeywords) : entries;
  const selectable = visible.filter((e) => !e.problem);
  return (
    <div className="space-y-1.5" data-testid="skeleton-queue">
      <span className="text-[10px] font-medium text-muted-foreground">Skeletons to train</span>
      {many && (
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
              placeholder={`Search ${entries.length} skeletons…`}
              aria-label="Search skeletons"
              className="h-7 pl-6 text-xs"
              data-testid="skeleton-queue-search"
            />
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-1.5 text-[10px]"
            disabled={disabled || selectable.length === 0}
            onClick={() => onSetPicked(selectable.map((e) => e.tag), true)}
            title={filtering ? "Tick every skeleton the search shows" : "Tick every skeleton"}
            data-testid="skeleton-queue-select-all"
          >
            Select all
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-1.5 text-[10px]"
            disabled={disabled || selectable.length === 0}
            onClick={() => onSetPicked(selectable.map((e) => e.tag), false)}
            title={filtering ? "Untick every skeleton the search shows" : "Untick every skeleton"}
            data-testid="skeleton-queue-select-none"
          >
            Select none
          </Button>
        </div>
      )}
      <ul className={`space-y-0.5 rounded-md border border-border p-1${many ? " max-h-64 overflow-y-auto" : ""}`}>
        {filtering && visible.length === 0 && (
          <li className="px-1 py-1 text-[10px] text-muted-foreground" data-testid="skeleton-queue-no-match">
            No skeleton matches &ldquo;{query.trim()}&rdquo;.
          </li>
        )}
        {visible.map((e) => {
          const i = entries.indexOf(e);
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
                      disabled={disabled || filtering || i === 0}
                      title={filtering ? "Clear the search to reorder" : undefined}
                      onClick={() => onMove(e.tag, -1)}
                      aria-label={`Move ${e.name} up`}
                    >
                      <ArrowUp className="h-3 w-3" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-5 w-5"
                      disabled={disabled || filtering || i === entries.length - 1}
                      title={filtering ? "Clear the search to reorder" : undefined}
                      onClick={() => onMove(e.tag, 1)}
                      aria-label={`Move ${e.name} down`}
                    >
                      <ArrowDown className="h-3 w-3" />
                    </Button>
                  </span>
                )}
              </div>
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
            <HelpTooltip text={`Model Type, Data and Hyperparameters below are ${shown ? `${shown.name}'s` : "this skeleton's"}. Where it runs and the labels file are shared. Each skeleton trains on its own instances. Inference after training is off: predict with the Inference panel afterwards.`} />
          </span>
          {usesPicker(picked.length) ? (
            <SearchablePicker
              items={picked}
              getValue={(e) => e.tag}
              getLabel={entryLabel}
              getKeywords={entryKeywords}
              value={settingsTag}
              onValueChange={onShowSettings}
              renderItem={(e) => (
                <span className="truncate">
                  {e.name} · {trainingModelTypeLabel(e.modelType)}
                </span>
              )}
              placeholder="Pick a skeleton"
              searchPlaceholder="Search skeletons…"
              emptyText="No skeleton matches."
              ariaLabel="Settings for skeleton"
              disabled={disabled}
              className="flex-1"
              testId="skeleton-settings-picker"
            />
          ) : (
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
          )}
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
