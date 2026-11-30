import { useAppStore } from "../../stores/appStore";
import {
  resolveQuitConfirm,
  resolveWorkerQuitConfirm,
  type WorkerQuitDecision,
} from "../../lib/quit";

export function QuitConfirmDialog() {
  const open = useAppStore((s) => s.quitConfirmOpen);
  const workerOpen = useAppStore((s) => s.workerQuitConfirmOpen);
  const runningJobs = useAppStore((s) => s.workerQuitRunningJobs);

  const handleResponse = (confirmed: boolean) => {
    useAppStore.getState().set("quitConfirmOpen", false);
    resolveQuitConfirm(confirmed);
  };

  const handleWorkerResponse = (decision: WorkerQuitDecision) => {
    useAppStore.getState().set("workerQuitConfirmOpen", false);
    resolveWorkerQuitConfirm(decision);
  };

  if (!open && !workerOpen) return null;

  return (
    <>
      {open && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50">
          <div className="bg-card border border-border rounded-lg p-6 shadow-lg max-w-sm mx-4">
            <h3 className="text-sm font-semibold mb-2">Unsaved Changes</h3>
            <p className="text-sm text-muted-foreground mb-4">
              You have unsaved changes that will be lost. Discard them and continue?
            </p>
            <div className="flex justify-end gap-2">
              <button
                className="px-3 py-1.5 text-xs rounded bg-secondary text-secondary-foreground hover:bg-secondary/80"
                onClick={() => handleResponse(false)}
              >
                Cancel
              </button>
              <button
                className="px-3 py-1.5 text-xs rounded bg-destructive text-destructive-foreground hover:bg-destructive/80"
                onClick={() => handleResponse(true)}
              >
                Discard Changes
              </button>
            </div>
          </div>
        </div>
      )}

      {workerOpen && (
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50"
          data-testid="worker-quit-confirm-dialog"
        >
          <div className="bg-card border border-border rounded-lg p-6 shadow-lg max-w-md mx-4">
            <h3 className="text-sm font-semibold mb-2">
              Remote GPU Job{runningJobs === 1 ? "" : "s"} Running
            </h3>
            <p className="text-sm text-muted-foreground mb-4">
              This computer is currently running{" "}
              <strong className="text-foreground">
                {runningJobs} remote GPU job{runningJobs === 1 ? "" : "s"}
              </strong>{" "}
              for SLEAP Connect. Stopping the worker closes network access immediately; you can
              either let the active GPU job finish on its own or cancel it now.
            </p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                className="w-full px-3 py-2 text-xs font-medium rounded bg-primary text-primary-foreground hover:bg-primary/90 text-left"
                onClick={() => handleWorkerResponse("stop-let-finish")}
              >
                Stop serving &amp; let GPU job finish
              </button>
              <button
                type="button"
                className="w-full px-3 py-2 text-xs font-medium rounded bg-destructive text-destructive-foreground hover:bg-destructive/90 text-left"
                onClick={() => handleWorkerResponse("cancel-and-quit")}
              >
                Cancel job &amp; quit
              </button>
              <button
                type="button"
                className="w-full px-3 py-2 text-xs rounded bg-secondary text-secondary-foreground hover:bg-secondary/80 text-left"
                onClick={() => handleWorkerResponse("stay-open")}
              >
                Stay open
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
