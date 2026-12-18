/**
 * Bounding boxes on the current frame (#488), listed under the instance table.
 * Click a row to select the box on the canvas; edit its category, track and
 * linked pose instance; delete it. Every edit is one undo step.
 */
import { useEffect, useState } from "react";
import { Check, Tag, WandSparkles, X } from "lucide-react";
import { PredictedBoundingBox, type BoundingBox, type PredictedInstance } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useSlpAccessNonce } from "@/stores/slpFormatStore";
import { commandContext, SetRecordMetadata } from "@/commands";
import { AcceptBbox, AcceptFrameBboxes, DeleteBbox, SetBboxProps } from "@/commands/bboxCommands";
import { instancesToShow, usedPredictedBoxes, usedPredictions } from "@/lib/usedPredictions";
import { isViewOnlyLabels, metadataOf } from "@/lib/slpFormat";
import { categoryColor, ignoreCategory, isCrowdBox, projectCategories } from "@/lib/boxCategories";
import {
  MetadataEditor,
  formatMetadataPreview,
} from "@/components/common/MetadataEditor";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { useSamQueueStore, wasSegmented } from "@/lib/sam/samQueue";
import { segmentBoxWithSam } from "@/lib/sam/segmentBox";
import { pickNewCategory } from "@/lib/newCategory";
import type { LabeledFrame } from "../../types";

/** Short label for a pose instance in a picker: "1 · fly_A". */
export function instanceOptionLabel(lf: LabeledFrame, idx: number): string {
  const inst = lf.instances[idx];
  const kind = inst instanceof Object && "score" in inst ? "pred" : "user";
  // Numbered as listed: accepted predictions stay on the frame, hidden.
  const pos = inst ? instancesToShow(lf).indexOf(inst) : -1;
  return `${(pos >= 0 ? pos : idx) + 1} · ${inst?.track?.name ?? kind}`;
}

/** Column headings, with a hover tip saying what each column is. */
const BBOX_COLUMNS: { label: string; tip: string; right?: boolean }[] = [
  { label: "#", tip: "Box number on this frame", right: true },
  { label: "Type", tip: "user: drawn or accepted by you. pred: predicted by a model" },
  { label: "Score", tip: "Prediction score (predicted boxes only)", right: true },
  { label: "Source", tip: "The detector that made the box (Detect Boxes, or a run that records it); hover for how well it matched a labeled animal" },
  { label: "Review", tip: "Accept (✓) turns a predicted box into a user box; ✕ rejects a predicted box or deletes a user box" },
  { label: "Category", tip: "The box's class, e.g. mouse. Used to train a multi-class detector" },
  { label: "Track", tip: "The animal's track. Sets the box's color" },
  { label: "Linked instance", tip: "The pose instance this box belongs to" },
  { label: "SAM", tip: "Add the box to SAM's queue for a mask (AI labeling ▸ Segmentation): queued, then segmenting…" },
];

/** The `<datalist>` id the category inputs suggest from (the project's categories). */
const CATEGORY_OPTIONS_ID = "box-category-options";

function CategoryInput({ box, index, color }: { box: BoundingBox; index: number; color: string | null }) {
  const [value, setValue] = useState(box.category);
  useEffect(() => setValue(box.category), [box, box.category]);
  const commit = () => {
    if (value.trim() !== box.category) {
      commandContext.execute(SetBboxProps, { index, category: value });
    }
  };
  return (
    <span className="inline-flex items-center gap-1">
    {color && <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: color }} aria-hidden />}
    <Input
      value={value}
      placeholder="category"
      aria-label={`Box ${index + 1} category`}
      list={CATEGORY_OPTIONS_ID}
      className="h-6 w-24 shrink-0 px-1.5 text-xs"
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") setValue(box.category);
        e.stopPropagation();
      }}
      onClick={(e) => e.stopPropagation()}
    />
    </span>
  );
}

/** The SAM column: add the box to SAM's queue, or where it is in it. */
function SamCell({ box, num }: { box: BoundingBox; num: number }) {
  const pending = useSamQueueStore((s) => s.pending.has(box));
  const sent = useSamQueueStore((s) => s.running.has(box));
  if (pending) return <span className={cn(sent ? "text-sky-400" : "text-muted-foreground")}>{sent ? "segmenting…" : "queued"}</span>;
  const done = wasSegmented(box);
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={`Add box ${num} to SAM's queue`}
      title={done ? "SAM already segmented this box; add it again" : "Add to SAM's queue (AI labeling ▸ Segmentation)"}
      onClick={(e) => {
        e.stopPropagation();
        segmentBoxWithSam(box);
      }}
    >
      <WandSparkles className={cn(done && "opacity-50")} />
    </Button>
  );
}

