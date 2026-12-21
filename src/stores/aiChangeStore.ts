/**
 * AI apps' proposed label changes beyond QC fixes and prediction corrections:
 * a new instance, a track fix, deleting instances, frames to label. Each is a
 * list of edits (automation/edits.ts) the user accepts or rejects in the "AI
 * suggested changes" dialog; accepting applies them as one undo step
 * "<AI app>: <reason>". A proposal whose instances changed since, or whose
 * video was removed, is outdated and can't be accepted; one whose video only
 * moved in the list follows it. In memory only; dropped when another project
 * loads.
 *
 * A new instance may say how sure the AI app is of each node (0–1). Nodes
 * below the review threshold are "unsure": the review marks them, and they
 * start unpicked. The user picks which nodes to keep (`picks`); accepting
 * places only those, leaving the rest unplaced to place by hand. Before
 * accepting, the user can drag a proposed node to where it belongs
 * (`moveProposalNode`): it is then theirs (`edited`), kept and never unsure.
 *
 * A "protocol" proposal describes keypoints instead of editing labels
 * (labelingProtocolStore.ts): it has no edits and no frame, and accepting it
 * saves the descriptions in SLEAP's settings for that skeleton (not an undo
 * step; nothing in the project changes).
 *
 * A "box" proposal adds one bounding box (add_box), with how sure the AI app
 * is of it (0–1); the AI labeling panel's Box labeling mode reviews them frame
 * by frame, ticked unless below the threshold (`boxPicks` holds the user's
 * ticks). A box in a category the project doesn't have waits on that
 * category's own "box_category" proposal (`needsCategory`): it can't be
 * accepted until the user accepts the category, and is outdated once they
 * reject it. Like a new instance, an accepted box the user undoes is back for
 * review.
 */
import { create } from "zustand";
import type { CommandContext } from "@/commands/CommandContext";
import { AutomationError } from "@/automation/errors";
import { applyAiEdits, editVideos, planEdits, renumberEdits, type EditOp } from "@/automation/edits";
import { requireLabels } from "@/automation/qcFlags";
import { useAppStore } from "@/stores/appStore";
import { useLabelingProtocolStore } from "@/stores/labelingProtocolStore";
import type { BoundingBox } from "@talmolab/sleap-io.js";
import type { Instance, Labels, Skeleton, Video } from "@/types";
import { poseFingerprint } from "@/stores/proposalStore";
import { boxFingerprint } from "@/automation/boxes";
import { projectCategories } from "@/lib/boxCategories";

export type ChangeKind = "instance" | "track_fix" | "delete" | "frames_to_label" | "protocol" | "skeleton" | "box" | "box_category";

/** A skeleton an AI app proposes for a project whose skeleton has no nodes yet. */
export interface SkeletonDraft {
  nodes: string[];
  edges: Array<[string, string]>;
  symmetries: Array<[string, string]>;
  /** Node name → where it goes (saved as the labeling protocol). */
  descriptions: Record<string, string>;
  notes?: string;
}

/** Keypoint descriptions (and notes) a "protocol" proposal would set, for one skeleton. */
export interface ProtocolChange {
  skeleton: Skeleton;
  /** What to call it (its name, or its position). */
  skeletonName: string;
  /** Node name → description ("" removes it). */
  descriptions: Record<string, string>;
  notes?: string;
}

/** Below this, a node the AI app placed is "unsure" (the paper's example threshold). */
export const DEFAULT_SURE_THRESHOLD = 0.7;

