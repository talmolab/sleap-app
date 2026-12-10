/**
 * Why the Inference panel's Run button is disabled, as one short line
 * shown under it (the Training panel does the same under Start Training).
 * `null` means nothing blocks a run. The panel's `canRun` is
 * `!isRunning && !isDone && inferenceRunBlocker(...) === null`, so the
 * line and the button can't disagree.
 */
export interface InferenceRunState {
  remoteEnabled: boolean;
  /** Remote: a worker is picked. */
  selectedWorkerId: string | null;
  /** Remote: the picked worker is connected. */
  workerConnected: boolean;
  /** Remote: the data file on the worker. */
  remoteDataPath: string;
  /** Local: sleap-nn is installed on this computer. */
  sleapNnAvailable: boolean;
  /** A sleap-nn version problem with the chosen predict options. */
  predictOptionsProblem: string | null;
  multiSkeleton: boolean;
  trackOnly: boolean;
  modelCount: number;
  modelsProblem: string | null;
  pipelineProblem: string | null;
  /** Several skeletons on a worker: a target it can't run. */
  multiTargetProblem: string | null;
  customRangeInvalid: boolean;
  clipMissing: boolean;
}

export function inferenceRunBlocker(s: InferenceRunState): string | null {
  if (s.remoteEnabled) {
    if (!s.selectedWorkerId) return "Select a worker";
    if (!s.workerConnected) return "Connect to the worker";
    if (!s.remoteDataPath) return "Select the data on the worker";
  } else if (!s.sleapNnAvailable) {
    return "Install sleap-nn in the Environment panel";
  }
  // Shown in full next to the Run button (local) or here (worker).
  if (s.predictOptionsProblem) {
    return s.remoteEnabled ? s.predictOptionsProblem : "Fix the version warning above to run";
  }
  if (s.multiSkeleton) {
    if (s.modelsProblem) return "Fix the problem under Models to run";
    if (s.multiTargetProblem) return "Fix the problem under Data to run";
  } else if (!s.trackOnly) {
    if (s.modelCount === 0) return "Add a model to run";
    if (s.modelsProblem) return "Fix the problem under Models to run";
    if (s.pipelineProblem) return "Fix the problem under Model Type to run";
  }
  if (s.customRangeInvalid) return "Fix the custom frame range";
  if (s.clipMissing) return "Select a clip first: shift-drag on the seekbar";
  return null;
}
