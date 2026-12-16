/**
 * Stop Early during a skeleton queue, when the model going is its skeleton's
 * last one and another skeleton is queued: Stop Early always stops this model
 * gracefully (best checkpoint kept, evaluated); this asks whether the queue
 * goes on to the next skeleton. Closing the dialog stops nothing.
 */

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export function StopEarlyQueueDialog({
  open,
  skeleton,
  nextSkeleton,
  onContinue,
  onStopQueue,
  onClose,
}: {
  open: boolean;
  /** The skeleton training now. */
  skeleton: string;
  nextSkeleton: string;
  onContinue: () => void;
  onStopQueue: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="stop-early-queue-dialog">
        <DialogHeader>
          <DialogTitle>Stop Early</DialogTitle>
          <DialogDescription>
            This is {skeleton}&apos;s last model. It stops now and keeps its best checkpoint. Then:
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" data-testid="stop-early-stop-queue" onClick={onStopQueue}>
            Stop the queue
          </Button>
          <Button size="sm" data-testid="stop-early-continue" onClick={onContinue}>
            Continue to {nextSkeleton}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