export interface AiChange {
  id: string;
  kind: ChangeKind;
  /** The edits, with the video numbers of when it was proposed (see `videos`). */
  ops: EditOp[];
  /** The videos those numbers meant. */
  videos: ReadonlyMap<number, Video>;
  reason: string;
  /** What it does, one line per edit (as proposed; {@link changeNow} for now). */
  summary: string[];
  /** Where to show it (its first frame); null for a protocol change. */
  video: Video | null;
  frameIdx: number;
  client?: string;
  status: "pending" | "accepted" | "rejected";
  /** A new instance: node name → how sure the AI app is of that node (0–1). */
  confidence?: Record<string, number>;
  /**
   * A new instance: whether SLEAP was offering the user's labeled frames as
   * examples when it was proposed (examplesOffered). Without them an AI app's
   * confidence says little about which keypoints are wrong, so the review
   * says so and won't accept its "fully sure" poses in bulk.
   */
  withExamples?: boolean;
  /** A protocol change: the descriptions it sets. */
  protocol?: ProtocolChange;
  /** A new instance's nodes the user moved before accepting. */
  edited?: string[];
  /** A skeleton proposal: the skeleton it creates. */
  skeleton?: SkeletonDraft;
  /**
   * An accepted new instance: the user instance accepting made, and its pose
   * then. While neither is on its frame (the user undid it), it is pending
   * again, back for review.
   */
  made?: { instance: Instance; fingerprint: string };
  /** A new box: how sure the AI app is of it (0–1). */
  boxConfidence?: number;
  /** A new box in a category the project lacked when proposed: the category it waits on. */
  needsCategory?: string;
  /** An accepted new box: the box accepting made, and where it was (undo check, as `made`). */
  madeBox?: { box: BoundingBox; fingerprint: string };
}

export interface ProposeExtras {
  confidence?: Record<string, number>;
  protocol?: ProtocolChange;
  skeleton?: SkeletonDraft;
  boxConfidence?: number;
  needsCategory?: string;
}

/** Whether the project's skeleton has no nodes yet (what a skeleton proposal needs). */
export function skeletonIsEmpty(labels: Labels | null | undefined): boolean {
  const sk = labels?.skeletons[0];
  return !!labels && (!sk || sk.nodes.length === 0);
}

/**
 * Whether get_skeleton is offering the user's labeled frames to AI apps as
 * examples now: the user shares them and has labeled at least one frame.
 */
export function examplesOffered(labels: Labels | null | undefined): boolean {
  return !!labels && useLabelingProtocolStore.getState().shareExamples && labels.labeledFrames.some((lf) => lf.userInstances.length > 0);
}

export type ChangeStanding = AiChange["status"] | "outdated";

interface AiChangeState {
  changes: AiChange[];
  /** The review dialog is open. */
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Nodes placed with less confidence than this are unsure. */
  threshold: number;
  setThreshold: (t: number) => void;
  /** Check the edits and store them as a pending proposal (throws if they can't apply). */
  propose: (kind: ChangeKind, ops: EditOp[], reason: string, client?: string, extras?: ProposeExtras) => AiChange;
  /** Apply it. With `nodes`, a new instance places only those nodes (the rest stay unplaced). */
  accept: (id: string, ctx?: CommandContext, opts?: { nodes?: readonly string[] }) => Promise<void>;
  /**
   * Accept several new instances of one frame as ONE undo step, each with only
   * its listed nodes (Accept & next). Undo takes them all back for review.
   */
  acceptFrame: (entries: ReadonlyArray<{ id: string; nodes: readonly string[] }>, ctx?: CommandContext) => Promise<void>;
  /** The nodes the user picked to keep, by proposal; none recorded = its sure nodes (pickedNodes). */
  picks: Record<string, string[]>;
  setPicked: (c: AiChange, node: string, on: boolean) => void;
  /** Keep all of a new instance's placed nodes, or none (then accepting drops it). */
  setAllPicked: (c: AiChange, on: boolean) => void;
  /** The node the user points at in the review list, for the canvas to highlight. */
  hover: { id: string; node: string } | null;
  setHover: (hover: { id: string; node: string } | null) => void;
  /** Mark a pending new instance's placed node hidden (placed, not visible) or visible, before it is accepted. */
  setNodeHidden: (id: string, node: string, hidden: boolean) => void;
  /** Move one node of a pending new instance (frame pixels), before it is accepted. */
  moveProposalNode: (id: string, node: string, xy: [number, number]) => void;
  reject: (id: string) => void;
  /**
   * Accept several new boxes of one frame as ONE undo step (Box labeling's
   * Accept selected). Undo takes them all back for review.
   */
  acceptBoxes: (ids: readonly string[], ctx?: CommandContext) => Promise<void>;
  /** Which new boxes the user ticked or unticked (by proposal); none recorded = ticked unless unsure (boxPicked). */
  boxPicks: Record<string, boolean>;
  setBoxPicked: (id: string, on: boolean) => void;
  /** Give a pending new box another of the project's categories, before it is accepted. */
  setBoxCategory: (id: string, category: string) => void;
  /** The AI labeling panel's mode (AI_LABELING_MODES id); kept across projects. */
  labelingMode: string;
  setLabelingMode: (mode: string) => void;
  clear: () => void;
}

