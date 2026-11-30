/**
 * Connect window §4b.6 — JobViewerDialog: a per-job replay + live viewer for
 * ANY job on a paired worker (not just one this app window submitted),
 * independent of the Training panel. Reuses the existing Training Monitor's
 * `LossPlot` for the Monitor view and `LogTerminalDialog`'s terminal styling
 * (embedded rather than nested — it's its own top-level `Dialog`, which
 * can't render inline inside another) for the Logs view.
 */
import { useMemo, useRef, useState } from "react";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LossPlot } from "@/components/monitors/LossPlot";
import { DownloadProgressBar } from "@/components/connect/DownloadProgressBar";
import { isErrorLine, logLineClassName } from "@/lib/processLog";
import type { JobStreamStatus } from "@/lib/jobStream";
import { toast } from "@/lib/notify";
import { useJobStream } from "@/hooks/useJobStream";
import { useConnectStore } from "@/stores/connectStore";
import { confirmDialog } from "@/stores/confirmStore";
import { CANCEL_BUTTON_CLASS, STOP_EARLY_BUTTON_CLASS, endJobConfirm } from "./endJobConfirm";
import { badgeClassName, workerExposureBadge } from "./workerBadges";
import { isSettledRelayedConnection } from "@/lib/protocolV1/relayGuard";
import type { TrainingStatus } from "@/stores/trainingStore";

export interface JobViewerDialogProps {
  workerId: string;
  jobId: string;
  label: string;
  initialView: "monitor" | "logs";
  /** An inference ("track") job has no loss curve: only its logs are shown. */
  kind?: "train" | "track";
  /** Whether Stop Early / Cancel are offered — false for another project's job, which is view-only. */
  canStop: boolean;
  onClose: () => void;
}

/** Maps the job stream's worker-facing status onto LossPlot's TrainingStatus vocabulary. */
function toTrainingStatus(status: JobStreamStatus): TrainingStatus {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "error";
    case "canceled":
      return "stopped";
    default:
      return "idle";
  }
}

export function JobViewerDialog({
  workerId,
  jobId,
  label,
  initialView,
  kind,
  canStop,
  onClose,
}: JobViewerDialogProps) {
  const showMonitor = kind !== "track";
  const [view, setView] = useState<"monitor" | "logs">(showMonitor ? initialView : "logs");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [wrap, setWrap] = useState(true);
  const cancelJobOn = useConnectStore((s) => s.cancelJobOn);
  const workerConn = useConnectStore((s) => s.connections?.[workerId]);
  const workerPath = useConnectStore((s) => s.connectionPaths?.[workerId]);
  const workerInfo = useConnectStore((s) => s.workerInfo?.[workerId]);
  const exposure =
    workerConn?.status === "connected"
      ? workerExposureBadge(workerInfo, workerConn.route, workerPath)
      : null;
  const isRelayed = isSettledRelayedConnection(workerConn?.route, workerPath);
  const preRef = useRef<HTMLPreElement>(null);

  const stream = useJobStream(workerId, jobId, label);

  const lines = useMemo(
    () => (errorsOnly ? stream.log.filter(isErrorLine) : stream.log),
    [stream.log, errorsOnly],
  );

  const handleEnd = async (mode: "cancel" | "stop") => {
    const ok = await confirmDialog(endJobConfirm(label, mode, false));
    if (!ok) return;
    try {
      await cancelJobOn(workerId, jobId, mode);
    } catch (err) {
      toast.error(mode === "stop" ? "Failed to stop training early" : "Failed to cancel job", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle className="text-sm flex items-center justify-between gap-2 pr-6">
            <span className="truncate">{label}</span>
            <span className="flex items-center gap-1.5 shrink-0">
              {exposure && (
                <span
                  title={exposure.title}
                  className={`rounded px-1.5 py-0.25 text-[9px] font-normal ${badgeClassName(exposure.tone)}`}
                >
                  {exposure.label}
                </span>
              )}
              <span className="text-[10px] font-normal text-muted-foreground capitalize">
                {stream.status}
              </span>
            </span>
          </DialogTitle>
          <DialogDescription className="text-[10px]">
            {showMonitor
              ? "Replayed from the worker's history; per-epoch timing for earlier epochs isn't available."
              : "Replayed from the worker's history."}
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-1.5">
          {showMonitor && (
            <>
              <Button
                size="xs"
                variant={view === "monitor" ? "default" : "outline"}
                className="h-6 text-[10px]"
                onClick={() => setView("monitor")}
              >
                Monitor
              </Button>
              <Button
                size="xs"
                variant={view === "logs" ? "default" : "outline"}
                className="h-6 text-[10px]"
                onClick={() => setView("logs")}
              >
                Logs
              </Button>
            </>
          )}
          {canStop && stream.status === "running" && (
            <div className="ml-auto flex gap-1">
              {kind !== "track" && (
                <Button
                  size="xs"
                  variant="outline"
                  className={STOP_EARLY_BUTTON_CLASS}
                  onClick={() => handleEnd("stop")}
                >
                  Stop Early
                </Button>
              )}
              <Button
                size="xs"
                variant="outline"
                className={CANCEL_BUTTON_CLASS}
                onClick={() => handleEnd("cancel")}
              >
                Cancel
              </Button>
            </div>
          )}
        </div>

        {isRelayed && (
          <div className="rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200">
            Connected via relay — logs and metrics stream normally, while bulk result downloads over
            5 MB prompt for a faster path (SLEAP Share, worker files, or SSH tunnel).
          </div>
        )}

        {stream.detail && (stream.status === "failed" || stream.status === "canceled") && (
          <p className="text-[11px] text-red-400">{stream.detail}</p>
        )}

        {stream.download && <DownloadProgressBar progress={stream.download} />}

        {view === "monitor" ? (
          <LossPlot
            model={stream.model}
            startedAt={null}
            status={toTrainingStatus(stream.status)}
            height={200}
          />
        ) : (
          <>
            <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => navigator.clipboard.writeText(lines.join("\n"))}
              >
                <Copy className="h-3.5 w-3.5 mr-1" /> Copy
              </Button>
              <label className="flex items-center gap-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={errorsOnly}
                  onChange={(e) => setErrorsOnly(e.target.checked)}
                />
                Errors only
              </label>
              <label className="flex items-center gap-1 cursor-pointer">
                <input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} />
                Wrap
              </label>
            </div>
            <pre
              ref={preRef}
              className={`h-[40vh] overflow-auto rounded border bg-muted p-2 text-[11px] font-mono ${
                wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
              }`}
            >
              {lines.length === 0 ? (
                <span className="text-muted-foreground">
                  {errorsOnly ? "No error lines." : "No log output."}
                </span>
              ) : (
                lines.map((line, i) => (
                  <div key={i} className={logLineClassName(line)}>
                    {line}
                  </div>
                ))
              )}
            </pre>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
