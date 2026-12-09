import type { PairedWorker } from "@/stores/connectStore";
import { useConnectStore } from "@/stores/connectStore";
import { choiceDialog, type ChoiceRequest } from "@/stores/choiceStore";
import { confirmDialog, type ConfirmRequest } from "@/stores/confirmStore";

/**
 * The confirm dialog for Forget when remote stop is not available (e.g. shared
 * multi-client worker, persistent lab daemon, or offline). Clarifies that the
 * remote worker process stays running on that machine.
 */
export function forgetWorkerConfirm(
  worker: Pick<PairedWorker, "label" | "unpairedAt">,
): ConfirmRequest {
  if (worker.unpairedAt) {
    return {
      title: "Forget worker?",
      message: `Remove ${worker.label} from this app? It already unpaired this device.`,
      confirmLabel: "Forget",
      destructive: true,
    };
  }
  return {
    title: "Forget worker?",
    message:
      `${worker.label} is removed from this app, and this device is unpaired on the worker: ` +
      "to use it again you'll need a new code from 'sleap-connect pair'.\n\n" +
      "The remote worker process and any jobs already on it will keep running.",
    confirmLabel: "Forget worker",
    destructive: true,
  };
}

/**
 * 3-way choice dialog for Forget when `worker.info.lifecycle.remoteStopAllowed === true`,
 * letting the user stop the remote worker and forget it in one step or forget only.
 */
export function forgetWorkerChoice(
  worker: Pick<PairedWorker, "label">,
): ChoiceRequest {
  return {
    title: "Forget worker?",
    message:
      `${worker.label} will be removed from this app and unpaired on the worker.\n\n` +
      `If you choose "Forget only", the worker process on ${worker.label} stays running ` +
      "(to reconnect later you'll need a new code from 'sleap-connect pair').",
    options: [
      { key: "stop-and-forget", label: "Stop worker & forget", primary: true },
      { key: "forget-only", label: "Forget only" },
    ],
    cancelLabel: "Cancel",
  };
}

/**
 * Confirm and execute `worker.shutdown` RPC on a worker that allows remote stop.
 * Resolves `true` if the worker accepted shutdown.
 */
export async function stopWorkerWithConfirm(nodeId: string): Promise<boolean> {
  const { pairedWorkers, stopWorker } = useConnectStore.getState();
  const worker = pairedWorkers.find((w) => w.nodeId === nodeId);
  if (!worker) return false;
  const ok = await confirmDialog({
    title: `Stop ${worker.label}?`,
    message:
      `Shut down the sleap-connect worker process running on ${worker.label}?\n\n` +
      "Any GPU jobs already running will finish cleanly on the machine, and the worker will stop accepting new connections.",
    confirmLabel: "Stop worker",
    destructive: true,
  });
  if (!ok) return false;
  try {
    const res = await stopWorker(nodeId, false);
    const { toast } = await import("@/lib/notify");
    if (res.stopping) {
      toast.success(`Stopping ${worker.label}`, {
        description:
          res.survivingJobs > 0
            ? `${res.survivingJobs} running job(s) will finish cleanly.`
            : undefined,
      });
    }
    return res.stopping;
  } catch (err) {
    const { toast } = await import("@/lib/notify");
    toast.error(`Couldn't stop ${worker.label}`, {
      description: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** Forget after the user confirms (offering "Stop worker & forget" when remote stop is allowed). */
export async function forgetWorkerWithConfirm(nodeId: string): Promise<boolean> {
  const { pairedWorkers, workerInfo, forgetWorker, stopWorker } = useConnectStore.getState();
  const worker = pairedWorkers.find((w) => w.nodeId === nodeId);
  if (!worker) return false;

  const canRemoteStop =
    !worker.unpairedAt && workerInfo[nodeId]?.lifecycle?.remoteStopAllowed === true;

  if (canRemoteStop) {
    const choice = await choiceDialog(forgetWorkerChoice(worker));
    if (!choice) return false;
    if (choice === "stop-and-forget") {
      try {
        await stopWorker(nodeId, false);
      } catch (err) {
        const { toast } = await import("@/lib/notify");
        toast.error(`Couldn't stop ${worker.label} before forgetting`, {
          description: err instanceof Error ? err.message : String(err),
        });
      }
    }
    await forgetWorker(nodeId);
    return true;
  }

  if (!(await confirmDialog(forgetWorkerConfirm(worker)))) return false;
  await forgetWorker(nodeId);
  return true;
}
