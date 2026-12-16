/**
 * The AI labeling panel's Segmentation mode: boxes → SAM → review, as in
 * micro-sam, with SLEAP's review.
 *
 * - **Category**: one picker for new boxes and masks (the Boxes list's "new
 *   boxes" category and the brush's), so drawn boxes, their SAM masks and
 *   brushed masks agree. Masks are named as the category's next instance on
 *   the frame ("mouse 2").
 * - **Boxes**: draw them (the box tool with SAM on; a press on an existing box
 *   still edits it), or add boxes already in the project: the selected one,
 *   every box on this frame, or (sleap-nn) every box on every frame. The queue
 *   table lists each box by frame with its status; a row takes you to its box,
 *   ✕ takes it out of the queue. Segment sends the queued boxes as one batch to
 *   sleap-nn on this computer (desktop; SAM3, no sign-in) or the in-app WebGPU
 *   worker (the browser); keep drawing meanwhile.
 * - **Review**: each SAM mask lands as a predicted mask on its frame. A card per
 *   mask: keep it or not, its category and name, SAM's score, and Edit (the
 *   brush on it; a corrected mask stays in review, marked edited). Accept &
 *   next (A) keeps the ticked ones as user masks; Reject & next (X) deletes them.
 */
import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, Paintbrush, Plus, SquareDashed, TriangleAlert, WandSparkles, X } from "lucide-react";
import type { BoundingBox, PredictedSegmentationMask, Video } from "@talmolab/sleap-io.js";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { isTauri } from "@/platform";
import { useAppStore } from "@/stores/appStore";
import { commandContext } from "@/commands/CommandContext";
import { SetBboxProps } from "@/commands/bboxCommands";
import { SetMaskProps } from "@/commands/maskCommands";
import { categoryNames } from "@/lib/maskInstances";
import { projectCategories } from "@/lib/boxCategories";
import { NEW_CATEGORY, askNewCategory } from "@/components/video/MaskCategorySelect";
import { EditableText } from "./MaskList";
import { clearSamQueue, removeFromSamQueue, runSamQueue, samBackend, useSamQueueStore, type SamQueueItem } from "@/lib/sam/samQueue";
import { samUsesSleapNn } from "@/lib/sam/samSetup";
import {
  addableBoxesOnAllFrames,
  addableBoxesOnFrame,
  queueBoxesOnAllFrames,
  queueBoxesOnFrame,
  segmentBoxWithSam,
} from "@/lib/sam/segmentBox";
import { isSamMaskEdited } from "@/lib/sam/samEdits";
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

const select = "h-6 max-w-28 shrink rounded border border-input bg-background px-1 text-xs";

/** Go to `frameIdx` of `video` and select `box` there (once the frame is on screen). */
function goToBox(video: Video, frameIdx: number, box: BoundingBox): void {
  const st = useAppStore.getState();
  if (!st.labels?.videos.includes(video)) return;
  if (st.video !== video) st.setVideo(video);
  useAppStore.getState().setFrameIdx(frameIdx);
  useAppStore.getState().set("bboxToSelect", box);
}

