/**
 * Pre-submit dialog for a "Send open project" remote training run when one or
 * more external (non-embedded) videos aren't found on the worker. TrainingPanel
 * skips this entirely when every video is either visible on the worker or
 * already embedded inside a `.pkg.slp` package.
 *
 * Clearly explains what gets uploaded (labels + newly embedded labeled frames
 * for missing external videos, plus any already-embedded package videos),
 * shows the selected Post-Training Inference Target and what it will cover,
 * and lets the user optionally include suggested frames for missing videos
 * when the target is "Suggested frames".
 */
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  describeVisibilityOutcome,
  postTrainingTargetLabel,
} from "@/components/connect/RemoteDataSummary";
import type { VideoVisibility } from "@/lib/remoteVisibility";
import type { Labels } from "@/types";

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export interface HiddenVideosDialogProps {
  open: boolean;
  /** Closes the dialog without starting training so the user can locate videos in RemoteDataSummary underneath. */
  onClose: () => void;
  labels: Labels;
  visibility: VideoVisibility[];
  inferenceTarget: string;
  workerLabel?: string;
  onTrain: (opts: { embedFramesToPredict: boolean }) => void;
}

export function HiddenVideosDialog({
  open,
  onClose,
  labels,
  visibility,
  inferenceTarget,
  workerLabel = "the worker",
  onTrain,
}: HiddenVideosDialogProps) {
  // Only external videos that aren't visible on the worker need newly embedded
  // frames — embedded `.pkg.slp` videos already carry their pixels inside the package.
  const missingExternal = visibility.filter((v) => !v.visible && !v.embedded);
  const embeddedCount = visibility.filter((v) => v.embedded).length;
  const missingIndices = new Set(missingExternal.map((v) => v.index));

  const labeledCount = (videoIndex: number) =>
    labels.labeledFrames.filter((lf) => lf.video === labels.videos[videoIndex]).length;

  const totalLabeledToEmbed = missingExternal.reduce((sum, v) => sum + labeledCount(v.index), 0);

  const hiddenSuggestionCount = labels.suggestions.filter((s) =>
    missingIndices.has(labels.videos.indexOf(s.video)),
  ).length;
  const canEmbedForPredict = inferenceTarget === "suggestions" && hiddenSuggestionCount > 0;
  const targetLabel = postTrainingTargetLabel(inferenceTarget);

  const train = (embedFramesToPredict: boolean) => {
    onTrain({ embedFramesToPredict });
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>Some videos aren&apos;t on {workerLabel}</DialogTitle>
        </DialogHeader>

        <p className="text-xs text-muted-foreground">
          {embeddedCount > 0 ? (
            <>
              To train on {workerLabel}, SLEAP will upload your labels (.slp), the{" "}
              {embeddedCount} already-embedded package video{embeddedCount === 1 ? "" : "s"}, and{" "}
              <strong>{totalLabeledToEmbed.toLocaleString()}</strong> labeled frame
              {totalLabeledToEmbed === 1 ? "" : "s"} extracted from the missing external video
              {missingExternal.length === 1 ? "" : "s"} below. Full local videos are not uploaded.
            </>
          ) : (
            <>
              To train on {workerLabel}, SLEAP will upload your labels (.slp) with{" "}
              <strong>{totalLabeledToEmbed.toLocaleString()}</strong> labeled frame
              {totalLabeledToEmbed === 1 ? "" : "s"} embedded from the missing video
              {missingExternal.length === 1 ? "" : "s"} below so training has pixels to learn from.
              The full local videos stay on this machine.
            </>
          )}
        </p>

        <div className="space-y-1 max-h-40 overflow-y-auto rounded-md border border-border/60 bg-muted/20 p-2">
          {missingExternal.map((v) => {
            const n = labeledCount(v.index);
            return (
              <div key={v.index} className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-mono">{basename(v.local)}</span>
                <span className="text-muted-foreground shrink-0">
                  {n} labeled frame{n === 1 ? "" : "s"}
                </span>
              </div>
            );
          })}
        </div>

        <div className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 space-y-0.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Post-training inference target</span>
            <span className="font-medium text-foreground">{targetLabel}</span>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {describeVisibilityOutcome(visibility, inferenceTarget, workerLabel)}
          </p>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={() => train(false)}>Upload &amp; Train</Button>
          </div>
          {inferenceTarget === "suggestions" && (
            <Button
              variant="outline"
              className="w-full"
              disabled={!canEmbedForPredict}
              onClick={() => train(true)}
            >
              Also embed {hiddenSuggestionCount.toLocaleString()} suggested frame
              {hiddenSuggestionCount === 1 ? "" : "s"} to predict
            </Button>
          )}
          <Button variant="link" className="h-auto p-0 text-xs justify-start" onClick={onClose}>
            Locate videos on {workerLabel}…
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
