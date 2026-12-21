/**
 * "AI suggested changes": the list of the new instances, new boxes (and box
 * categories), track fixes, deletions, frames to label and keypoint
 * descriptions AI apps proposed. Each shows who proposed
 * it, why, and what it will do; Go to closes the dialog to show it on its frame
 * (a new instance as a dashed ghost there), Accept applies it as one undo step,
 * Reject drops it.
 *
 * New instances may come with how sure the AI app is of each node. Nodes below
 * the threshold (set in the AI labeling panel) are listed as unsure, and
 * "Least sure first" puts the proposals that most need a look at the top.
 * Reviewing proposed poses node by node happens in the AI labeling panel
 * (AiLabelingPanel.tsx); this list is everything at once, by kind.
 */
import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { selfNamed } from "@/automation/clients";
import {
  changeNow,
  changeState,
  pendingInstances,
  leastSure,
  pendingBoxes,
  unsureNodes,
  useAiChangeStore,
  waitsOnCategory,
  type AiChange,
} from "@/stores/aiChangeStore";
import { proposedBoxColor } from "@/hooks/useAiBoxProposals";
import { newCategoryColor } from "@/lib/boxCategories";
import { useAppStore } from "@/stores/appStore";
import { toast } from "@/lib/notify";
import { startBoxReview, startReview } from "@/lib/aiReview";

const KIND_LABEL: Record<AiChange["kind"], string> = {
  instance: "New instance",
  track_fix: "Track fix",
  delete: "Delete",
  frames_to_label: "Frames to label",
  protocol: "Keypoint descriptions",
  skeleton: "Skeleton",
  box: "New box",
  box_category: "New box category",
};

/** Show the change's first frame. */
export function goToChange(c: AiChange): void {
  const app = useAppStore.getState();
  const { video } = c;
  if (!video || !app.labels?.videos.includes(video)) return;
  if (app.video !== video) app.setVideo(video);
  useAppStore.getState().setFrameIdx(c.frameIdx);
}

/** Accept one change, reporting a failure as a toast. */
export async function acceptChange(c: AiChange): Promise<boolean> {
  try {
    await useAiChangeStore.getState().accept(c.id);
    return true;
  } catch (e) {
    toast.error((e as Error).message);
    return false;
  }
}

/** "tail_tip 0.40, ear_L 0.55" for a change's unsure nodes. */
export function unsureText(c: AiChange, threshold: number): string {
  return unsureNodes(c, threshold)
    .map((n) => (c.confidence && n in c.confidence ? `${n} ${c.confidence[n].toFixed(2)}` : `${n} (no confidence)`))
    .join(", ");
}

/**
 * A proposed box (or new box category) as a small dashed box in its category's
 * color, as it is drawn on the video: the category, and for a box how sure the
 * AI app is and whether it waits on a new category.
 */
function ProposedBoxChip({ c }: { c: AiChange }) {
  const labels = useAppStore((s) => s.labels);
  const op = c.ops[0];
  const name = op?.op === "add_box" ? op.category || "(no category)" : op?.op === "add_box_category" ? op.name : "";
  const color =
    c.kind === "box" ? proposedBoxColor(c, labels) : op?.op === "add_box_category" ? (op.color ?? newCategoryColor(labels, op.name)) : "#38bdf8";
  const waits = waitsOnCategory(c, labels);
  return (
    <div className="mt-1 flex items-center gap-1.5 text-[11px]" data-testid="ai-change-box">
      <span className="inline-block h-3.5 w-5 rounded-[2px] border-2 border-dashed" style={{ borderColor: color }} aria-hidden />
      <span style={{ color }}>{name}</span>
      {c.boxConfidence !== undefined && <span className="tabular-nums text-muted-foreground">{c.boxConfidence.toFixed(2)}</span>}
      {waits && <span className="text-amber-500">waits on the new category "{waits}"</span>}
    </div>
  );
}

type Order = "newest" | "least_sure";

