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
 * below the review threshold are "unsure": the dialog and the canvas mark
 * them, the list can put the least sure first, and "Accept sure nodes" leaves
 * the unsure ones unplaced for the user to place.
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
import type { Labels, Skeleton, Video } from "@/types";

export type ChangeKind = "instance" | "track_fix" | "delete" | "frames_to_label" | "protocol";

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
  /** A protocol change: the descriptions it sets. */
  protocol?: ProtocolChange;
}

export interface ProposeExtras {
  confidence?: Record<string, number>;
  protocol?: ProtocolChange;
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
  /** Apply it. With `onlySure`, a new instance's unsure nodes are left unplaced. */
  accept: (id: string, ctx?: CommandContext, opts?: { onlySure?: boolean }) => Promise<void>;
  reject: (id: string) => void;
  clear: () => void;
}

/** The nodes a new instance places (not null), by name. */
function placedNodes(c: AiChange): string[] {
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
  return placedNodes(c).filter((n) => !(n in conf) || conf[n] < threshold);
}

/** Pending new instances, in video then frame order: what reviewing on the frame goes through. */
export function pendingInstances(changes: readonly AiChange[]): AiChange[] {
  const videos = useAppStore.getState().labels?.videos ?? [];
  return changes
    .filter((c) => c.kind === "instance" && c.video && changeState(c) === "pending")
    .sort((a, b) => videos.indexOf(a.video!) - videos.indexOf(b.video!) || a.frameIdx - b.frameIdx);
}

/** Whether "Sure nodes only" would keep something: some placed nodes are unsure, not all. */
export function canAcceptSureOnly(c: AiChange, threshold: number): boolean {
  const n = unsureNodes(c, threshold).length;
  return n > 0 && n < placedNodes(c).length;
}

/** The lowest confidence among a new instance's placed nodes (missing = 0), or null with none given. */
export function leastSure(c: AiChange): number | null {
  if (!c.confidence) return null;
  const placed = placedNodes(c);
  if (placed.length === 0) return null;
  return Math.min(...placed.map((n) => c.confidence?.[n] ?? 0));
}

/** The edits without the unsure nodes (they stay unplaced). Throws if no sure node is left. */
function onlySureOps(ops: EditOp[], c: AiChange, threshold: number): EditOp[] {
  const unsure = new Set(unsureNodes(c, threshold));
  return ops.map((op) => {
    if (op.op !== "add_instance") return op;
    const nodes = Object.fromEntries(Object.entries(op.nodes).filter(([k]) => !unsure.has(k)));
    if (!Object.values(nodes).some((v) => v !== null)) {
      throw new AutomationError("BAD_INPUT", "Every node it placed is unsure, so nothing would be left. Accept it whole, or reject it.");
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

/** Where a change stands now: pending ones whose instances changed, or whose video is gone, are outdated. */
export function changeState(c: AiChange): ChangeStanding {
  if (c.status !== "pending") return c.status;
  const labels = useAppStore.getState().labels;
  if (!labels) return "outdated";
  if (c.kind === "protocol") return "pending";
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
      if (c.kind === "protocol" && c.protocol) {
        const p = c.protocol;
        useLabelingProtocolStore.getState().update(p.skeleton, p.descriptions, p.notes);
        setStatus(id, "accepted");
        return;
      }
      const threshold = get().threshold;
      const ops = (labels: Labels) => {
        const now = currentOps(labels, c);
        return opts?.onlySure ? onlySureOps(now, c, threshold) : now;
      };
      // Fail before marking it accepted when nothing sure is left.
      ops(requireLabels());
      // Mark first so a double click can't apply it twice.
      setStatus(id, "accepted");
      try {
        await applyAiEdits(() => ops(requireLabels()), { reason: c.reason, client: c.client, ctx });
      } catch (e) {
        setStatus(id, "pending");
        throw e;
      }
    },

    reject: (id) => {
      const c = find(id);
      if (c.status !== "pending") throw new AutomationError("NOT_PENDING", `Proposal "${id}" was already ${c.status}.`);
      setStatus(id, "rejected");
    },

    clear: () => {
      if (get().changes.length > 0 || get().open) set({ changes: [], open: false });
    },
  };
});

// Changes point at instances in one project: drop them when another loads.
useAppStore.subscribe((s, prev) => {
  if (s.labels !== prev.labels) useAiChangeStore.getState().clear();
});
