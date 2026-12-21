/**
 * The AI labeling panel's Box labeling mode: an AI app proposes bounding
 * boxes with categories (propose_boxes), and the user reviews them here,
 * frame by frame, as with proposed poses.
 *
 *  - New categories first: a box in a category the project doesn't have waits
 *    on that category's own proposal, shown at the top to accept or reject.
 *  - Review, the frame on screen: each proposed box, one row each — a
 *    checkbox (keep it), its category (a dropdown of the project's, to correct
 *    it), how sure the AI app is (a bar and the number, rose below the
 *    threshold; unsure boxes start unticked) and its reason. The boxes are
 *    drawn dashed on the video in their category's color. Accept selected &
 *    next (A) adds the ticked boxes as one undo step and drops the rest;
 *    Reject all & next (X) drops them all; ‹ › move between frames with boxes.
 *  - With nothing to review: the prompt to copy into the AI app's chat, and
 *    the frames it would work through (Suggestions).
 */
import { useState } from "react";
import { ChevronLeft, ChevronRight, TriangleAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { selfNamed } from "@/automation/clients";
import { useAppStore } from "@/stores/appStore";
import {
  boxOp,
  boxPicked,
  boxUnsure,
  changeState,
  useAiChangeStore,
  waitsOnCategory,
  type AiChange,
} from "@/stores/aiChangeStore";
import { newCategoryColor, projectCategories } from "@/lib/boxCategories";
import { proposedBoxColor } from "@/hooks/useAiBoxProposals";
import { acceptChange } from "@/components/dialogs/AiChangesDialog";
import { boxProposalsOn, boxReviewFrames, decideBoxFrameAndNext, goToBoxNeighbour } from "@/lib/aiReview";
import { CopyPrompt, FramesBanner, useWorkingApp, Working } from "./aiLabelingCommon";
import type { Labels } from "@/types";

/** A dashed swatch in a box's color, as it is drawn on the video. */
function Swatch({ color }: { color: string }) {
  return <span className="inline-block h-3 w-4 shrink-0 rounded-[2px] border-2 border-dashed" style={{ borderColor: color }} aria-hidden />;
}

/** A new box category the AI app proposes, to accept (it joins the project's list) or reject. */
function CategoryProposal({ c }: { c: AiChange }) {
  const labels = useAppStore((s) => s.labels);
  const changes = useAiChangeStore((s) => s.changes);
  const op = c.ops[0];
  if (op?.op !== "add_box_category") return null;
  const color = op.color ?? newCategoryColor(labels, op.name);
  const using = changes.filter((x) => x.kind === "box" && x.needsCategory === op.name && changeState(x) === "pending").length;
  return (
    <div className="space-y-1 border-b border-border/60 px-2.5 py-2 text-xs" data-testid="ai-box-category-proposal">
      <div className="flex items-center gap-1.5">
        <Swatch color={color} />
        <span className="font-medium">New category "{op.name}"</span>
        <span className="text-muted-foreground">from {selfNamed(c.client)}</span>
      </div>
      <p className="text-muted-foreground">
        {using} proposed box{using === 1 ? " uses" : "es use"} it. Accept it to add it to the project's box categories; rejecting it drops{" "}
        {using === 1 ? "that box" : "those boxes"} too.
      </p>
      <div className="flex gap-1">
        <Button size="xs" onClick={() => void acceptChange(c)} data-testid="ai-box-category-accept">
          Accept
        </Button>
        <Button variant="ghost" size="xs" onClick={() => useAiChangeStore.getState().reject(c.id)} data-testid="ai-box-category-reject">
          Reject
        </Button>
      </div>
    </div>
  );
}

/** One proposed box: keep it, its category, how sure the AI app is. */
function BoxRow({ c, labels }: { c: AiChange; labels: Labels }) {
  const threshold = useAiChangeStore((s) => s.threshold);
  const picks = useAiChangeStore((s) => s.boxPicks);
  const op = boxOp(c);
  if (!op) return null;
  const store = useAiChangeStore.getState();
  const waits = waitsOnCategory(c, labels);
  const picked = boxPicked(c, threshold, picks);
  const unsure = boxUnsure(c, threshold);
  const categories = projectCategories(labels);
  const conf = c.boxConfidence;
  return (
    <li className="space-y-0.5 rounded py-0.5" data-testid="ai-box">
      <div className="flex items-center gap-1.5">
        <input
          type="checkbox"
          className="h-3.5 w-3.5"
          checked={picked}
          disabled={!!waits}
          onChange={(e) => store.setBoxPicked(c.id, e.target.checked)}
          aria-label={`Keep the ${op.category || "uncategorized"} box`}
          title={waits ? `Accept the new category "${waits}" first` : picked ? "Untick to drop it" : "Tick to keep it"}
          data-testid="ai-box-keep"
        />
        <Swatch color={proposedBoxColor(c, labels)} />
        {waits ? (
          <span className="w-24 truncate text-amber-500" title={`Waits on the new category "${waits}"`}>
            {waits} (new)
          </span>
        ) : (
          <select
            className="h-5 w-24 rounded border border-border bg-background px-0.5 text-xs"
            value={op.category ?? ""}
            onChange={(e) => store.setBoxCategory(c.id, e.target.value)}
            aria-label="Category"
            data-testid="ai-box-category"
          >
            <option value="">(none)</option>
            {categories.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        )}
        {conf !== undefined ? (
          <>
            <span className="h-1.5 flex-1 overflow-hidden rounded bg-muted">
              <span className={cn("block h-full", unsure ? "bg-rose-500" : "bg-orange-400")} style={{ width: `${Math.round(conf * 100)}%` }} />
            </span>
            <span className={cn("w-8 text-right tabular-nums", unsure ? "text-rose-400" : "text-muted-foreground")} data-testid="ai-box-confidence">
              {conf.toFixed(2)}
            </span>
          </>
        ) : (
          <span className="flex-1 text-right text-muted-foreground">—</span>
        )}
        <Button
          variant="ghost"
          size="xs"
          className="h-5 w-5 shrink-0 p-0"
          aria-label="Reject this box"
          title="Reject this box"
          onClick={() => store.reject(c.id)}
        >
          <X className="h-3 w-3" />
        </Button>
      </div>
      <p className="truncate pl-5 text-muted-foreground" title={c.reason}>
        {c.reason}
      </p>
    </li>
  );
}

function BoxReview() {
  const changes = useAiChangeStore((s) => s.changes);
  const threshold = useAiChangeStore((s) => s.threshold);
  const video = useAppStore((s) => s.video);
  const frameIdx = useAppStore((s) => s.frameIdx);
  const labels = useAppStore((s) => s.labels);
  // An edit can make a proposal outdated.
  useAppStore((s) => s.editSeq);
  const [busy, setBusy] = useState(false);
  const working = useWorkingApp();
  if (!labels) return null;
  const frames = boxReviewFrames(changes);
  const here = boxProposalsOn(changes, video, frameIdx);

  if (frames.length === 0) {
    const suggested = labels.suggestions.length;
    return (
      <div className="space-y-2 px-2.5 py-3 text-xs" data-testid="ai-box-review-empty">
        {working && <Working label={working} />}
        <p className="font-medium">No boxes to review</p>
        <p className="text-muted-foreground">
          Copy the prompt into your AI app's chat: it boxes the objects on {suggested > 0 ? `the ${suggested} suggested frame${suggested === 1 ? "" : "s"}` : "the suggested frames"}{" "}
          with your categories, and its boxes show up here, one frame at a time.
        </p>
        <CopyPrompt name="label-boxes" primary>
          Copy box labeling prompt
        </CopyPrompt>
      </div>
    );
  }

  const decide = async (action: "accept" | "reject") => {
    setBusy(true);
    try {
      await decideBoxFrameAndNext(action);
    } finally {
      setBusy(false);
    }
  };
  const kept = here.filter((c) => boxPicked(c, threshold, useAiChangeStore.getState().boxPicks)).length;
  const waiting = here.filter((c) => waitsOnCategory(c, labels)).length;

  return (
    <div className="space-y-2 px-2.5 py-2 text-xs" data-testid="ai-box-review">
      {working && <Working label={working} />}
      <div className="flex items-center gap-1">
        <span className="font-medium">Frame {frameIdx}</span>
        <span className="text-muted-foreground" data-testid="ai-box-review-status">
          · {frames.length} frame{frames.length === 1 ? "" : "s"} to review
        </span>
        <Button variant="ghost" size="xs" className="ml-auto h-6 w-6 p-0" aria-label="Previous frame with boxes" onClick={() => goToBoxNeighbour(-1)}>
          <ChevronLeft className="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="xs" className="h-6 w-6 p-0" aria-label="Next frame with boxes" onClick={() => goToBoxNeighbour(1)}>
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
      {here.length === 0 ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          No proposed boxes on this frame.
          <Button variant="subtle" size="xs" onClick={() => goToBoxNeighbour(1)}>
            Go to next
          </Button>
        </div>
      ) : (
        <>
          <ul className="space-y-1">
            {here.map((c) => (
              <BoxRow key={c.id} c={c} labels={labels} />
            ))}
          </ul>
          {waiting > 0 && (
            <p className="flex items-start gap-1.5 text-muted-foreground" data-testid="ai-box-waiting">
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
              {waiting} box{waiting === 1 ? " is" : "es are"} in a new category: accept it above first. Accepting this frame leaves{" "}
              {waiting === 1 ? "it" : "them"} for later.
            </p>
          )}
          <div className="flex gap-1 pt-1">
            <Button size="xs" disabled={busy} onClick={() => void decide("accept")} data-testid="ai-box-accept-next">
              Accept {kept} selected &amp; next <kbd className="ml-1 opacity-60">A</kbd>
            </Button>
            <Button variant="ghost" size="xs" disabled={busy} onClick={() => void decide("reject")} data-testid="ai-box-reject-next">
              Reject all &amp; next <kbd className="ml-1 opacity-60">X</kbd>
            </Button>
          </div>
        </>
      )}
      <label className="flex items-center gap-1.5 pt-1 text-muted-foreground">
        Unsure below
        <input
          type="number"
          min={0}
          max={1}
          step={0.05}
          value={threshold}
          onChange={(e) => useAiChangeStore.getState().setThreshold(Number(e.target.value))}
          className="h-6 w-16 rounded border border-border bg-transparent px-1 text-foreground"
          data-testid="ai-box-threshold"
          aria-label="Unsure below"
        />
      </label>
    </div>
  );
}

/** Box labeling: new categories, the frame-by-frame review of proposed boxes, and the prompt. */
export function BoxLabeling() {
  const labels = useAppStore((s) => s.labels);
  const changes = useAiChangeStore((s) => s.changes);
  // Adding suggestions changes what the banner says.
  useAppStore((s) => s.editSeq);
  const categoryProposals = changes.filter((c) => c.kind === "box_category" && changeState(c) === "pending");
  const noFrames = !!labels && labels.suggestions.length === 0 && boxReviewFrames(changes).length === 0;
  return (
    <>
      {noFrames && <FramesBanner />}
      {categoryProposals.map((c) => (
        <CategoryProposal key={c.id} c={c} />
      ))}
      <BoxReview />
    </>
  );
}
