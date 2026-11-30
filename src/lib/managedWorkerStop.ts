/**
 * The one way a user-initiated action stops "Share This Computer".
 *
 * Every path that stops the desktop-managed worker on the user's behalf — the
 * Share toggle, the Stop button, "Restart" after changing settings, the tray's
 * Stop Serving and Stop Serving & Quit, quitting or closing the last window,
 * and installing an update — first calls {@link decideBeforeStoppingWorker}.
 * It refreshes the worker status and, when the worker is running a remote job,
 * asks the user whether to let the job finish, cancel it, or keep sharing.
 *
 * Paths where nobody can be asked (macOS Dock ▸ Quit or logout, which skip the
 * app's quit flow entirely; OS shutdown; a crash) are handled in Rust and take
 * the safe choice: stop serving and leave running jobs alone.
 */
import { useAppStore } from "@/stores/appStore";
import {
  isManagedWorkerActive,
  useManagedWorkerStore,
  type ManagedWorkerStatus,
} from "@/stores/managedWorkerStore";

/** What the user is doing when the prompt appears (it changes the wording). */
export type WorkerStopContext = "stop" | "restart" | "quit" | "update";

/** The user's answer: stop and leave the job running, stop and cancel it, or don't stop. */
export type WorkerStopDecision = "let-finish" | "cancel-jobs" | "keep";

export interface WorkerStopPromptRequest {
  runningJobs: number;
  context: WorkerStopContext;
  /** False on Windows (not verified that jobs outlive a worker stop there). */
  canLetFinish: boolean;
  /** The last status check failed, so the job count may be stale. */
  jobsUncertain: boolean;
}

export type WorkerStopPrompt = (req: WorkerStopPromptRequest) => Promise<WorkerStopDecision>;

let pendingResolve: ((decision: WorkerStopDecision) => void) | null = null;

/** Resolve the open running-job prompt. Called by `QuitConfirmDialog`. */
export function resolveWorkerStopConfirm(decision: WorkerStopDecision): void {
  useAppStore.getState().set("workerStopConfirmOpen", false);
  if (pendingResolve) {
    const resolve = pendingResolve;
    pendingResolve = null;
    resolve(decision);
  }
}

/** Show the running-job prompt (`QuitConfirmDialog`) and wait for the answer. */
export const showWorkerStopPrompt: WorkerStopPrompt = (req) => {
  // A second request while one is open answers the first with "keep".
  if (pendingResolve) resolveWorkerStopConfirm("keep");
  const store = useAppStore.getState();
  store.set("workerStopRunningJobs", req.runningJobs);
  store.set("workerStopContext", req.context);
  store.set("workerStopCanLetFinish", req.canLetFinish);
  store.set("workerStopJobsUncertain", req.jobsUncertain);
  store.set("workerStopConfirmOpen", true);
  return new Promise<WorkerStopDecision>((resolve) => {
    pendingResolve = resolve;
  });
};

export interface StopPlan {
  /** False when the user chose to keep sharing (do nothing). */
  proceed: boolean;
  /** Cancel the worker's running jobs as it stops. */
  cancelJobs: boolean;
  /** Whether a managed worker was active at all (nothing to stop otherwise). */
  active: boolean;
}

/**
 * Decide, with the user when needed, how to stop the managed worker. Pure
 * apart from the injected `prompt`, so the quit flow can reuse it with its own
 * prompt hook.
 */
export async function planWorkerStop(
  status: ManagedWorkerStatus | null | undefined,
  context: WorkerStopContext,
  prompt: WorkerStopPrompt = showWorkerStopPrompt,
): Promise<StopPlan> {
  if (!isManagedWorkerActive(status) || !status) {
    return { proceed: true, cancelJobs: false, active: false };
  }
  const runningJobs = status.running_jobs ?? 0;
  const jobsUncertain = Boolean(status.status_error);
  if (runningJobs <= 0 && !jobsUncertain) {
    return { proceed: true, cancelJobs: false, active: true };
  }
  const canLetFinish = status.let_jobs_finish_supported !== false;
  const decision = await prompt({ runningJobs, context, canLetFinish, jobsUncertain });
  if (decision === "keep") return { proceed: false, cancelJobs: false, active: true };
  // "let-finish" is never offered when unsupported; treat a stray one as cancel
  // so the outcome matches what that platform's prompt said would happen.
  const cancelJobs = decision === "cancel-jobs" || !canLetFinish;
  return { proceed: true, cancelJobs, active: true };
}

/** Refresh the status, then {@link planWorkerStop}. */
export async function decideBeforeStoppingWorker(
  context: WorkerStopContext,
  prompt?: WorkerStopPrompt,
): Promise<StopPlan> {
  const store = useManagedWorkerStore.getState();
  const status = isManagedWorkerActive(store.status) ? await store.refresh() : store.status;
  return planWorkerStop(status, context, prompt);
}

/**
 * Stop sharing on the user's behalf (toggle, Stop button, tray Stop Serving).
 * Returns false when the user chose to keep sharing or the stop failed.
 */
export async function requestStopServing(
  context: "stop" | "restart" = "stop",
  prompt?: WorkerStopPrompt,
): Promise<boolean> {
  const plan = await decideBeforeStoppingWorker(context, prompt);
  if (!plan.proceed) return false;
  if (plan.active) {
    return useManagedWorkerStore.getState().stop({ cancelJobs: plan.cancelJobs });
  }
  return true;
}

/** "Restart" after changing scope or folders: stop (asking first), then start. */
export async function requestRestartSharing(prompt?: WorkerStopPrompt): Promise<boolean> {
  if (!(await requestStopServing("restart", prompt))) return false;
  return useManagedWorkerStore.getState().start();
}

/**
 * Before something that restarts the app (installing an update): ask about
 * running jobs and stop sharing. False = the user chose to keep sharing, so
 * don't restart.
 */
export async function stopServingBeforeAppRestart(prompt?: WorkerStopPrompt): Promise<boolean> {
  const plan = await decideBeforeStoppingWorker("update", prompt);
  if (!plan.proceed) return false;
  if (plan.active) {
    return useManagedWorkerStore.getState().stop({ cancelJobs: plan.cancelJobs });
  }
  return true;
}