/** A category picker over the project's categories, with "+ New category…". */
function CategoryPick({
  value,
  label,
  onPick,
  none = "no category",
}: {
  value: string;
  label: string;
  onPick: (category: string) => void;
  none?: string;
}) {
  const labels = useAppStore((s) => s.labels);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  useAppStore((s) => s.editSeq);
  // The project's categories (boxes' included), then any a mask here uses.
  const names = [...projectCategories(labels)];
  for (const n of categoryNames(labels, labeledFrame?.masks ?? [])) if (!names.includes(n)) names.push(n);
  if (value && !names.includes(value)) names.push(value);
  return (
    <select
      aria-label={label}
      className={select}
      value={value}
      onClick={(e) => e.stopPropagation()}
      onChange={async (e) => {
        let v: string | null = e.target.value;
        e.target.blur();
        if (v === NEW_CATEGORY) v = await askNewCategory();
        if (v !== null) onPick(v);
      }}
    >
      <option value="">{none}</option>
      {names.map((n) => (
        <option key={n} value={n}>
          {n}
        </option>
      ))}
      <option value={NEW_CATEGORY}>+ New category…</option>
    </select>
  );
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

/** The category for new boxes and masks: the Boxes list's and the brush's, kept in step. */
function NewCategory() {
  const category = useAppStore((s) => s.defaultBboxCategory) ?? "";
  return (
    <div className="flex items-center gap-1.5" data-testid="sam-category">
      <span className="font-medium">Category</span>
      <CategoryPick
        value={category}
        label="Category for new boxes and masks"
        none="none"
        onPick={(c) => {
          const st = useAppStore.getState();
          st.set("defaultBboxCategory", c || null);
          st.set("maskCategory", c);
        }}
      />
      <span className="text-muted-foreground">new masks are numbered: {category || "mask"} 1, 2…</span>
    </div>
  );
}

/** One queued (or sent) box in the table. */
function QueueRow({ item, first, here }: { item: SamQueueItem; first: boolean; here: boolean }) {
  const st = useAppStore.getState();
  const { box, video, frameIdx, state } = item;
  const w = Math.round(Math.abs(box.x2 - box.x1));
  const h = Math.round(Math.abs(box.y2 - box.y1));
  const videoNum = (st.labels?.videos.indexOf(video) ?? 0) + 1;
  const multiVideo = (st.labels?.videos.length ?? 1) > 1;
  return (
    <tr
      className={cn("cursor-pointer hover:bg-muted/50", here && "bg-muted/30")}
      onClick={() => goToBox(video, frameIdx, box)}
      data-testid="sam-queue-row"
    >
      <td className="px-1 py-0.5 tabular-nums text-muted-foreground">{first ? `${multiVideo ? `v${videoNum} ` : ""}${frameIdx}` : ""}</td>
      <td className="px-1 py-0.5">
        {here && state === "queued" ? (
          <CategoryPick
            value={box.category ?? ""}
            label={`Category of the box on frame ${frameIdx}`}
            onPick={(category) => {
              const idx = useAppStore.getState().labeledFrame?.bboxes.indexOf(box) ?? -1;
              if (idx >= 0) void commandContext.execute(SetBboxProps, { index: idx, category });
            }}
          />
        ) : (
          <span className="text-muted-foreground">{box.category || "—"}</span>
        )}
      </td>
      <td className="px-1 py-0.5 tabular-nums text-muted-foreground">
        {w}×{h}
      </td>
      <td className={cn("px-1 py-0.5", state === "segmenting" ? "text-sky-400" : "text-muted-foreground")}>
        {state === "segmenting" ? "segmenting…" : "queued"}
      </td>
      <td className="px-0.5 py-0.5 text-right">
        {state === "queued" && (
          <Button
            variant="ghost"
            size="xs"
            className="h-5 w-5 p-0"
            aria-label={`Take the box on frame ${frameIdx} out of the queue`}
            title="Take it out of the queue (the box stays)"
            onClick={(e) => {
              e.stopPropagation();
              removeFromSamQueue(box);
            }}
          >
            <X className="h-3 w-3" />
          </Button>
        )}
      </td>
    </tr>
  );
}

/** The boxes: draw or add them, the queue table, Segment, and the batch running. */
function Boxes() {
  const labels = useAppStore((s) => s.labels);
  const video = useAppStore((s) => s.video);
  const frameIdx = useAppStore((s) => s.frameIdx);
  const bboxDrawMode = useAppStore((s) => s.bboxDrawMode);
  const samForBoxes = useAppStore((s) => s.samForBoxes);
  const autoRun = useAppStore((s) => s.samAutoRun);
  const selectedBboxIdx = useAppStore((s) => s.selectedBboxIdx);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  const choice = useAppStore((s) => s.samBackendChoice);
  useAppStore((s) => s.editSeq);
  const { items, queued, batch, waitingBatches, lastError } = useSamQueueStore();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!batch) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [batch]);

  const drawing = bboxDrawMode && samForBoxes;
  const selectedBox = selectedBboxIdx !== null ? labeledFrame?.bboxes[selectedBboxIdx] : undefined;
  const onFrame = addableBoxesOnFrame();
  // Every frame's boxes only for a backend that reads frames itself (sleap-nn), not WebGPU's.
  const readsFrames = !samBackend().needsImage;
  void choice; // re-render when the backend changes
  const allFrames = readsFrames ? addableBoxesOnAllFrames() : [];
  const frameKey = (v: Video, f: number) => `${labels?.videos.indexOf(v)}:${f}`;
  const queuedFrames = new Set(items.filter((i) => i.state === "queued").map((i) => frameKey(i.video, i.frameIdx))).size;
  const rows = [...items].sort(
    (a, b) => (labels?.videos.indexOf(a.video) ?? 0) - (labels?.videos.indexOf(b.video) ?? 0) || a.frameIdx - b.frameIdx,
  );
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
      <div className="flex flex-wrap gap-1" data-testid="sam-add">
        <Button
          variant="subtle"
          size="xs"
          disabled={!selectedBox || !onFrame.includes(selectedBox)}
          title="Add the box selected on the video (one you drew, or a detector's)"
          onClick={() => selectedBox && segmentBoxWithSam(selectedBox)}
        >
          <Plus /> Selected box
        </Button>
        <Button variant="subtle" size="xs" disabled={onFrame.length === 0} onClick={() => queueBoxesOnFrame()}>
          <Plus /> Boxes on this frame ({onFrame.length})
        </Button>
        {readsFrames && (
          <Button
            variant="subtle"
            size="xs"
            disabled={allFrames.length === 0}
            title="Every box in the project not queued or segmented yet"
            onClick={() => queueBoxesOnAllFrames()}
          >
            <Plus /> All frames ({allFrames.length})
          </Button>
        )}
      </div>
      {items.length === 0 && !batch && (
        <p className="text-muted-foreground">
          Draw a box around each animal, on as many frames as you like, or add boxes already here. They wait in the table below;
          Segment sends them all, and you can keep drawing while SAM works. A press on a box edits it, even while drawing.
        </p>
      )}
      {items.length > 0 && (
        <div className="max-h-48 overflow-auto rounded border" data-testid="sam-queue">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-background text-left text-muted-foreground">
              <tr>
                <th className="px-1 py-0.5 font-normal" title="Frame (click a row to go to its box)">Frame</th>
                <th className="px-1 py-0.5 font-normal">Category</th>
                <th className="px-1 py-0.5 font-normal" title="Box width × height in pixels">Size</th>
                <th className="px-1 py-0.5 font-normal">Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((item, i) => (
                <QueueRow
                  key={i}
                  item={item}
                  first={i === 0 || frameKey(rows[i - 1].video, rows[i - 1].frameIdx) !== frameKey(item.video, item.frameIdx)}
                  here={item.video === video && item.frameIdx === frameIdx}
                />
              ))}
            </tbody>
          </table>
        </div>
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
          Segmenting {boxesOnFrames(batch.boxes, batch.frames)} with {batch.backend}… {elapsed(batch.startedAt, now)}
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
      <p className="text-[11px] text-muted-foreground">Boxes stay in the project as box labels (the Boxes list); SAM adds a mask for each.</p>
    </div>
  );
}

