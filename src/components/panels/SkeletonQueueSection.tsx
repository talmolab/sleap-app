/**
 * The Training panel's skeleton list on a project with several skeletons:
 * which skeletons Start trains (one run each, in this order), why a skeleton
 * can't train with the chosen model type, and — while or after a queue runs —
 * how far each skeleton's run got.
 */

import { Check, Circle, Loader2, Minus, X } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import type {
  SkeletonQueueEntry,
  SkeletonQueueRunStatus,
  SkeletonQueueState,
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
  queue,
  disabled,
  workerFile,
}: {
  entries: readonly SkeletonQueueEntry[];
  /** Tags of skeletons the user unticked. */
  unpicked: ReadonlySet<string>;
  onToggle: (tag: string, picked: boolean) => void;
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
  return (
    <div className="space-y-1" data-testid="skeleton-queue">
      <span className="text-[10px] text-muted-foreground">
        Skeletons — one training run each, in this order
      </span>
      <ul className="space-y-0.5">
        {entries.map((e) => {
          const status = statusOf(e.tag);
          const picked = !e.problem && !unpicked.has(e.tag);
          return (
            <li key={e.tag} className="text-xs" data-testid={`skeleton-queue-${e.tag}`}>
              <label className="flex items-center gap-1.5">
                <Checkbox
                  checked={picked}
                  disabled={disabled || !!e.problem}
                  onCheckedChange={(v) => onToggle(e.tag, v === true)}
                  aria-label={`Train ${e.name}`}
                />
                <span className="text-foreground">{e.name}</span>
                <span className="text-[10px] text-muted-foreground">
                  {e.userInstances} instance{e.userInstances === 1 ? "" : "s"} · {e.userFrames} frame
                  {e.userFrames === 1 ? "" : "s"}
                </span>
                {status && (
                  <span
                    className="ml-auto flex items-center gap-1 text-[10px] text-muted-foreground"
                    data-testid={`skeleton-queue-status-${e.tag}`}
                  >
                    <StatusIcon status={status} />
                    {STATUS_LABEL[status]}
                  </span>
                )}
              </label>
              {e.problem && <p className="pl-5 text-[10px] text-yellow-400">{e.problem}</p>}
            </li>
          );
        })}
      </ul>
      <p className="text-[10px] text-muted-foreground">
        Each run trains on that skeleton&apos;s instances only; its models are named after it. An
        anchor node a skeleton doesn&apos;t have falls back to the instance&apos;s center.
        Inference after training is off: predict with the Inference panel afterwards, which runs
        each skeleton&apos;s model.
      </p>
    </div>
  );
}