/** The nodes a new instance places (not null), by name. */
export function placedNodes(c: AiChange): string[] {
  const op = c.ops[0];
  if (c.kind !== "instance" || op?.op !== "add_instance") return [];
  return Object.entries(op.nodes)
    .filter(([, v]) => v !== null)
    .map(([k]) => k);
}

/**
 * A new instance's placed nodes the AI app is unsure of: below `threshold`, or
 * with no confidence given when it gave some. None when it gave no confidence.
 */
export function unsureNodes(c: AiChange, threshold: number): string[] {
  if (!c.confidence) return [];
  const conf = c.confidence;
  const mine = new Set(c.edited ?? []);
  return placedNodes(c).filter((n) => !mine.has(n) && (!(n in conf) || conf[n] < threshold));
}

/** A new instance's nodes placed at a best guess but not visible (accepted as not visible). */
export function hiddenNodes(c: AiChange): string[] {
  const op = c.ops[0];
  return op?.op === "add_instance" ? (op.hidden ?? []).filter((n) => op.nodes[n] != null) : [];
}

/** Pending new instances, in video then frame order: what reviewing on the frame goes through. */
export function pendingInstances(changes: readonly AiChange[]): AiChange[] {
  const videos = useAppStore.getState().labels?.videos ?? [];
  return changes
    .filter((c) => c.kind === "instance" && c.video && changeState(c) === "pending")
    .sort((a, b) => videos.indexOf(a.video!) - videos.indexOf(b.video!) || a.frameIdx - b.frameIdx);
}

/** The nodes accepting it keeps: the user's picks, else every placed node it is sure of. */
export function pickedNodes(c: AiChange, threshold: number, picks: Record<string, string[]>): string[] {
  const placed = placedNodes(c);
  const mine = picks[c.id];
  if (mine) return placed.filter((n) => mine.includes(n));
  const unsure = new Set(unsureNodes(c, threshold));
  return placed.filter((n) => !unsure.has(n));
}

/** The lowest confidence among a new instance's placed nodes (missing = 0), or null with none given. */
export function leastSure(c: AiChange): number | null {
  if (!c.confidence) return null;
  const placed = placedNodes(c);
  if (placed.length === 0) return null;
  return Math.min(...placed.map((n) => c.confidence?.[n] ?? 0));
}

/** The edits placing only `keep` of a new instance's nodes (the rest stay unplaced). Throws if none is left. */
function keepOnlyOps(ops: EditOp[], keep: readonly string[]): EditOp[] {
  const wanted = new Set(keep);
  return ops.map((op) => {
    if (op.op !== "add_instance") return op;
    const nodes = Object.fromEntries(Object.entries(op.nodes).filter(([k, v]) => v === null || wanted.has(k)));
    if (!Object.values(nodes).some((v) => v !== null)) {
      throw new AutomationError("BAD_INPUT", "No node is picked, so nothing would be placed. Pick some, or reject it.");
    }
    return { ...op, nodes };
  });
}

