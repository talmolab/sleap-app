/**
 * An AI agent's proposals: a node fix or "ignore this flag" for one flagged user
 * instance (QC review), or a corrected pose for one predicted instance
 * (prediction review). The AI agent only proposes; nothing changes until the user
 * accepts in the Review window. Accepting a fix runs `SetNodes` — one undo
 * step labeled with the AI agent and its reason — accepting an ignore marks the instance OK
 * (#470), as key 3 would, and accepting a correction runs
 * `AcceptCorrectedPrediction`, which turns the prediction into a user instance
 * with the suggested changes (one undo step, like double-clicking it).
 *
 * A proposal remembers the instance's pose when it was made; if the pose has
 * changed since (the user edited it, or undid something), or its video was
 * removed, the proposal is
 * outdated and can't be accepted. A correction is outdated once its prediction
 * is gone (accepted by hand, deleted, or replaced by a new inference run).
 * Proposals live in memory only and are dropped when another project loads.
 */
import { create } from "zustand";
import { useAppStore } from "@/stores/appStore";
import { useQcStore } from "@/stores/qcStore";
import { SetNodes } from "@/commands/editCommands";
import { AcceptCorrectedPrediction, RevertCorrectedPrediction } from "@/commands/proposalCommands";
import type { CommandContext } from "@/commands/CommandContext";
import { selfNamed } from "@/automation/clients";
import { AutomationError } from "@/automation/errors";
import { qcMarkKey } from "@/lib/qcReviewed";
import { handledPredictions } from "@/lib/handledPredictions";
import type { Instance, LabeledFrame, PredictedInstance, Video } from "@/types";

/** Node index → source-frame position, or null = not visible. */
export type NodeEdits = Record<number, [number, number] | null>;

export type ProposalStatus = "pending" | "accepted" | "rejected";

export type ProposalKind = "fix" | "ignore" | "correct";

export interface Proposal {
  id: string;
  /** The flag id (fix, ignore) or prediction id (correct) it is about. */
  flagId: string;
  kind: ProposalKind;
  /** The video it is about. Its number can change (videos added, removed, reordered): {@link proposalVideoIdx}. */
  video: Video;
  frameIdx: number;
  /**
   * Index into the frame's user instances (fix, ignore), or into its
   * predicted instances when proposed (correct: the prediction itself is
   * found again by its pose, since accepting another one shifts the indices).
   */
  instIdx: number;
  /** The proposed nodes' positions when proposed (fix, correct). */
  before: NodeEdits;
  /** The proposed positions (fix, correct). Empty for a correction = accept the prediction as is. */
  after: NodeEdits;
  reason: string;
  /** The instance's whole pose when proposed; a change makes the proposal outdated. */
  fingerprint: string;
  status: ProposalStatus;
  /** Correction, after Accept: the user instance's pose (fingerprint), so Revert can tell whether it was edited since. */
  resultFingerprint?: string;
  /** The AI agent that proposed it ("Cursor"); unset = unknown. */
  client?: string;
}

export interface ProposalTarget {
  flagId: string;
  videoIdx: number;
  frameIdx: number;
  instIdx: number;
  reason: string;
  /** The AI agent proposing it. */
  client?: string;
}

/** Who suggested it, for labels: the AI agent's name, or "AI". */
export const proposer = (p: Pick<Proposal, "client">): string => p.client || "AI";

interface ProposalState {
  proposals: Proposal[];
  /**
   * `pose` is the pose the AI agent looked at (taken by render_flag). The proposal
   * is judged against it, so a node moved between the render and the
   * proposal makes the proposal outdated. Defaults to the pose now.
   */
  addFix: (target: ProposalTarget, nodes: NodeEdits, opts?: { pose?: PoseSnapshot }) => Proposal;
  addIgnore: (target: ProposalTarget) => Proposal;
  /**
   * A corrected pose for a predicted instance. `pose` is the prediction's
   * pose the AI agent looked at (render_prediction); the proposal follows that
   * prediction, and is outdated once no prediction on the frame has it.
   */
  addCorrection: (target: ProposalTarget, nodes: NodeEdits, opts: { pose: PoseSnapshot }) => Proposal;
  /** Apply a pending proposal. `ctx` defaults to the app's command context. */
  accept: (id: string, ctx?: CommandContext) => Promise<void>;
  /**
   * Take back an accepted correction as a new, undoable edit: the user
   * instance it made turns back into the prediction. Only while that
   * instance is as Accept left it (⌘Z only reaches the newest edit, so it
   * can't take back an older accept).
   */
  revert: (id: string, ctx?: CommandContext) => Promise<void>;
  reject: (id: string) => void;
  /** Take back a Reject: pending again (a reject changes no labels, so ⌘Z can't). */
  unreject: (id: string) => void;
  clear: () => void;
}