/** One SAM mask on the frame: keep it or not, its category and name, SAM's score, and Edit. */
function MaskCard({ mask, index }: { mask: PredictedSegmentationMask; index: number }) {
  const picks = useSamReviewStore((s) => s.picks);
  const swatch = useAppStore((s) => s.maskSwatches[index]);
  const selected = useAppStore((s) => s.selectedMaskIdx === index);
  const brushOn = useAppStore((s) => s.maskPaintTool !== null);
  const picked = isPicked(mask, picks);
  const edited = isSamMaskEdited(mask);
  const unsure = mask.score < SAM_UNSURE && !edited;
  const pct = Math.round(Math.max(0, Math.min(1, mask.score)) * 100);
  const edit = () => {
    const st = useAppStore.getState();
    st.set("selectedMaskIdx", index);
    if (!st.maskPaintTool) st.set("maskPaintTool", "brush");
  };
  return (
    <div
      className={cn("space-y-1 rounded border px-1.5 py-1", !picked && "opacity-60", selected && "border-sky-500")}
      onMouseEnter={() => useAppStore.getState().set("hoveredMaskIdx", index)}
      onMouseLeave={() => useAppStore.getState().set("hoveredMaskIdx", null)}
      data-testid="sam-mask"
    >
      <div className="flex items-center gap-1.5">
        <input
          type="checkbox"
          checked={picked}
          onChange={(e) => useSamReviewStore.getState().setPicked(mask, e.target.checked)}
          aria-label={`Keep mask ${index + 1}`}
        />
        <span aria-hidden className="inline-block size-2.5 shrink-0 rounded-sm border border-black/20" style={{ background: swatch ? `rgb(${swatch.join(", ")})` : "transparent" }} />
        <EditableText
          value={mask.name}
          placeholder="name"
          label={`Mask ${index + 1} name`}
          onCommit={(name) => commandContext.execute(SetMaskProps, { index, name })}
        />
        {edited && (
          <span className="rounded bg-sky-500/15 px-1 text-[10px] text-sky-400" data-testid="sam-edited">
            edited
          </span>
        )}
        <span className="ml-auto flex items-center gap-1 tabular-nums">
          <span className="inline-block h-1.5 w-10 overflow-hidden rounded bg-muted" aria-hidden>
            <span className={cn("block h-full", unsure ? "bg-rose-500" : "bg-emerald-500")} style={{ width: `${pct}%` }} />
          </span>
          <span className={cn(unsure && "text-rose-400")}>{mask.score.toFixed(2)}</span>
        </span>
      </div>
      <div className="flex items-center gap-1.5 pl-5">
        <CategoryPick
          value={mask.category ?? ""}
          label={`Mask ${index + 1} category`}
          onPick={(category) => commandContext.execute(SetMaskProps, { index, category })}
        />
        <Button
          variant={selected && brushOn ? "secondary" : "ghost"}
          size="xs"
          className="ml-auto"
          title="Fix this mask: the brush (D) paints into it, the eraser (E) erases; it stays here, marked edited"
          onClick={edit}
          aria-label={`Edit mask ${index + 1}`}
        >
          <Paintbrush /> Edit
        </Button>
      </div>
    </div>
  );
}

/** Frame-by-frame review of SAM's masks. */
function Review() {
  const labels = useAppStore((s) => s.labels);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  const frameIdx = useAppStore((s) => s.frameIdx);
  // Masks land, are edited and are reviewed in place.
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
          <p className="text-[11px] text-muted-foreground">
            Edit a mask, then paint (D) or erase (E) on it; it stays here until you accept. Unticked masks are deleted.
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
      <NewCategory />
      <Boxes />
      <Review />
    </div>
  );
}