const protocolSummary = (p: ProtocolChange): string[] => {
  const n = Object.keys(p.descriptions).length;
  const out: string[] = [];
  if (n > 0) out.push(`Describe ${n} keypoint(s) of ${p.skeletonName}`);
  if (p.notes !== undefined) out.push(p.notes.trim() ? "Set the labeling notes" : "Clear the labeling notes");
  return out;
};

/** A new box proposal's edit. */
export function boxOp(c: AiChange): Extract<EditOp, { op: "add_box" }> | null {
  const op = c.ops[0];
  return c.kind === "box" && op?.op === "add_box" ? op : null;
}

/** The pending proposal adding the box category `name`, if any. */
export function categoryProposal(changes: readonly AiChange[], name: string): AiChange | undefined {
  return changes.find((c) => c.kind === "box_category" && c.ops[0]?.op === "add_box_category" && c.ops[0].name === name && changeState(c) === "pending");
}

/** The new category a pending box waits on (the project doesn't have it yet), or null. */
export function waitsOnCategory(c: AiChange, labels: Labels | null = useAppStore.getState().labels): string | null {
  if (c.kind !== "box" || !c.needsCategory || !labels) return null;
  return projectCategories(labels).includes(c.needsCategory) ? null : c.needsCategory;
}

/** Whether a new box is unsure: below `threshold` (no confidence given = sure). */
export function boxUnsure(c: AiChange, threshold: number): boolean {
  return c.boxConfidence !== undefined && c.boxConfidence < threshold;
}

/** Whether accepting the frame keeps this new box: the user's tick, else ticked unless unsure or waiting on a category. */
export function boxPicked(c: AiChange, threshold: number, picks: Record<string, boolean>): boolean {
  if (waitsOnCategory(c)) return false;
  return picks[c.id] ?? !boxUnsure(c, threshold);
}

/** Pending new boxes, in video then frame order: what Box labeling reviews. */
export function pendingBoxes(changes: readonly AiChange[]): AiChange[] {
  const videos = useAppStore.getState().labels?.videos ?? [];
  return changes
    .filter((c) => c.kind === "box" && c.video && changeState(c) === "pending")
    .sort((a, b) => videos.indexOf(a.video!) - videos.indexOf(b.video!) || a.frameIdx - b.frameIdx);
}

let seq = 0;

/** A change's edits with the project's video numbers now. Throws OUTDATED if a video is gone. */
const currentOps = (labels: Labels, c: AiChange): EditOp[] => renumberEdits(labels, c.ops, c.videos);

/**
 * A change as the project is now: its video's number (null = no longer in the
 * project) and what it does, with today's video numbers.
 */
export function changeNow(c: AiChange): { videoIdx: number | null; summary: string[] } {
  const labels = useAppStore.getState().labels;
  if (!c.video) return { videoIdx: null, summary: c.summary };
  const at = labels?.videos.indexOf(c.video) ?? -1;
  let summary = c.summary;
  if (labels && c.status === "pending") {
    try {
      summary = planEdits(labels, currentOps(labels, c)).summary;
    } catch {
      // Outdated: what it would have done.
    }
  }
  return { videoIdx: at < 0 ? null : at, summary };
}

/** The user instances on a change's frame (none if the frame or video is gone). */
function userInstancesOn(labels: Labels, c: AiChange): Instance[] {
  if (!c.video || !labels.videos.includes(c.video)) return [];
  return labels.find({ video: c.video, frameIdx: c.frameIdx })[0]?.userInstances ?? [];
}

/** The boxes on a change's frame (none if the frame or video is gone). */
function boxesOn(labels: Labels, c: AiChange): BoundingBox[] {
  if (!c.video || !labels.videos.includes(c.video)) return [];
  return labels.find({ video: c.video, frameIdx: c.frameIdx })[0]?.bboxes ?? [];
}

/**
 * Whether an accepted new instance was undone: the instance it made isn't on
 * its frame any more, and no instance there has the pose it was made with
 * (Redo brings back an equal pose, as a new object).
 */