/** Longest reason shown in the undo label. */
const UNDO_REASON_MAX = 60;

let seq = 0;

type ProposalWhere = Pick<Proposal, "video" | "frameIdx" | "instIdx"> &
  Partial<Pick<Proposal, "kind" | "fingerprint">>;

/** The number of the proposal's video in the project now; -1 = no longer in it. */
export function proposalVideoIdx(p: Pick<Proposal, "video">): number {
  return useAppStore.getState().labels?.videos.indexOf(p.video) ?? -1;
}

function proposalFrame(p: Pick<Proposal, "video" | "frameIdx">): LabeledFrame | null {
  const labels = useAppStore.getState().labels;
  if (!labels || !labels.videos.includes(p.video)) return null;
  return labels.find({ video: p.video, frameIdx: p.frameIdx })[0] ?? null;
}

/** The prediction on `lf` with this pose fingerprint (the one at `hint` first, when two match). */
export function findPredictionByPose(lf: LabeledFrame | null, fingerprint: string, hint = -1): PredictedInstance | null {
  if (!lf) return null;
  const preds = lf.predictedInstances;
  const at = preds[hint];
  if (at && poseFingerprint(at) === fingerprint) return at;
  return preds.find((pi) => poseFingerprint(pi) === fingerprint) ?? null;
}

/**
 * The instance a proposal is about, if it still exists: the user instance for
 * a fix or ignore; for a correction, the prediction with the pose the AI agent saw —
 * unless the user has labeled that animal since (a user instance was made
 * from it or overlaps it), when accepting would label it twice.
 */
export function proposalInstance(p: ProposalWhere): Instance | null {
  const lf = proposalFrame(p);
  if (p.kind === "correct") {
    const pred = findPredictionByPose(lf, p.fingerprint ?? "", p.instIdx);
    return pred && lf && !handledPredictions(lf).has(pred) ? pred : null;
  }
  return lf?.userInstances[p.instIdx] ?? null;
}

/**
 * The user instance an accepted correction made: the one whose prediction
 * (fromPredicted) has the pose the AI agent saw. Null if there is none (yet).
 */
export function correctionResult(p: Proposal): Instance | null {
  if (p.kind !== "correct") return null;
  const lf = proposalFrame(p);
  return (
    lf?.userInstances.find((u) => u.fromPredicted && poseFingerprint(u.fromPredicted) === p.fingerprint) ?? null
  );
}

/** An instance's pose as [x, y, visible] per node, as seen at one moment. */
export type PoseSnapshot = [number, number, boolean][];

export function poseOf(inst: Instance): PoseSnapshot {
  return inst.points.map((p) => [p.xy[0], p.xy[1], p.visible]);
}

/** An instance's whole pose as a string, to tell whether it changed. */
export function poseFingerprint(inst: Instance): string {
  return JSON.stringify(poseOf(inst));
}

/** Whether the instance changed (or went away) since the proposal was made. */
export function isOutdated(p: Proposal): boolean {
  const inst = proposalInstance(p);
  return !inst || poseFingerprint(inst) !== p.fingerprint;
}

/** Identifies what a proposal is about on its video (a flag id without the video's number, which can change). */
function targetKey(p: Proposal): string {
  // A prediction id holds an index that shifts once another prediction on the
  // frame is accepted: go by the prediction's pose instead.
  return p.kind === "correct" ? `c:${p.frameIdx}:${p.fingerprint}` : p.flagId.replace(/^v\d+:/, "");
}

/** Whether two proposals are about the same thing, so a newer one replaces a pending one. */
const sameTarget = (a: Proposal, b: Proposal) => a.video === b.video && targetKey(a) === targetKey(b);

/**
 * Where a proposal stands now: its status, or "outdated" (pending, but the
 * instance changed since), or "undone" (an accepted fix or correction the
 * user took back with ⌘Z, so the pose — or the prediction — is as it was when
 * proposed; it can be accepted again).
 */
export type ProposalStanding = ProposalStatus | "outdated" | "undone";

export function proposalState(p: Proposal): ProposalStanding {
  if (p.status === "pending") return isOutdated(p) ? "outdated" : "pending";
  if (p.status === "accepted" && p.kind !== "ignore" && !isOutdated(p)) return "undone";
  return p.status;
}

/**
 * Whether Revert can take an accepted correction back: it is accepted (not
 * undone) and the user instance it made is still exactly as Accept left it.
 */
export function canRevert(p: Proposal): boolean {
  if (p.kind !== "correct" || !p.resultFingerprint || proposalState(p) !== "accepted") return false;
  const inst = correctionResult(p);
  return !!inst && poseFingerprint(inst) === p.resultFingerprint;
}

