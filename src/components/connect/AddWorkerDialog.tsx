import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useDocsUrl } from "@/lib/docsUrl";
import { PairWorkerForm } from "./PairWorkerForm";
import { DocsLink, remoteComputeDocsUrl } from "./WorkerQuickStart";

/**
 * Add Worker in its own window, so its steps and codes have room to read.
 * Closes itself once a worker pairs.
 */
export function AddWorkerDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const docsUrl = useDocsUrl();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* The old inline panel's width. Centered vertically with auto margins
          (inset-y-0 + my-auto + h-fit), not translateY(-50%): an odd height
          would put text on half pixels, which the WebView draws blurry. */}
      <DialogContent data-testid="add-worker-dialog" className="sm:max-w-md inset-y-0 top-0 my-auto h-fit translate-y-0 max-h-[88vh] overflow-y-auto p-4 gap-3">
        <div className="flex items-center gap-3 pr-8">
          <DialogTitle className="text-sm">Add Worker</DialogTitle>
          <DocsLink href={remoteComputeDocsUrl(docsUrl)} />
        </div>
        <DialogDescription className="sr-only">
          Start a worker on a GPU machine, or pair one that is already running.
        </DialogDescription>
        {open && (
          <PairWorkerForm
            bare
            showCancel
            onCancel={() => onOpenChange(false)}
            onPaired={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