export function wasUndone(c: AiChange, labels: Labels | null = useAppStore.getState().labels): boolean {
  if (c.status !== "accepted" || !labels) return false;
  if (c.kind === "box" && c.madeBox) {
    // Undo restores copies, so look for an equal box too (as Redo brings back).
    const made = c.madeBox;
    const here = boxesOn(labels, c);
    return !here.includes(made.box) && !here.some((b) => boxFingerprint(b) === made.fingerprint);
  }
  if (c.kind === "box_category" && c.ops[0]?.op === "add_box_category") return !projectCategories(labels).includes(c.ops[0].name);
  if (c.kind !== "instance" || !c.made) return false;
  const here = userInstancesOn(labels, c);
  const made = c.made;
  return !here.includes(made.instance) && !here.some((i) => poseFingerprint(i) === made.fingerprint);
}

/** Where a change stands now: pending ones whose instances changed, or whose video is gone, are outdated. */
export function changeState(c: AiChange): ChangeStanding {
  // An accepted new instance the user undid is back for review.
  if (c.status !== "pending" && !wasUndone(c)) return c.status;
  const labels = useAppStore.getState().labels;
  if (!labels) return "outdated";
  if (c.kind === "protocol") return "pending";
  // A skeleton proposal is for an empty skeleton only.
  if (c.kind === "skeleton") return skeletonIsEmpty(labels) ? "pending" : "outdated";
  // A box in a new category waits while that category is proposed; once rejected, it can't be applied.
  const waits = waitsOnCategory(c, labels);
  if (waits) return categoryProposal(useAiChangeStore.getState().changes, waits) ? "pending" : "outdated";
  try {
    planEdits(labels, currentOps(labels, c));
    return "pending";
  } catch {
    return "outdated";
  }
}

