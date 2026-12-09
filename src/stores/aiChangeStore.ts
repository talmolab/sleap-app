/**
 * AI apps' proposed label changes beyond QC fixes and prediction corrections:
 * a new instance, a track fix, deleting instances, frames to label. Each is a
 * list of edits (automation/edits.ts) the user accepts or rejects in the "AI
 * suggested changes" dialog; accepting applies them as one undo step
 * "<AI app>: <reason>". A proposal whose instances changed since, or whose
 * video was removed, is outdated and can't be accepted; one whose video only
 * moved in the list follows it. In memory only; dropped when another project
 * loads.
 */
import { create } from "zustand";
import type { CommandContext } from "@/commands/CommandContext";
import { AutomationError } from "@/automation/errors";
import { applyAiEdits, editVideos, planEdits, renumberEdits, type EditOp } from "@/automation/edits";
import { requireLabels } from "@/automation/qcFlags";
import { useAppStore } from "@/stores/appStore";
import type { Labels, Video } from "@/types";

export type ChangeKind = "instance" | "track_fix" | "delete" | "frames_to_label";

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
  /** Where to show it (its first frame). */
  video: Video;
  frameIdx: number;
  client?: string;
  status: "pending" | "accepted" | "rejected";
}

export type ChangeStanding = AiChange["status"] | "outdated";

interface AiChangeState {
  changes: AiChange[];
  /** The review dialog is open. */
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Check the edits and store them as a pending proposal (throws if they can't apply). */
  propose: (kind: ChangeKind, ops: EditOp[], reason: string, client?: string) => AiChange;
  accept: (id: string, ctx?: CommandContext) => Promise<void>;
  reject: (id: string) => void;
  clear: () => void;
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

    propose: (kind, ops, reason, client) => {
      const labels = useAppStore.getState().labels;
      if (!labels) throw new AutomationError("NO_PROJECT", "No project is open in SLEAP. Open one first.");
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
      };
      set({ changes: [...get().changes, change] });
      return change;
    },

    accept: async (id, ctx) => {
      const c = find(id);
      const st = changeState(c);
      if (st === "outdated") {
        throw new AutomationError("OUTDATED", `The labels or videos changed after ${c.client || "the AI app"}'s suggestion, so it can't be applied. Ask it to look again.`);
      }
      if (st !== "pending") throw new AutomationError("NOT_PENDING", `Proposal "${id}" was already ${st}.`);
      // Mark first so a double click can't apply it twice.
      setStatus(id, "accepted");
      try {
        await applyAiEdits(() => currentOps(requireLabels(), c), { reason: c.reason, client: c.client, ctx });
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
