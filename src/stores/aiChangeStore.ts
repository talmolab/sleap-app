/**
 * AI agents' proposed label changes beyond QC fixes and prediction corrections:
 * a new instance, a track fix, deleting instances, frames to label. Each is a
 * list of edits (automation/edits.ts) the user accepts or rejects in the "AI
 * suggested changes" dialog; accepting applies them as one undo step
 * "<AI agent>: <reason>". A proposal whose instances changed since, or whose
 * video was removed, is outdated and can't be accepted; one whose video only
 * moved in the list follows it. In memory only; dropped when another project
 * loads.
 *
 * A new instance may say how sure the AI agent is of each node (0–1). Nodes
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
 */
import { create } from "zustand";
import type { CommandContext } from "@/commands/CommandContext";
import { AutomationError } from "@/automation/errors";
import { applyAiEdits, editVideos, planEdits, renumberEdits, type EditOp } from "@/automation/edits";
import { requireLabels } from "@/automation/qcFlags";
import { useAppStore } from "@/stores/appStore";
import { useLabelingProtocolStore } from "@/stores/labelingProtocolStore";
import type { Instance, Labels, Skeleton, Video } from "@/types";
import { poseFingerprint } from "@/stores/proposalStore";

export type ChangeKind = "instance" | "track_fix" | "delete" | "frames_to_label" | "protocol" | "skeleton";

/** A skeleton an AI agent proposes for a project whose skeleton has no nodes yet. */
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

/** Below this, a node the AI agent placed is "unsure" (the paper's example threshold). */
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
  /** A new instance: node name → how sure the AI agent is of that node (0–1). */
  confidence?: Record<string, number>;
  /**
   * A new instance: whether SLEAP was offering the user's labeled frames as
   * examples when it was proposed (examplesOffered). Without them an AI agent's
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
}

export interface ProposeExtras {
  confidence?: Record<string, number>;
  protocol?: ProtocolChange;
  skeleton?: SkeletonDraft;
}

/** Whether the project's skeleton has no nodes yet (what a skeleton proposal needs). */
export function skeletonIsEmpty(labels: Labels | null | undefined): boolean {
  const sk = labels?.skeletons[0];
  return !!labels && (!sk || sk.nodes.length === 0);
}

/**
 * Whether get_skeleton is offering the user's labeled frames to AI agents as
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
 * A new instance's placed nodes the AI agent is unsure of: below `threshold`, or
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

/**
 * Whether an accepted new instance was undone: the instance it made isn't on
 * its frame any more, and no instance there has the pose it was made with
 * (Redo brings back an equal pose, as a new object).
 */
export function wasUndone(c: AiChange, labels: Labels | null = useAppStore.getState().labels): boolean {
  if (c.status !== "accepted" || c.kind !== "instance" || !c.made || !labels) return false;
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
      const plan = planEdits(labels, ops);
      const videos = editVideos(labels, ops);
      const first = plan.frames[0];
      const change: AiChange = {
        id: `c${++seq}`,
        kind,
        ops,
        videos,
        reason,
        summary: plan.summary,
        // No frame when there's nothing to do (frames already suggested); every edit names a video.
        video: first ? labels.videos[first.videoIdx] : [...videos.values()][0],
        frameIdx: first?.frameIdx ?? 0,
        client,
        status: "pending",
        ...(extras?.confidence ? { confidence: extras.confidence } : {}),
        ...(kind === "instance" ? { withExamples: examplesOffered(labels) } : {}),
      };
      set({ changes: [...get().changes, change] });
      return change;
    },

    accept: async (id, ctx, opts) => {
      const c = find(id);
      const st = changeState(c);
      if (st === "outdated") {
        throw new AutomationError("OUTDATED", `The labels or videos changed after ${c.client || "the AI agent"}'s suggestion, so it can't be applied. Ask it to look again.`);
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
      const ops = (labels: Labels) => {
        const now = currentOps(labels, c);
        return opts?.nodes ? keepOnlyOps(now, opts.nodes) : now;
      };
      // Fail before marking it accepted when nothing is picked.
      ops(requireLabels());
      const before = new Set(userInstancesOn(requireLabels(), c));
      // Mark first so a double click can't apply it twice.
      setStatus(id, "accepted");
      try {
        await applyAiEdits(() => ops(requireLabels()), { reason: c.reason, client: c.client, ctx });
      } catch (e) {
        setStatus(id, "pending");
        throw e;
      }
      if (c.kind === "instance") recordMade([id], userInstancesOn(requireLabels(), c).filter((i) => !before.has(i)));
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
      set({ changes: get().changes.map((x) => (x.id === id ? { ...x, status: "rejected" as const, made: undefined } : x)) });
    },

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
      if (get().changes.length > 0 || get().open) set({ changes: [], open: false, picks: {}, hover: null });
    },
  };
});

// Changes point at instances in one project: drop them when another loads.
useAppStore.subscribe((s, prev) => {
  if (s.labels !== prev.labels) useAiChangeStore.getState().clear();
});