export const useAiChangeStore = create<AiChangeState>((set, get) => {
  const find = (id: string) => {
    const c = get().changes.find((x) => x.id === id);
    if (!c) throw new AutomationError("UNKNOWN_PROPOSAL", `No proposal "${id}".`);
    return c;
  };
  const setStatus = (id: string, status: AiChange["status"]) =>
    set({ changes: get().changes.map((c) => (c.id === id ? { ...c, status } : c)) });
  /** Remember the instances accepting `ids` made (one each, in order), so Undo can bring them back for review. */
  const recordMade = (ids: string[], made: Instance[]) => {
    const byId = new Map(ids.map((id, k) => [id, made[k]]));
    set({
      changes: get().changes.map((c) => {
        const inst = byId.get(c.id);
        return inst ? { ...c, made: { instance: inst, fingerprint: poseFingerprint(inst) } } : c;
      }),
    });
  };

  const recordMadeBoxes = (ids: string[], made: BoundingBox[]) => {
    const byId = new Map(ids.map((id, k) => [id, made[k]]));
    set({
      changes: get().changes.map((c) => {
        const box = byId.get(c.id);
        return box ? { ...c, madeBox: { box, fingerprint: boxFingerprint(box) } } : c;
      }),
    });
  };

  return {
    changes: [],
    open: false,
    setOpen: (open) => set({ open }),
    threshold: DEFAULT_SURE_THRESHOLD,
    setThreshold: (t) => {
      if (Number.isFinite(t)) set({ threshold: Math.min(1, Math.max(0, t)) });
    },

    propose: (kind, ops, reason, client, extras) => {
      const labels = useAppStore.getState().labels;
      if (!labels) throw new AutomationError("NO_PROJECT", "No project is open in SLEAP. Open one first.");
      if (kind === "skeleton") {
        const draft = extras?.skeleton;
        if (!draft) throw new AutomationError("BAD_INPUT", "No skeleton given.");
        const change: AiChange = {
          id: `c${++seq}`,
          kind,
          ops: [],
          videos: new Map(),
          reason,
          summary: [
            `Create the skeleton: ${draft.nodes.length} node(s), ${draft.edges.length} edge(s)${draft.symmetries.length ? `, ${draft.symmetries.length} left/right pair(s)` : ""}`,
            ...(Object.keys(draft.descriptions).length ? [`Describe ${Object.keys(draft.descriptions).length} keypoint(s)`] : []),
          ],
          video: null,
          frameIdx: 0,
          client,
          status: "pending",
          skeleton: draft,
        };
        set({ changes: [...get().changes, change] });
        return change;
      }
      if (kind === "protocol") {
        if (!extras?.protocol) throw new AutomationError("BAD_INPUT", "No descriptions given.");
        const change: AiChange = {
          id: `c${++seq}`,
          kind,
          ops: [],
          videos: new Map(),
          reason,
          summary: protocolSummary(extras.protocol),
          video: null,
          frameIdx: 0,
          client,
          status: "pending",
          protocol: extras.protocol,
        };
        set({ changes: [...get().changes, change] });
        return change;
      }
      // A box in a new category is checked as if the category were added (its own proposal adds it).
      const waits = kind === "box" && extras?.needsCategory && !projectCategories(labels).includes(extras.needsCategory) ? extras.needsCategory : null;
      const plan = planEdits(labels, waits ? [{ op: "add_box_category", name: waits }, ...ops] : ops);
      if (waits) plan.summary.shift();
      const videos = editVideos(labels, ops);
      const first = plan.frames[0];
      const change: AiChange = {
        id: `c${++seq}`,
        kind,
        ops,
        videos,
        reason,
        summary: plan.summary,
        // No frame when there's nothing to do (frames already suggested), or for a new box category.
        video: first ? labels.videos[first.videoIdx] : ([...videos.values()][0] ?? null),
        frameIdx: first?.frameIdx ?? 0,
        client,
        status: "pending",
        ...(extras?.confidence ? { confidence: extras.confidence } : {}),
        ...(kind === "instance" ? { withExamples: examplesOffered(labels) } : {}),
        ...(extras?.boxConfidence !== undefined ? { boxConfidence: extras.boxConfidence } : {}),
        ...(waits ? { needsCategory: waits } : {}),
      };
      set({ changes: [...get().changes, change] });
      return change;
    },

    accept: async (id, ctx, opts) => {
      const c = find(id);
      const st = changeState(c);
      if (st === "outdated") {
        throw new AutomationError("OUTDATED", `The labels or videos changed after ${c.client || "the AI app"}'s suggestion, so it can't be applied. Ask it to look again.`);
      }
      if (st !== "pending") throw new AutomationError("NOT_PENDING", `Proposal "${id}" was already ${st}.`);
      if (c.kind === "skeleton" && c.skeleton) {
        const d = c.skeleton;
        const { Skeleton } = await import("@talmolab/sleap-io.js");
        const { OpenSkeletonCommand, installSkeletonUndoInterceptor } = await import("@/commands/skeletonCommands");
        const cc = ctx ?? (await import("@/commands/CommandContext")).commandContext;
        // So Undo puts the empty skeleton back even if the Skeleton panel never mounted.
        installSkeletonUndoInterceptor(cc);
        // Re-check after the imports: the user may have added nodes meanwhile.
        if (!skeletonIsEmpty(useAppStore.getState().labels)) {
          throw new AutomationError("OUTDATED", "The project has a skeleton now, so this one can't be applied.");
        }
        if (!useAppStore.getState().skeleton) {
          throw new AutomationError("BAD_INPUT", "The project has no skeleton to fill in. Create one in the Skeleton panel.");
        }
        setStatus(id, "accepted");
        const name = useAppStore.getState().skeleton?.name ?? "skeleton";
        await cc.execute(OpenSkeletonCommand, { newSkeleton: new Skeleton({ nodes: d.nodes, edges: d.edges, symmetries: d.symmetries, name }) });
        const applied = useAppStore.getState().skeleton;
        if (applied && (Object.keys(d.descriptions).length > 0 || d.notes !== undefined)) {
          useLabelingProtocolStore.getState().update(applied, d.descriptions, d.notes);
        }
        return;
      }
      if (c.kind === "protocol" && c.protocol) {
        const p = c.protocol;
        useLabelingProtocolStore.getState().update(p.skeleton, p.descriptions, p.notes);
        setStatus(id, "accepted");
        return;
      }
      const waits = waitsOnCategory(c);
      if (waits) throw new AutomationError("BAD_INPUT", `This box is in the new category "${waits}": accept the category first.`);
      const ops = (labels: Labels) => {
        const now = currentOps(labels, c);
        return opts?.nodes ? keepOnlyOps(now, opts.nodes) : now;
      };
      // Fail before marking it accepted when nothing is picked.
      ops(requireLabels());
      const before = new Set(userInstancesOn(requireLabels(), c));
      const boxesBefore = new Set(boxesOn(requireLabels(), c));
      // Mark first so a double click can't apply it twice.
      setStatus(id, "accepted");
      try {
        await applyAiEdits(() => ops(requireLabels()), { reason: c.reason, client: c.client, ctx });
      } catch (e) {
        setStatus(id, "pending");
        throw e;
      }
      if (c.kind === "instance") recordMade([id], userInstancesOn(requireLabels(), c).filter((i) => !before.has(i)));
      if (c.kind === "box") recordMadeBoxes([id], boxesOn(requireLabels(), c).filter((b) => !boxesBefore.has(b)));
    },

    acceptBoxes: async (ids, ctx) => {
      if (ids.length === 0) return;
      const list = ids.map(find);
      const first = list[0];
      for (const c of list) {
        if (c.kind !== "box" || c.video !== first.video || c.frameIdx !== first.frameIdx) {
          throw new AutomationError("BAD_INPUT", "acceptBoxes takes new boxes of one frame.");
        }
        if (changeState(c) !== "pending") throw new AutomationError("NOT_PENDING", `Proposal "${c.id}" isn't pending.`);
        const waits = waitsOnCategory(c);
        if (waits) throw new AutomationError("BAD_INPUT", `A box is in the new category "${waits}": accept the category first.`);
      }
      const ops = (labels: Labels) => list.flatMap((c) => currentOps(labels, c));
      ops(requireLabels());
      const before = new Set(boxesOn(requireLabels(), first));
      for (const c of list) setStatus(c.id, "accepted");
      try {
        const n = list.length;
        await applyAiEdits(() => ops(requireLabels()), {
          reason: n === 1 ? first.reason : `${n} boxes on frame ${first.frameIdx}`,
          client: first.client,
          ctx,
        });
      } catch (e) {
        for (const c of list) setStatus(c.id, "pending");
        throw e;
      }
      // The edits add one box each, in order.
      recordMadeBoxes(
        list.map((c) => c.id),
        boxesOn(requireLabels(), first).filter((b) => !before.has(b)),
      );
    },

    acceptFrame: async (entries, ctx) => {
      if (entries.length === 0) return;
      const list = entries.map((e) => ({ c: find(e.id), nodes: e.nodes }));
      const first = list[0].c;
      for (const { c } of list) {
        if (c.kind !== "instance" || c.video !== first.video || c.frameIdx !== first.frameIdx) {
          throw new AutomationError("BAD_INPUT", "acceptFrame takes new instances of one frame.");
        }
        if (changeState(c) !== "pending") throw new AutomationError("NOT_PENDING", `Proposal "${c.id}" isn't pending.`);
      }
      const ops = (labels: Labels) => list.flatMap(({ c, nodes }) => keepOnlyOps(currentOps(labels, c), nodes));
      ops(requireLabels());
      const before = new Set(userInstancesOn(requireLabels(), first));
      for (const { c } of list) setStatus(c.id, "accepted");
      try {
        const n = list.length;
        await applyAiEdits(() => ops(requireLabels()), {
          reason: `${n} pose${n === 1 ? "" : "s"} on frame ${first.frameIdx}`,
          client: first.client,
          ctx,
        });
      } catch (e) {
        for (const { c } of list) setStatus(c.id, "pending");
        throw e;
      }
      // The edits add one instance each, in order.
      recordMade(
        list.map(({ c }) => c.id),
        userInstancesOn(requireLabels(), first).filter((i) => !before.has(i)),
      );
    },

    reject: (id) => {
      const c = find(id);
      const st = changeState(c);
      if (st !== "pending" && st !== "outdated") throw new AutomationError("NOT_PENDING", `Proposal "${id}" was already ${st}.`);
      set({ changes: get().changes.map((x) => (x.id === id ? { ...x, status: "rejected" as const, made: undefined, madeBox: undefined } : x)) });
    },

    boxPicks: {},
    setBoxPicked: (id, on) => set({ boxPicks: { ...get().boxPicks, [id]: on } }),
    setBoxCategory: (id, category) => {
      const c = get().changes.find((x) => x.id === id);
      const op = c ? boxOp(c) : null;
      const labels = useAppStore.getState().labels;
      const name = category.trim();
      if (!c || !op || c.status !== "pending" || !labels || (name && !projectCategories(labels).includes(name))) return;
      const next: AiChange = { ...c, ops: [{ ...op, category: name }], needsCategory: undefined };
      try {
        next.summary = planEdits(labels, currentOps(labels, next)).summary;
      } catch {
        // Outdated for another reason: keep what it said.
      }
      set({ changes: get().changes.map((x) => (x.id === id ? next : x)) });
    },
    labelingMode: "pose",
    setLabelingMode: (labelingMode) => set({ labelingMode }),

    picks: {},
    setPicked: (c, node, on) => {
      const now = pickedNodes(c, get().threshold, get().picks);
      const next = on ? [...new Set([...now, node])] : now.filter((n) => n !== node);
      set({ picks: { ...get().picks, [c.id]: next } });
    },
    moveProposalNode: (id, node, xy) => {
      const c = get().changes.find((x) => x.id === id);
      const op = c?.ops[0];
      if (!c || c.status !== "pending" || op?.op !== "add_instance" || !(node in op.nodes)) return;
      const moved: AiChange = {
        ...c,
        ops: [{ ...op, nodes: { ...op.nodes, [node]: [xy[0], xy[1]] } }],
        edited: c.edited?.includes(node) ? c.edited : [...(c.edited ?? []), node],
      };
      const picks = get().picks[id];
      set({
        changes: get().changes.map((x) => (x.id === id ? moved : x)),
        // Moved = wanted: keep it if the user had picked nodes by hand.
        ...(picks && !picks.includes(node) ? { picks: { ...get().picks, [id]: [...picks, node] } } : {}),
      });
    },
    setNodeHidden: (id, node, hidden) => {
      const c = get().changes.find((x) => x.id === id);
      const op = c?.ops[0];
      if (!c || c.status !== "pending" || op?.op !== "add_instance" || op.nodes[node] == null) return;
      const now = new Set(op.hidden ?? []);
      if (hidden === now.has(node)) return;
      if (hidden) now.add(node);
      else now.delete(node);
      const next: AiChange = { ...c, ops: [{ ...op, hidden: [...now] }] };
      set({ changes: get().changes.map((x) => (x.id === id ? next : x)) });
    },
    setAllPicked: (c, on) => set({ picks: { ...get().picks, [c.id]: on ? placedNodes(c) : [] } }),
    hover: null,
    setHover: (hover) => {
      const h = get().hover;
      if (h?.id !== hover?.id || h?.node !== hover?.node) set({ hover });
    },

    clear: () => {
      if (get().changes.length > 0 || get().open) set({ changes: [], open: false, picks: {}, boxPicks: {}, hover: null });
    },
  };
});

// Changes point at instances in one project: drop them when another loads.
useAppStore.subscribe((s, prev) => {
  if (s.labels !== prev.labels) useAiChangeStore.getState().clear();
});
