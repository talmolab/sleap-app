/**
 * The AI labeling panel's Segmentation mode: draw boxes, let SAM outline the
 * animals inside them while you keep drawing, then review the masks frame by
 * frame (micro-sam's box → segment → commit, with SLEAP's review).
 *
 * - **Boxes**: the box tool with SAM on (B, then the wand) queues each box.
 *   Segment sends every queued box as one batch to sleap-nn on this computer
 *   (desktop; SAM3's no-sign-in ONNX files) or the in-app WebGPU worker (the
 *   browser). Boxes drawn while a batch runs queue for the next one.
 * - **Review**: each SAM mask lands as a predicted mask on its frame. Accept &
 *   next (A) keeps the ticked ones as user masks, Reject & next (X) deletes
 *   them; ‹ › move between frames with SAM masks. Fix a mask with the brush and
 *   eraser before accepting.
 */
import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, Paintbrush, SquareDashed, TriangleAlert, WandSparkles } from "lucide-react";
import type { PredictedSegmentationMask } from "@talmolab/sleap-io.js";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { isTauri } from "@/platform";
import { useAppStore } from "@/stores/appStore";
import { clearSamQueue, runSamQueue, useSamQueueStore } from "@/lib/sam/samQueue";
import { samUsesSleapNn } from "@/lib/sam/samSetup";
import {
  SAM_UNSURE,
  decideSamFrameAndNext,
  goToSamNeighbour,
  isPicked,
  samMasksOn,
  samReviewFrames,
  useSamReviewStore,
} from "@/lib/sam/samReview";

/** "12 boxes on 5 frames". */
export function boxesOnFrames(boxes: number, frames: number): string {
  return `${boxes} box${boxes === 1 ? "" : "es"} on ${frames} frame${frames === 1 ? "" : "s"}`;
}

