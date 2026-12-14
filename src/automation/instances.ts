/**
 * Stable ids for instances, shared by every tool: "v0:f120:i1:3fa2c1" is the
 * second user instance on frame 120 of video 0, "v0:f120:p0:9b01de" the first
 * prediction there (the same ids list_predictions_to_review returns). The last
 * part is a hash of the pose, so an id still finds its instance after others
 * on the frame are added or removed, and stops working once the pose itself
 * changes (the AI app must look again).
 */
import { PredictedInstance } from "@talmolab/sleap-io.js";
import type { Instance, Labels, LabeledFrame, Video } from "@/types";
import { poseFingerprint } from "@/stores/proposalStore";
import { AutomationError } from "./errors";
import { makePredictionId, poseHash } from "./predictions";
import { isHiddenFromAi } from "@/stores/accuracyTestStore";

const ID = /^v(\d+):f(\d+):([ip])(\d+):([0-9a-f]{6})$/;

export const isPredicted = (inst: Instance): inst is PredictedInstance => inst instanceof PredictedInstance;

/** An instance's id on its frame. */
export function instanceId(videoIdx: number, lf: LabeledFrame, inst: Instance): string {
  if (isPredicted(inst)) {
    return makePredictionId(videoIdx, lf.frameIdx, lf.predictedInstances.indexOf(inst), inst);
  }
  return `v${videoIdx}:f${lf.frameIdx}:i${lf.userInstances.indexOf(inst)}:${poseHash(poseFingerprint(inst))}`;
}

export interface InstanceTarget {
  /** The id as it is now (its index may have moved). */
  id: string;
  videoIdx: number;
  frameIdx: number;
  video: Video;
  lf: LabeledFrame;
  instance: Instance;
  predicted: boolean;
}

/** The instance an id points at, or UNKNOWN_INSTANCE. */
export function findInstance(labels: Labels, id: string): InstanceTarget {
  const m = ID.exec(id);
  if (!m) {
    throw new AutomationError(
      "BAD_INPUT",
      `"${id}" is not an instance id. Ids look like "v0:f120:i1:3fa2c1" (user instance) or "v0:f120:p0:9b01de" (prediction); get them from get_frame.`,
    );
  }
  const [videoIdx, frameIdx, kind, idx, hash] = [Number(m[1]), Number(m[2]), m[3], Number(m[4]), m[5]];
  const video = labels.videos[videoIdx];
  const lf = video ? labels.find({ video, frameIdx })[0] : undefined;
  const list: Instance[] = lf ? (kind === "p" ? lf.predictedInstances : lf.userInstances) : [];
  const hashOf = (i: Instance) => poseHash(poseFingerprint(i));
  let at = list[idx] && hashOf(list[idx]) === hash ? idx : -1;
  if (at < 0) at = list.findIndex((i) => hashOf(i) === hash);
  if (video && isHiddenFromAi(video, frameIdx)) {
    throw new AutomationError(
      "HIDDEN_FOR_TEST",
      `Video ${videoIdx} frame ${frameIdx} is in a running accuracy test: its poses are hidden until the test ends.`,
    );
  }
  if (!lf || !video || at < 0) {
    throw new AutomationError(
      "UNKNOWN_INSTANCE",
      `No instance "${id}" any more: it was moved, deleted or changed since you looked. Call get_frame(${videoIdx}, ${frameIdx}) again.`,
    );
  }
  return {
    id: instanceId(videoIdx, lf, list[at]),
    videoIdx,
    frameIdx,
    video,
    lf,
    instance: list[at],
    predicted: kind === "p",
  };
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** An instance as tools report it: id, kind, track, score, and nodes by name (frame pixels). */
export function describeInstance(videoIdx: number, lf: LabeledFrame, inst: Instance) {
  const names = inst.skeleton.nodeNames;
  const predicted = isPredicted(inst);
  const nodes: Record<string, { x: number; y: number; visible: boolean; score?: number } | null> = {};
  inst.points.forEach((p, i) => {
    const name = names[i] ?? `node ${i + 1}`;
    if (!finite(p.xy[0]) || !finite(p.xy[1])) {
      nodes[name] = null;
      return;
    }
    nodes[name] = {
      x: round(p.xy[0], 1),
      y: round(p.xy[1], 1),
      visible: p.visible,
      ...(predicted && finite(p.score) ? { score: round(p.score, 3) } : {}),
    };
  });
  const score = predicted ? inst.score : undefined;
  return {
    id: instanceId(videoIdx, lf, inst),
    kind: predicted ? "predicted" : "user",
    track: inst.track?.name ?? null,
    score: predicted && finite(score) ? round(score, 3) : undefined,
    from_prediction: !predicted && inst.fromPredicted ? true : undefined,
    nodes,
  };
}