export function AiChangesDialog() {
  const open = useAiChangeStore((s) => s.open);
  const changes = useAiChangeStore((s) => s.changes);
  const threshold = useAiChangeStore((s) => s.threshold);
  // An edit can make a change outdated.
  useAppStore((s) => s.editSeq);
  const [busy, setBusy] = useState<string | null>(null);
  const [order, setOrder] = useState<Order>("newest");
  const setOpen = useAiChangeStore((s) => s.setOpen);
  const list = [...changes].reverse();
  if (order === "least_sure") {
    // Pending first, then by least sure node (no confidence given = last among them), then newest.
    const rank = (c: AiChange) => (changeState(c) === "pending" ? 0 : 1);
    const sure = (c: AiChange) => leastSure(c) ?? 2;
    list.sort((a, b) => rank(a) - rank(b) || sure(a) - sure(b));
  }
  const hasConfidence = changes.some((c) => c.kind === "instance" && c.confidence);

  const accept = async (c: AiChange) => {
    setBusy(c.id);
    try {
      await acceptChange(c);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-lg" data-testid="ai-changes">
        <DialogHeader>
          <DialogTitle>AI suggested changes</DialogTitle>
          <DialogDescription>
            Nothing changes until you accept. Each accepted change is one Undo step. Review proposed poses on the video from the AI labeling
            panel.
          </DialogDescription>
        </DialogHeader>
        {hasConfidence && (
          <div className="flex items-center gap-2 text-[11px]">
            <select
              value={order}
              onChange={(e) => setOrder(e.target.value as Order)}
              className="h-6 rounded border border-border bg-background px-1"
              data-testid="ai-changes-order"
            >
              <option value="newest">Newest first</option>
              <option value="least_sure">Least sure first</option>
            </select>
          </div>
        )}
        {list.length === 0 && <p className="text-xs text-muted-foreground">No suggestions yet.</p>}
        <div className="max-h-[60vh] space-y-2 overflow-y-auto">
          {list.map((c) => {
            const st = changeState(c);
            const now = changeNow(c);
            const unsure = st === "pending" ? unsureText(c, threshold) : "";
            return (
              <div key={c.id} className="rounded border border-border p-2 text-xs" data-testid="ai-change">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{KIND_LABEL[c.kind]}</span>
                  <span className="text-muted-foreground">
                    by {selfNamed(c.client)}
                    {c.video && <> · {now.videoIdx === null ? "removed video" : `video ${now.videoIdx}`} frame {c.frameIdx}</>}
                  </span>
                  <span className={`ml-auto ${st === "pending" ? "text-sky-400" : st === "outdated" ? "text-amber-500" : "text-muted-foreground"}`}>
                    {st}
                  </span>
                </div>
                <p className="mt-1">{c.reason}</p>
                <ul className="mt-1 list-disc pl-4 text-[11px] text-muted-foreground">
                  {now.summary.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
                {c.protocol && (
                  <dl className="mt-1 space-y-0.5 text-[11px]" data-testid="ai-change-protocol">
                    {Object.entries(c.protocol.descriptions).map(([node, text]) => (
                      <div key={node}>
                        <dt className="inline font-medium">{node}: </dt>
                        <dd className="inline text-muted-foreground">{text || "(remove)"}</dd>
                      </div>
                    ))}
                    {c.protocol.notes !== undefined && (
                      <div>
                        <dt className="inline font-medium">Notes: </dt>
                        <dd className="inline text-muted-foreground">{c.protocol.notes || "(clear)"}</dd>
                      </div>
                    )}
                  </dl>
                )}
                {(c.kind === "box" || c.kind === "box_category") && <ProposedBoxChip c={c} />}
                {unsure && (
                  <p className="mt-1 text-[11px] text-rose-400" data-testid="ai-change-unsure">
                    Unsure: {unsure}
                  </p>
                )}
                <div className="mt-1.5 flex gap-1.5">
                  {c.video && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 text-[11px]"
                      onClick={() => {
                        goToChange(c);
                        // Out of the way, so the frame (and a new instance's ghost) shows.
                        setOpen(false);
                      }}
                    >
                      Go to
                    </Button>
                  )}
                  {st === "pending" && (
                    <>
                      <Button size="sm" className="h-6 text-[11px]" disabled={busy !== null} onClick={() => void accept(c)}>
                        Accept
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 text-[11px]"
                        disabled={busy !== null}
                        onClick={() => useAiChangeStore.getState().reject(c.id)}
                      >
                        Reject
                      </Button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// "<AI app> suggested N changes" toast, once an AI app pauses.
const TOAST_DELAY_MS = 1500;
let timer: ReturnType<typeof setTimeout> | null = null;

useAiChangeStore.subscribe((s, prev) => {
  if (typeof window === "undefined" || s.changes.length <= prev.changes.length) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    const st = useAiChangeStore.getState();
    if (st.open) return;
    const pending = st.changes.filter((c) => changeState(c) === "pending");
    if (pending.length === 0) return;
    const who = new Set(pending.map((c) => selfNamed(c.client)));
    toast.info(`${who.size === 1 ? [...who][0] : "AI apps"} suggested ${pending.length} change${pending.length === 1 ? "" : "s"}`, {
      id: "ai-changes",
      description: "Nothing changes until you accept them.",
      duration: 15_000,
      // Proposed poses and boxes are reviewed in the AI labeling panel; anything else in the list.
      action: {
        label: "Review",
        onClick: () => {
          const all = useAiChangeStore.getState().changes;
          if (pendingInstances(all).length > 0) startReview();
          else if (pendingBoxes(all).length > 0 || all.some((x) => x.kind === "box_category" && changeState(x) === "pending")) startBoxReview();
          else useAiChangeStore.getState().setOpen(true);
        },
      },
    });
  }, TOAST_DELAY_MS);
});
