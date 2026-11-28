/**
 * Compact download progress bar shown while a remote worker is streaming a
 * `labels_url` dataset (e.g. from `slp.sh`) into its local cache before
 * `sleap-nn train` begins.
 */
import { CheckCircle2, Download, Loader2 } from "lucide-react";
import type { RemoteDownloadProgress } from "@/lib/remoteDownloadProgress";

export interface DownloadProgressBarProps {
  progress: RemoteDownloadProgress;
}

export function DownloadProgressBar({ progress }: DownloadProgressBarProps) {
  const isComplete = progress.phase === "done" || progress.phase === "cached";
  const pct = progress.percent;

  const title =
    progress.phase === "cached"
      ? "Using cached dataset on worker"
      : progress.phase === "done"
        ? "Dataset downloaded — starting training…"
        : progress.source
          ? `Downloading ${progress.source} to worker`
          : "Downloading dataset to worker";

  const detail =
    progress.phase === "downloading"
      ? progress.downloadedLabel && progress.totalLabel && pct != null
        ? `${progress.downloadedLabel} / ${progress.totalLabel} (${pct}%)`
        : progress.downloadedLabel
          ? progress.downloadedLabel
          : "Connecting…"
      : progress.totalLabel ?? "";

  return (
    <div
      className="rounded border border-border/70 bg-background/60 px-2 py-1.5 space-y-1 text-[10px]"
      data-testid="remote-download-progress"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 min-w-0 font-medium text-foreground">
          {isComplete ? (
            <CheckCircle2 className="h-3 w-3 text-green-500 shrink-0" />
          ) : pct == null ? (
            <Loader2 className="h-3 w-3 animate-spin text-primary shrink-0" />
          ) : (
            <Download className="h-3 w-3 text-primary shrink-0" />
          )}
          <span className="truncate" title={title}>
            {title}
          </span>
        </span>
        {detail && <span className="text-muted-foreground tabular-nums shrink-0">{detail}</span>}
      </div>

      <div
        role="progressbar"
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? undefined}
        className="h-1.5 w-full rounded-full bg-secondary overflow-hidden"
      >
        {pct != null ? (
          <div
            className={`h-full transition-all duration-300 ${
              isComplete ? "bg-green-500" : "bg-primary"
            }`}
            style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
          />
        ) : (
          <div className="h-full w-1/3 rounded-full bg-primary/70 animate-pulse" />
        )}
      </div>
    </div>
  );
}