/** m:ss since `t`. */
function elapsed(t: number, now: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Where SAM runs, and the switch on desktop. */
function Backend() {
  const choice = useAppStore((s) => s.samBackendChoice);
  const sleapNn = samUsesSleapNn(choice);
  return (
    <div className="space-y-1 text-muted-foreground" data-testid="sam-backend">
      <p>
        SAM runs {sleapNn ? <>with <b className="text-foreground">sleap-nn on this computer</b> (SAM3, no sign-in)</> : <>in <b className="text-foreground">this app</b> (WebGPU)</>}.
      </p>
      {isTauri && (
        <div className="inline-flex rounded-md border" role="group" aria-label="Where SAM runs">
          {(["sleap-nn", "webgpu"] as const).map((c) => (
            <Button
              key={c}
              variant={choice === c ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={choice === c}
              onClick={() => useAppStore.getState().set("samBackendChoice", c)}
            >
              {c === "sleap-nn" ? "sleap-nn" : "In the app (WebGPU)"}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The boxes: draw, queue, Segment, and the batch running. */
function Boxes() {
  const labels = useAppStore((s) => s.labels);
  const bboxDrawMode = useAppStore((s) => s.bboxDrawMode);
  const samForBoxes = useAppStore((s) => s.samForBoxes);
  const autoRun = useAppStore((s) => s.samAutoRun);
  const { queued, batch, waitingBatches, lastError, running } = useSamQueueStore();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!batch) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [batch]);

  const drawing = bboxDrawMode && samForBoxes;
  const queuedFrames = (() => {
    const lfs = new Set<string>();
    for (const lf of labels?.labeledFrames ?? []) {
      if (lf.bboxes.some((b) => queued.has(b))) lfs.add(`${labels!.videos.indexOf(lf.video)}:${lf.frameIdx}`);
    }
    return lfs.size;
  })();
  const startDrawing = () => {
    const st = useAppStore.getState();
    if (!st.samForBoxes) st.set("samForBoxes", true);
    st.set("bboxDrawMode", !drawing);
  };

  return (
    <div className="space-y-2" data-testid="sam-boxes">
      <div className="flex items-center gap-1">
        <span className="font-medium">Boxes</span>
        <Button className="ml-auto" variant={drawing ? "default" : "outline"} size="xs" aria-pressed={drawing} onClick={startDrawing}>
          <SquareDashed /> {drawing ? "Drawing boxes" : "Draw boxes"}
        </Button>
      </div>
      {queued.size === 0 && !batch && (
        <p className="text-muted-foreground">
          Draw a box around each animal, on as many frames as you like (B, with SAM on). They wait here; Segment sends them all, and you can
          keep drawing while SAM works.
        </p>
      )}
      {queued.size > 0 && (
        <div className="flex items-center gap-1.5" data-testid="sam-queued">
          <span>{boxesOnFrames(queued.size, queuedFrames)} queued</span>
          <Button className="ml-auto" size="xs" onClick={() => runSamQueue()} data-testid="sam-segment">
            <WandSparkles /> Segment {queued.size}
          </Button>
          <Button variant="ghost" size="xs" onClick={clearSamQueue}>
            Clear
          </Button>
        </div>
      )}
      {batch && (
        <div className="flex items-center gap-1.5 text-sky-400" data-testid="sam-running">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
          Segmenting {boxesOnFrames(running.size || batch.boxes, batch.frames)} with {batch.backend}… {elapsed(batch.startedAt, now)}
          {waitingBatches > 0 && <span className="text-muted-foreground">· {waitingBatches} more batch{waitingBatches === 1 ? "" : "es"} next</span>}
        </div>
      )}
      {lastError && !batch && (
        <p className="flex items-start gap-1.5 text-amber-500" data-testid="sam-error">
          <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          {lastError}
        </p>
      )}
      <label className="flex items-center gap-1.5 text-muted-foreground">
        <input type="checkbox" checked={autoRun} onChange={(e) => useAppStore.getState().set("samAutoRun", e.target.checked)} />
        Segment as I draw (each box right away)
      </label>
    </div>
  );
}

/** One SAM mask on the frame: keep it or not, its name, and SAM's score. */
function MaskCard({ mask, index }: { mask: PredictedSegmentationMask; index: number }) {
  const picks = useSamReviewStore((s) => s.picks);
  const swatch = useAppStore((s) => s.maskSwatches[index]);
  const picked = isPicked(mask, picks);
  const unsure = mask.score < SAM_UNSURE;
  const pct = Math.round(Math.max(0, Math.min(1, mask.score)) * 100);
  return (
    <label
      className={cn("flex items-center gap-1.5 rounded border px-1.5 py-1", !picked && "opacity-60")}
      onMouseEnter={() => useAppStore.getState().set("hoveredMaskIdx", index)}
      onMouseLeave={() => useAppStore.getState().set("hoveredMaskIdx", null)}
      data-testid="sam-mask"
    >
      <input type="checkbox" checked={picked} onChange={(e) => useSamReviewStore.getState().setPicked(mask, e.target.checked)} aria-label={`Keep mask ${index + 1}`} />
      <span aria-hidden className="inline-block size-2.5 rounded-sm border border-black/20" style={{ background: swatch ? `rgb(${swatch.join(", ")})` : "transparent" }} />
      <span className="truncate">{mask.name || mask.category || `Mask ${index + 1}`}</span>
      <span className="ml-auto flex items-center gap-1 tabular-nums">
        <span className="inline-block h-1.5 w-12 overflow-hidden rounded bg-muted" aria-hidden>
          <span className={cn("block h-full", unsure ? "bg-rose-500" : "bg-emerald-500")} style={{ width: `${pct}%` }} />
        </span>
        <span className={cn(unsure && "text-rose-400")}>{mask.score.toFixed(2)}</span>
      </span>
    </label>
  );
}

/** Frame-by-frame review of SAM's masks. */
function Review() {
  const labels = useAppStore((s) => s.labels);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  const frameIdx = useAppStore((s) => s.frameIdx);
  // Masks land and are reviewed in place.
  useAppStore((s) => s.editSeq);
  useAppStore((s) => s.overlayVersion);
  const [busy, setBusy] = useState(false);
  const frames = samReviewFrames(labels);
  const here = samMasksOn(labeledFrame);
  if (frames.length === 0) {
    return <p className="text-muted-foreground" data-testid="sam-review-empty">No SAM masks to review yet.</p>;
  }
  const decide = async (action: "accept" | "reject") => {
    setBusy(true);
    try {
      await decideSamFrameAndNext(action);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1.5" data-testid="sam-review">
      <div className="flex items-center gap-1">
        <span className="font-medium">Review · Frame {frameIdx}</span>
        <span className="text-muted-foreground">
          · {frames.length} frame{frames.length === 1 ? "" : "s"} with masks
        </span>
        <Button variant="ghost" size="xs" className="ml-auto h-6 w-6 p-0" aria-label="Previous frame with SAM masks" onClick={() => goToSamNeighbour(-1)}>
          <ChevronLeft className="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="xs" className="h-6 w-6 p-0" aria-label="Next frame with SAM masks" onClick={() => goToSamNeighbour(1)}>
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
      {here.length === 0 ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          No SAM masks on this frame.
          <Button variant="subtle" size="xs" onClick={() => goToSamNeighbour(1)}>
            Go to next
          </Button>
        </div>
      ) : (
        <>
          {here.map((i) => (
            <MaskCard key={i} index={i} mask={labeledFrame!.masks[i] as PredictedSegmentationMask} />
          ))}
          <div className="flex gap-1 pt-1">
            <Button size="xs" disabled={busy} onClick={() => void decide("accept")} data-testid="sam-accept-next">
              Accept &amp; next <kbd className="ml-1 opacity-60">A</kbd>
            </Button>
            <Button variant="ghost" size="xs" disabled={busy} onClick={() => void decide("reject")} data-testid="sam-reject-next">
              Reject &amp; next <kbd className="ml-1 opacity-60">X</kbd>
            </Button>
          </div>
          <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <Paintbrush className="h-3 w-3" aria-hidden /> Fix a mask with the brush (D) or eraser (E) first; unticked masks are deleted.
          </p>
        </>
      )}
    </div>
  );
}

/** The Segmentation mode's content. */
export function SegmentationLabeling() {
  return (
    <div className="space-y-3 px-2.5 py-2 text-xs" data-testid="ai-segmentation">
      <Backend />
      <Boxes />
      <Review />
    </div>
  );
}