/** Whether the user can accept it now (pending or undone; not outdated). */
export const canAccept = (p: Proposal) => {
  const st = proposalState(p);
  return st === "pending" || st === "undone";
};

/** The proposal fields that say where: `t` with its video instead of the video's number. */
function placed(t: ProposalTarget) {
  const { videoIdx, ...rest } = t;
  const video = useAppStore.getState().labels?.videos[videoIdx];
  if (!video) throw new AutomationError("BAD_INPUT", `No video ${videoIdx}.`);
  return { ...rest, video };
}

function requireInstance(t: ReturnType<typeof placed>): Instance {
  const inst = proposalInstance({ ...t, kind: "fix" });
  if (!inst) {
    throw new AutomationError("UNKNOWN_FLAG", `Flag "${t.flagId}" points at an instance that no longer exists.`);
  }
  return inst;
}

/** `AI (says it's "<AI agent>"): <reason>` for Edit ▸ Undo. */
export function undoLabel(reason: string, client?: string): string {
  const r = reason.trim().replace(/\s+/g, " ");
  return `${selfNamed(client)}: ${r.length > UNDO_REASON_MAX ? `${r.slice(0, UNDO_REASON_MAX - 1)}…` : r}`;
}

export const useProposalStore = create<ProposalState>((set, get) => {
  /**
   * Add a proposal, replacing any for the same target the user can still
   * accept: a pending one, or an accepted one they undid. Otherwise both
   * would show (two ghosts) and both could be accepted.
   */
  const add = (p: Proposal) => {
    const superseded = (x: Proposal) =>
      sameTarget(x, p) && (x.status === "pending" || proposalState(x) === "undone");
    set({ proposals: [...get().proposals.filter((x) => !superseded(x)), p] });
    return p;
  };
  const setStatus = (id: string, status: ProposalStatus) =>
    set({ proposals: get().proposals.map((p) => (p.id === id ? { ...p, status } : p)) });
  const patch = (id: string, fields: Partial<Proposal>) =>
    set({ proposals: get().proposals.map((p) => (p.id === id ? { ...p, ...fields } : p)) });
  /** Go to the proposal's frame (the undo snapshot is of the frame on screen) and select `inst`. */
  const goTo = (p: Proposal, inst: Instance) => {
    const app = useAppStore.getState();
    const { video } = p;
    // setVideo jumps frames and setFrameIdx clears the selection, so this order matters.
    // setFrameIdx also sets the frame on screen (labeledFrame), which setVideo clears.
    if (app.video !== video) app.setVideo(video);
    useAppStore.getState().setFrameIdx(p.frameIdx);
    useAppStore.getState().setInstance(inst);
  };
  const find = (id: string): Proposal => {
    const p = get().proposals.find((x) => x.id === id);
    if (!p) throw new AutomationError("UNKNOWN_PROPOSAL", `No proposal "${id}".`);
    return p;
  };
  const pending = (id: string): Proposal => {
    const p = find(id);
    if (p.status !== "pending") throw new AutomationError("NOT_PENDING", `Proposal "${id}" was already ${p.status}.`);
    return p;
  };

  return {
    proposals: [],

    addFix: (target, nodes, opts) => {
      const t = placed(target);
      const inst = requireInstance(t);
      const pose = opts?.pose ?? poseOf(inst);
      const before: NodeEdits = {};
      for (const k of Object.keys(nodes)) {
        const p = pose[Number(k)];
        before[Number(k)] = p && p[2] && Number.isFinite(p[0]) ? [p[0], p[1]] : null;
      }
      return add({
        ...t,
        id: `p${++seq}`,
        kind: "fix",
        before,
        after: { ...nodes },
        fingerprint: JSON.stringify(pose),
        status: "pending",
      });
    },

    addCorrection: (target, nodes, opts) => {
      const t = placed(target);
      const pose = opts.pose;
      const before: NodeEdits = {};
      for (const k of Object.keys(nodes)) {
        const p = pose[Number(k)];
        before[Number(k)] = p && p[2] && Number.isFinite(p[0]) ? [p[0], p[1]] : null;
      }
      return add({
        ...t,
        id: `p${++seq}`,
        kind: "correct",
        before,
        after: { ...nodes },
        fingerprint: JSON.stringify(pose),
        status: "pending",
      });
    },

    addIgnore: (target) => {
      const t = placed(target);
      const inst = requireInstance(t);
      return add({
        ...t,
        id: `p${++seq}`,
        kind: "ignore",
        before: {},
        after: {},
        fingerprint: poseFingerprint(inst),
        status: "pending",
      });
    },

    accept: async (id, ctx) => {
      const p = find(id);
      const st = proposalState(p);
      if (st === "accepted" || st === "rejected") {
        throw new AutomationError("NOT_PENDING", `Proposal "${id}" was already ${st}.`);
      }
      if (st === "outdated") {
        throw new AutomationError(
          "OUTDATED",
          p.kind === "correct"
            ? `This prediction changed, or that animal was labeled, after ${proposer(p)}'s suggestion, so it can't be applied. Ask ${proposer(p)} to look again.`
            : `This instance changed after ${proposer(p)}'s suggestion, so it can't be applied. Ask ${proposer(p)} to look again.`,
        );
      }
      if (p.kind === "ignore") {
        const inst = proposalInstance(p)!;
        const videoIdx = proposalVideoIdx(p);
        useQcStore.getState().markOk(videoIdx, p.frameIdx, p.instIdx);
        // markOk does nothing when the project's marks aren't loaded (no
        // project key yet): don't claim the flag was ignored.
        if (!useQcStore.getState().dismissed.has(qcMarkKey(videoIdx, p.frameIdx, p.instIdx, inst))) {
          throw new AutomationError(
            "IGNORE_FAILED",
            "SLEAP couldn't mark this instance OK because the project's Label QC marks aren't loaded yet. Try again in a moment.",
          );
        }
        setStatus(id, "accepted");
        return;
      }
      // Resolve the command context first: no await may fall between going to
      // the instance and running the command, or the selection could change.
      const cc = ctx ?? (await import("@/commands/CommandContext")).commandContext;
      // Re-check after the await: a second Accept, or an edit, may have landed.
      const now = get().proposals.find((x) => x.id === id);
      if (!now || !canAccept(now)) {
        throw new AutomationError(
          now && proposalState(now) === "outdated" ? "OUTDATED" : "NOT_PENDING",
          `Proposal "${id}" can't be applied any more (it was decided, or the instance changed).`,
        );
      }
      // Looked up again: an undo or redo replaces instances with copies.
      const inst = proposalInstance(now)!;
      goTo(p, inst);
      // The instance is passed explicitly, so the command edits it whatever is selected.
      const done = cc.execute(
        p.kind === "correct" ? AcceptCorrectedPrediction : SetNodes,
        { nodes: p.after, instance: inst },
        { undoLabel: undoLabel(p.reason, p.client) },
      );
      setStatus(id, "accepted");
      await done;
      if (p.kind === "correct") {
        const accepted = get().proposals.find((x) => x.id === id);
        const result = accepted ? correctionResult(accepted) : null;
        patch(id, { resultFingerprint: result ? poseFingerprint(result) : undefined });
      }
    },

    revert: async (id, ctx) => {
      const p = find(id);
      if (proposalState(p) !== "accepted" || p.kind !== "correct") {
        throw new AutomationError("NOT_PENDING", "Only an accepted correction can be reverted.");
      }
      if (!canRevert(p)) {
        throw new AutomationError(
          "OUTDATED",
          "This instance was changed after you accepted the AI suggestion, so Revert would undo your edits too. Change it back by hand.",
        );
      }
      const cc = ctx ?? (await import("@/commands/CommandContext")).commandContext;
      const now = get().proposals.find((x) => x.id === id);
      if (!now || !canRevert(now)) throw new AutomationError("NOT_PENDING", `Proposal "${id}" can't be reverted any more.`);
      const inst = correctionResult(now)!;
      goTo(now, inst);
      await cc.execute(RevertCorrectedPrediction, { instance: inst }, { undoLabel: `Revert ${undoLabel(now.reason, now.client)}` });
      // The proposal now reads "undone": the prediction is back as it was.
    },

    reject: (id) => {
      pending(id);
      setStatus(id, "rejected");
    },

    unreject: (id) => {
      const p = find(id);
      if (p.status !== "rejected") throw new AutomationError("NOT_PENDING", `Proposal "${id}" isn't rejected.`);
      // Back to pending replaces a newer proposal for the same target the user could still accept.
      const superseded = (x: Proposal) =>
        x.id !== id && sameTarget(x, p) && (x.status === "pending" || proposalState(x) === "undone");
      set({
        proposals: get()
          .proposals.filter((x) => !superseded(x))
          .map((x) => (x.id === id ? { ...x, status: "pending" as const } : x)),
      });
    },

    clear: () => {
      if (get().proposals.length > 0) set({ proposals: [] });
    },
  };
});

// Proposals point at instances by position in one project: drop them when
// another project loads.
useAppStore.subscribe((s, prev) => {
  if (s.labels !== prev.labels) useProposalStore.getState().clear();
});
