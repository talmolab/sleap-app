/**
 * Which backend the SAM queue uses: sleap-nn on this computer (desktop, the
 * default; SAM3's no-sign-in ONNX files, one process per batch) or the in-app
 * WebGPU worker (always in the browser; on desktop when chosen). Kept in step
 * with the `samBackendChoice` setting by {@link useSamBackendSync}, mounted once
 * in the app shell.
 */
import { useEffect } from "react";
import { isTauri } from "@/platform";
import { useAppStore } from "@/stores/appStore";
import { useInferenceStore } from "@/stores/inferenceStore";
import { useTrainingStore } from "@/stores/trainingStore";
import { resetSamQueue, setSamBackend, webGpuSamBackend, type SamBackend } from "./samQueue";
import { desktopSleapNnSamDeps, setSamSleapNnBusyCheck, sleapNnSamBackend } from "./sleapNnSamBackend";

/** Whether SAM runs through sleap-nn here (desktop, and chosen). */
export function samUsesSleapNn(choice = useAppStore.getState().samBackendChoice): boolean {
  return isTauri && choice === "sleap-nn";
}

/**
 * Why sleap-nn can't take a SAM batch now: the desktop runs one sleap-nn
 * process at a time, so not during inference or training.
 */
export function sleapNnBusyReason(): string | null {
  if (useInferenceStore.getState().status === "running") {
    return "SAM waits for inference to finish: sleap-nn runs one job at a time. Press Segment again when it's done.";
  }
  if (useTrainingStore.getState().status === "running") {
    return "SAM waits for training to finish: sleap-nn runs one job at a time. Press Segment again when it's done.";
  }
  return null;
}

let sleapNn: SamBackend | null = null;

/** Point the queue at the backend for `choice`. */
export function applySamBackend(choice = useAppStore.getState().samBackendChoice): void {
  if (!samUsesSleapNn(choice)) {
    setSamBackend(webGpuSamBackend);
    return;
  }
  setSamSleapNnBusyCheck(sleapNnBusyReason);
  sleapNn ??= sleapNnSamBackend(desktopSleapNnSamDeps());
  setSamBackend(sleapNn);
}

/**
 * Keep the SAM backend in step with the setting, and start an empty queue for
 * each project opened (mount once).
 */
export function useSamBackendSync(): void {
  const choice = useAppStore((s) => s.samBackendChoice);
  const labels = useAppStore((s) => s.labels);
  useEffect(() => applySamBackend(choice), [choice]);
  // A box queued in the last project has nowhere to land in this one.
  useEffect(() => () => resetSamQueue(), [labels]);
}
