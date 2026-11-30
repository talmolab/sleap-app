import { useAppStore } from "../../stores/appStore";
import { resolveQuitConfirm } from "../../lib/quit";
import {
  resolveWorkerStopConfirm,
  type WorkerStopContext,
  type WorkerStopDecision,
} from "../../lib/managedWorkerStop";

/** Wording for the running-remote-job prompt, per action. */
export function workerStopCopy(
  context: WorkerStopContext,
  runningJobs: number,
  canLetFinish: boolean,
  jobsUncertain: boolean,
): { title: string; body: string; letFinish: string; cancel: string; keep: string } {
  const plural = runningJobs === 1 ? "" : "s";
  const jobs =
    runningJobs > 0
      ? `${runningJobs} job${plural}`
      : "a job";
  const running =
    context === "other"
      ? jobsUncertain
        ? `That worker may be running ${jobs} (SLEAP couldn't check just now).`
        : `That worker is running ${jobs}.`
      : jobsUncertain
        ? `This computer may be running ${jobs} for SLEAP Connect (SLEAP couldn't check just now).`
        : `This computer is running ${jobs} for SLEAP Connect.`;
  const action = {
    stop: "Stopping sharing closes this computer to your paired devices.",
    restart: "Restarting sharing stops the worker first.",
    quit: "Quitting SLEAP stops sharing this computer.",
    update: "Installing the update restarts SLEAP, which stops sharing this computer.",
    other: "Stopping it closes it to the devices paired with it.",
  }[context];
  const windowsNote = canLetFinish
    ? ""
    : " On this computer SLEAP can't keep a job running once its worker stops, so stopping cancels it.";
  const verb = { stop: "stop", restart: "restart", quit: "quit", update: "update", other: "stop" }[
    context
  ];
  return {
    title: jobsUncertain && runningJobs === 0 ? "A remote job may be running" : `Remote job${plural} running`,
    body: `${running} ${action}${windowsNote}`,
    letFinish: context === "quit" ? "Quit, let the job finish" : `Stop sharing, let the job finish`,
    cancel: `Cancel the job and ${verb}`,
    keep: {
      stop: "Keep sharing",
      restart: "Don't restart",
      quit: "Stay open",
      update: "Not now",
      other: "Keep it running",
    }[context],
  };
}

export function QuitConfirmDialog() {
  const open = useAppStore((s) => s.quitConfirmOpen);
  const workerOpen = useAppStore((s) => s.workerStopConfirmOpen);
  const runningJobs = useAppStore((s) => s.workerStopRunningJobs);
  const context = useAppStore((s) => s.workerStopContext);
  const canLetFinish = useAppStore((s) => s.workerStopCanLetFinish);
  const jobsUncertain = useAppStore((s) => s.workerStopJobsUncertain);

  const handleResponse = (confirmed: boolean) => {
    useAppStore.getState().set("quitConfirmOpen", false);
    resolveQuitConfirm(confirmed);
  };

  const handleWorkerResponse = (decision: WorkerStopDecision) => {
    resolveWorkerStopConfirm(decision);
  };

  if (!open && !workerOpen) return null;
  const copy = workerStopCopy(context, runningJobs, canLetFinish, jobsUncertain);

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
          data-testid="worker-stop-confirm-dialog"
          role="dialog"
          aria-label={copy.title}
        >
          <div className="bg-card border border-border rounded-lg p-6 shadow-lg max-w-md mx-4">
            <h3 className="text-sm font-semibold mb-2">{copy.title}</h3>
            <p className="text-sm text-muted-foreground mb-4">{copy.body}</p>
            <div className="flex flex-col gap-2">
              {canLetFinish && (
                <button
                  type="button"
                  className="w-full px-3 py-2 text-xs font-medium rounded bg-primary text-primary-foreground hover:bg-primary/90 text-left"
                  onClick={() => handleWorkerResponse("let-finish")}
                >
                  {copy.letFinish}
                </button>
              )}
              <button
                type="button"
                className="w-full px-3 py-2 text-xs font-medium rounded bg-destructive text-destructive-foreground hover:bg-destructive/90 text-left"
                onClick={() => handleWorkerResponse("cancel-jobs")}
              >
                {copy.cancel}
              </button>
              <button
                type="button"
                className="w-full px-3 py-2 text-xs rounded bg-secondary text-secondary-foreground hover:bg-secondary/80 text-left"
                onClick={() => handleWorkerResponse("keep")}
              >
                {copy.keep}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
