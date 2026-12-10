/**
 * Centroid Only inference: a centroid model run alone, one point per animal
 * (sleap-nn >= 0.3.5, `sleap-nn predict --centroid_only`).
 *
 * What a run returns depends on the skeleton the model was trained on
 * (`sleap_nn/inference/predictor.py`, `_resolve_centroid_packaging`):
 * - 1 node (e.g. a pellet): the point is the whole pose, so the app keeps
 *   sleap-nn's default `--centroid-output instance` and gets ordinary
 *   predicted instances of the project's own skeleton;
 * - more nodes: sleap-nn would put instances on a separate 1-node "centroid"
 *   skeleton, so the app asks for `--centroid-output centroid` and gets
 *   `PredictedCentroid`s in `LabeledFrame.centroids`, drawn on the canvas.
 */
import { comparePep440Versions } from "@/lib/sleapNnVersion";
import { WORKER_ALL_TRACK_OPTIONS_FEATURE } from "@/lib/remoteInferenceSupport";

/** First sleap-nn with `--centroid_only` / `--centroid-output`. */
export const MIN_SLEAP_NN_CENTROID_ONLY_VERSION = "0.3.5";

/**
 * Why a Centroid Only run can't start, or null when it can. `sleapNnVersion`
 * is the installed version (null when unknown: then the run is allowed and a
 * too-old sleap-nn reports its own error). On remote workers, requires a
 * worker advertising `track_options_v2` (uses `sleap-nn predict`) and
 * `sleap-nn >= 0.3.5`.
 */
export function centroidOnlyProblem(opts: {
  remote: boolean;
  sleapNnVersion: string | null | undefined;
  workerFeatures?: readonly string[];
}): string | null {
  if (opts.remote) {
    if (!opts.workerFeatures?.includes(WORKER_ALL_TRACK_OPTIONS_FEATURE)) {
      return "Centroid Only needs an updated sleap-connect worker (>= 0.1.0a0, which runs `sleap-nn predict`). Update the worker or run on this computer.";
    }
    const cmp = comparePep440Versions(opts.sleapNnVersion, MIN_SLEAP_NN_CENTROID_ONLY_VERSION);
    if (cmp !== null && cmp < 0) {
      return `Centroid Only needs sleap-nn ${MIN_SLEAP_NN_CENTROID_ONLY_VERSION} or newer on the worker (installed: ${opts.sleapNnVersion}).`;
    }
    return null;
  }
  const cmp = comparePep440Versions(opts.sleapNnVersion, MIN_SLEAP_NN_CENTROID_ONLY_VERSION);
  if (cmp !== null && cmp < 0) {
    return `Centroid Only needs sleap-nn ${MIN_SLEAP_NN_CENTROID_ONLY_VERSION} or newer (installed: ${opts.sleapNnVersion}). Update it in the Environment panel.`;
  }
  return null;
}
