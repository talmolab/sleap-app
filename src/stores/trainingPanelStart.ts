/**
 * The Training panel's own Start Training, for AI agents (start_training): the
 * same checks and the same run, post-training inference included, as clicking
 * the button. The panel publishes it while mounted; its settings live in the
 * panel's component state, so this is the only way to start "as if clicked".
 */
export interface TrainingPanelStart {
  /** Why Start Training is disabled right now, or null if it can start. */
  problem: string | null;
  /** The panel is set to train on a remote worker. */
  remote: boolean;
  /** Start exactly as the button does; `maxEpochs` applies to this run only. */
  start(opts?: { maxEpochs?: number }): Promise<void>;
}

let current: TrainingPanelStart | null = null;

export function setTrainingPanelStart(s: TrainingPanelStart | null): void {
  current = s;
}

export function trainingPanelStart(): TrainingPanelStart | null {
  return current;
}
