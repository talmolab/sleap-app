/**
 * AI apps' proposed label changes beyond QC fixes and prediction corrections:
 * a new instance, a track fix, deleting instances, frames to label. Each is a
 * list of edits (automation/edits.ts) the user accepts or rejects in the "AI
 * suggested changes" dialog; accepting applies them as one undo step
 * "<AI app>: <reason>". A proposal whose instances changed since is outdated
 * and can't be accepted. In memory only; dropped when another project loads.
 */
import { create } from "zustand";
import type { CommandContext } from "@/commands/CommandContext";
import { AutomationError } from "@/automation/errors";
import { applyAiEdits, planEdits, type EditOp } from "@/automation/edits";
import { useAppStore } from "@/stores/appStore";

export type ChangeKind = "instance" | "track_fix" | "delete" | "frames_to_label";

export interface AiChange {
  id: string;
  kind: ChangeKind;
  ops: EditOp[];
  reason: string;
  /** What it does, one line per edit. */
  summary: string[];
  /** Where to show it (its first frame). */
  videoIdx: number;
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

/** Where a change stands now: pending ones whose instances changed are outdated. */
export function changeState(c: AiChange): ChangeStanding {
  if (c.status !== "pending") return c.status;
  const labels = useAppStore.getState().labels;
  if (!labels) return "outdated";
  try {
    planEdits(labels, c.ops);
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
      const first = plan.frames[0] ?? { videoIdx: 0, frameIdx: 0 };
      const change: AiChange = {
        id: `c${++seq}`,
        kind,
        ops,
        reason,
        summary: plan.summary,
        videoIdx: first.videoIdx,
        frameIdx: first.frameIdx,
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
        throw new AutomationError("OUTDATED", `The labels changed after ${c.client || "the AI app"}'s suggestion, so it can't be applied. Ask it to look again.`);
      }
      if (st !== "pending") throw new AutomationError("NOT_PENDING", `Proposal "${id}" was already ${st}.`);
      // Mark first so a double click can't apply it twice.
      setStatus(id, "accepted");
      try {
        await applyAiEdits(c.ops, { reason: c.reason, client: c.client, ctx });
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