/** A box's detector source and, from Detect Boxes, how well it matched a labeled animal. */
function sourceCell(box: BoundingBox): { text: string; tip: string } {
  const iou = box.metadata?.match_iou;
  const tip = [
    box.source ? `Made by ${box.source}` : "No detector recorded",
    typeof iou === "number"
      ? `matched a labeled animal at IoU ${iou.toFixed(2)}`
      : box.metadata && "match_iou" in box.metadata
        ? "matched no labeled animal"
        : null,
    isCrowdBox(box) ? "crowd box: never a training target" : null,
  ].filter(Boolean).join("; ");
  return { text: box.source || "—", tip };
}

export function BboxList({ labeledFrame }: { labeledFrame: LabeledFrame | null }) {
  const labels = useAppStore((s) => s.labels);
  const selectedBboxIdx = useAppStore((s) => s.selectedBboxIdx);
  const bboxDrawMode = useAppStore((s) => s.bboxDrawMode);
  // Re-render after in-place edits or view-only access toggle.
  useAppStore((s) => s.editSeq);
  useAppStore((s) => s.overlayVersion);
  useSlpAccessNonce((s) => s.nonce);
  const viewOnly = isViewOnlyLabels(labels);
  const defaultCategory = useAppStore((s) => s.defaultBboxCategory);
  const [sourceFilter, setSourceFilter] = useState<string>("");

  const allBoxes = labeledFrame?.bboxes ?? [];
  // An accepted predicted box stays on the frame, hidden behind its user copy
  // (lib/usedPredictions): no row. Rows keep their index into the frame.
  const taken = labeledFrame ? usedPredictedBoxes(labeledFrame) : new Set();
  const boxes = allBoxes.filter((b) => !taken.has(b));
  const usedPoses = labeledFrame ? usedPredictions(labeledFrame) : new Set<PredictedInstance>();
  if (boxes.length === 0 && !bboxDrawMode) return null;
  const tracks = labels?.tracks ?? [];
  const selectedBox =
    selectedBboxIdx !== null && selectedBboxIdx >= 0 && selectedBboxIdx < allBoxes.length
      ? allBoxes[selectedBboxIdx]
      : null;
  const select = "h-6 shrink-0 rounded border border-input bg-background px-1 text-xs";
  const categories = projectCategories(labels);
  const ignore = ignoreCategory(labels);
  // Sources on this frame, for the filter (shown once there's something to tell apart).
  const sources = Array.from(new Set(boxes.map((b) => b.source).filter((x) => !!x)));
  const filter = sourceFilter && (sourceFilter === "(none)" || sources.includes(sourceFilter)) ? sourceFilter : "";
  const shown = allBoxes
    .map((box, i) => ({ box, i }))
    .filter(({ box }) => !taken.has(box))
    .filter(({ box }) => !filter || (filter === "(none)" ? !box.source : box.source === filter));

  return (
    <div className="shrink-0 border-t">
      <datalist id={CATEGORY_OPTIONS_ID}>
        {categories.map((c) => <option key={c} value={c} />)}
      </datalist>
      {/* Wraps in a narrow panel instead of clipping: the controls move under the
          count, and the Box tool hint takes its own line. */}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-2 pt-1.5 pb-1 text-xs text-muted-foreground">
        <span className="whitespace-nowrap">Boxes ({boxes.length})</span>
        {bboxDrawMode && <span className="order-last basis-full text-[11px]">Box tool on: drag on the frame</span>}
        <span className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {sources.length > 0 && (
            <select
              aria-label="Show boxes from"
              title="Show only the boxes one detector made"
              className={select}
              value={filter}
              onChange={(e) => setSourceFilter(e.target.value)}
            >
              <option value="">All sources</option>
              {sources.map((src) => <option key={src} value={src}>{src}</option>)}
              <option value="(none)">No source</option>
            </select>
          )}
          <select
            aria-label="Category for new boxes"
            title="Category given to boxes drawn with the Box tool"
            className={select}
            value={defaultCategory ?? ""}
            onChange={(e) => void pickNewCategory(e.target.value || null)}
          >
            <option value="">New: no category</option>
            {categories.map((c) => <option key={c} value={c}>New: {c}</option>)}
          </select>
          <Button
            variant="subtle"
            size="xs"
            title="The project's box categories: colors, renaming and merging, ignore regions"
            onClick={() => useAppStore.getState().set("boxCategoriesOpen", true)}
          >
            Categories…
          </Button>
          {boxes.some((b) => b instanceof PredictedBoundingBox) && (
            <Button
              variant="subtle"
              size="xs"
              title="Turn every predicted box on this frame into a user box"
              onClick={() => commandContext.execute(AcceptFrameBboxes)}
            >
              Accept all
            </Button>
          )}
          {(labeledFrame?.userInstances.length ?? 0) > 0 && (
            <Button
              variant="subtle"
              size="xs"
              title="Add a box around each user instance"
              onClick={() => useAppStore.getState().set("bboxFromPosesOpen", true)}
            >
              From poses…
            </Button>
          )}
        </span>
      </div>
      {boxes.length === 0 ? (
        <p className="px-2 pb-2 text-xs text-muted-foreground">No boxes on this frame.</p>
      ) : (
        // Same scroll + sticky-header setup as the instance table above (the
        // overflow-visible override keeps Table's own wrapper from stealing
        // the sticky header's scroll container).
        <div className="max-h-48 overflow-auto pb-1 [&_[data-slot=table-container]]:overflow-visible">
          <Table className="min-w-max border-separate border-spacing-0">
            <TableHeader className="sticky top-0 z-10 bg-background">
              <TableRow className="hover:bg-transparent">
                {BBOX_COLUMNS.map((c) => (
                  <TableHead
                    key={c.label || "review"}
                    title={c.tip}
                    className={cn("h-auto border-b px-1.5 py-1 text-xs font-normal", c.right && "text-right")}
                  >
                    {c.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map(({ box, i }) => {
                // Numbered as listed (hidden accepted predictions take no number).
                const num = boxes.indexOf(box) + 1;
                const predicted = box instanceof PredictedBoundingBox;
                const src = sourceCell(box);
                const linkedIdx = box.instance && labeledFrame ? labeledFrame.instances.indexOf(box.instance) : -1;
                const boxMetaPreview = formatMetadataPreview(metadataOf(box));
                return (
                  <TableRow
                    key={i}
                    aria-selected={selectedBboxIdx === i}
                    data-state={selectedBboxIdx === i ? "selected" : undefined}
                    className="cursor-pointer text-xs"
                    onClick={() => useAppStore.getState().set("selectedBboxIdx", i)}
                  >
                    <TableCell className="px-1.5 py-0.5 text-right tabular-nums text-muted-foreground">
                      <span className="inline-flex items-center justify-end gap-1">
                        {boxMetaPreview && (
                          <span
                            title={`Metadata: ${boxMetaPreview}`}
                            aria-label={`Box ${num} has metadata`}
                            className="inline-flex text-muted-foreground"
                          >
                            <Tag className="h-2.5 w-2.5" />
                          </span>
                        )}
                        {num}
                      </span>
                    </TableCell>
                    <TableCell className="px-1.5 py-0.5">{predicted ? "pred" : "user"}</TableCell>
                    <TableCell className="px-1.5 py-0.5 text-right tabular-nums">
                      {predicted ? (box as PredictedBoundingBox).score.toFixed(2) : "—"}
                    </TableCell>
                    <TableCell className="px-1.5 py-0.5 max-w-24 truncate text-muted-foreground" title={src.tip}>
                      {src.text}
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <span className="flex items-center">
                        {predicted ? (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Accept box ${num}`}
                            title="Accept: make it a user box"
                            onClick={(e) => {
                              e.stopPropagation();
                              commandContext.execute(AcceptBbox, { index: i });
                            }}
                          >
                            <Check />
                          </Button>
                        ) : (
                          <span className="w-6" />
                        )}
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`${predicted ? "Reject" : "Delete"} box ${num}`}
                          title={predicted ? "Reject: delete this predicted box" : "Delete box"}
                          onClick={(e) => {
                            e.stopPropagation();
                            commandContext.execute(DeleteBbox, { index: i });
                          }}
                        >
                          <X />
                        </Button>
                      </span>
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <CategoryInput
                        box={box}
                        index={i}
                        color={box.category ? (box.category === ignore ? "#94a3b8" : categoryColor(labels, box.category)) : null}
                      />
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <select
                        aria-label={`Box ${num} track`}
                        className={select}
                        value={box.track ? tracks.indexOf(box.track) : -1}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          const t = Number(e.target.value);
                          commandContext.execute(SetBboxProps, { index: i, track: t >= 0 ? tracks[t] : null });
                        }}
                      >
                        <option value={-1}>no track</option>
                        {tracks.map((t, ti) => (
                          <option key={ti} value={ti}>
                            {t.name}
                          </option>
                        ))}
                      </select>
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <select
                        aria-label={`Box ${num} linked instance`}
                        className={select}
                        value={linkedIdx}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          const k = Number(e.target.value);
                          commandContext.execute(SetBboxProps, {
                            index: i,
                            instance: k >= 0 && labeledFrame ? labeledFrame.instances[k] : null,
                          });
                        }}
                      >
                        <option value={-1}>none</option>
                        {labeledFrame?.instances.map((inst, k) =>
                          // An accepted prediction is hidden; keep it only for a box already linked to it.
                          usedPoses.has(inst as PredictedInstance) && k !== linkedIdx ? null : (
                            <option key={k} value={k}>
                              {instanceOptionLabel(labeledFrame, k)}
                            </option>
                          ),
                        )}
                      </select>
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <SamCell box={box} num={num} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {selectedBox && selectedBboxIdx !== null && (
        <div className="border-t border-border/50 px-2 py-1">
          <MetadataEditor
            label={`Box ${selectedBboxIdx + 1} metadata`}
            metadata={selectedBox.metadata}
            readOnly={viewOnly}
            testId="bbox-metadata"
            onChange={(next) => {
              void commandContext.execute(SetRecordMetadata, {
                target: "bbox",
                index: selectedBboxIdx,
                metadata: next,
              });
            }}
          />
        </div>
      )}
    </div>
  );
}
