/**
 * Regions of interest on the current frame, listed under the Boxes list: the
 * video's static ROIs (every frame) first, then this frame's own. Click a row to
 * select the ROI on the canvas; switch it between every frame and this frame;
 * edit its name, category and track; accept a predicted one; delete it. Every
 * edit is one undo step. The header holds the ROI tool's shape and where new
 * ROIs go.
 */
import { useEffect, useState } from "react";
import { Check, X } from "lucide-react";
import { PredictedROI, type ROI } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { commandContext } from "@/commands";
import {
  AcceptRoi,
  DeleteRoi,
  SetRoiProps,
  SetRoiScope,
  staticRoisFor,
  type RoiRef,
} from "@/commands/roiCommands";
import { geometryKind } from "@/lib/roiGeometry";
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
import type { LabeledFrame } from "../../types";

const ROI_COLUMNS: { label: string; tip: string; right?: boolean }[] = [
  { label: "#", tip: "ROI number in this list", right: true },
  { label: "On", tip: "Every frame: a static ROI, shown on the whole video (an arena, a spout). This frame: only on this frame" },
  { label: "Shape", tip: "Polygon, point, ..." },
  { label: "Type", tip: "user: drawn or accepted by you. pred: predicted by a model" },
  { label: "Score", tip: "Prediction score (predicted ROIs only)", right: true },
  { label: "Review", tip: "Accept (✓) turns a predicted ROI into a user ROI; ✕ rejects a predicted ROI or deletes a user ROI" },
  { label: "Name", tip: "The ROI's name, e.g. spout or nest" },
  { label: "Category", tip: "The ROI's class, e.g. arena" },
  { label: "Track", tip: "The animal's track, if the region belongs to one. Sets the ROI's color" },
];

/** A text cell committed on blur / Enter as one SetRoiProps step. */
function PropInput({ roi, roiRef, field, n }: { roi: ROI; roiRef: RoiRef; field: "name" | "category"; n: number }) {
  const current = roi[field] ?? "";
  const [value, setValue] = useState(current);
  useEffect(() => setValue(current), [roi, current]);
  const commit = () => {
    if (value.trim() !== current) commandContext.execute(SetRoiProps, { ref: roiRef, [field]: value });
  };
  return (
    <Input
      value={value}
      placeholder={field}
      aria-label={`ROI ${n} ${field}`}
      className="h-6 w-24 shrink-0 px-1.5 text-xs"
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") setValue(current);
        e.stopPropagation();
      }}
      onClick={(e) => e.stopPropagation()}
    />
  );
}

/** The ROIs this list shows for `labeledFrame` on `video`: static first, then the frame's. */
export function listedRois(
  staticRois: readonly ROI[],
  video: unknown,
  labeledFrame: LabeledFrame | null,
): { roi: ROI; ref: RoiRef }[] {
  return [
    ...staticRoisFor(staticRois, video).map(({ roi, index }) => ({ roi, ref: { scope: "static" as const, index } })),
    ...(labeledFrame?.rois ?? []).map((roi, index) => ({ roi, ref: { scope: "frame" as const, index } })),
  ];
}

export function RoiList({ labeledFrame }: { labeledFrame: LabeledFrame | null }) {
  const labels = useAppStore((s) => s.labels);
  const video = useAppStore((s) => s.video);
  const selectedRoi = useAppStore((s) => s.selectedRoi);
  const roiTool = useAppStore((s) => s.roiTool);
  const roiToolScope = useAppStore((s) => s.roiToolScope);
  // Re-render after in-place edits.
  useAppStore((s) => s.editSeq);
  useAppStore((s) => s.overlayVersion);

  if (!labels || !video) return null;
  const rows = listedRois(labels._staticRois, video, labeledFrame);
  if (rows.length === 0 && !roiTool) return null;
  const tracks = labels.tracks ?? [];
  const select = "h-6 shrink-0 rounded border border-input bg-background px-1 text-xs";
  const st = () => useAppStore.getState();

  return (
    <div className="shrink-0 border-t">
      <div className="flex flex-wrap items-center gap-1.5 px-2 pt-1.5 pb-1 text-xs text-muted-foreground">
        <span>Regions of interest ({rows.length})</span>
        <span className="ml-auto flex items-center gap-1">
          <Button
            variant={roiTool === "polygon" ? "secondary" : "subtle"}
            size="xs"
            aria-pressed={roiTool === "polygon"}
            title="Draw a polygon: click its corners, then the first one (or Enter / double-click). O toggles the tool."
            onClick={() => st().set("roiTool", roiTool === "polygon" ? null : "polygon")}
          >
            Polygon
          </Button>
          <Button
            variant={roiTool === "point" ? "secondary" : "subtle"}
            size="xs"
            aria-pressed={roiTool === "point"}
            title="Add a point ROI with each click"
            onClick={() => st().set("roiTool", roiTool === "point" ? null : "point")}
          >
            Point
          </Button>
          <select
            aria-label="Where new ROIs go"
            title="Where ROIs you draw go: every frame of this video (static), or only this frame"
            className={select}
            value={roiToolScope}
            onChange={(e) => st().set("roiToolScope", e.target.value === "frame" ? "frame" : "static")}
          >
            <option value="static">new: every frame</option>
            <option value="frame">new: this frame</option>
          </select>
        </span>
      </div>
      {roiTool && (
        <p className="px-2 pb-1 text-[11px] text-muted-foreground">
          {roiTool === "polygon"
            ? "ROI tool on: click the corners, then the first corner (or Enter / double-click) to finish. Backspace removes a corner, Esc cancels."
            : "ROI tool on: click to add a point ROI. Esc to stop."}
        </p>
      )}
      {rows.length === 0 ? (
        <p className="px-2 pb-2 text-xs text-muted-foreground">No regions of interest on this frame.</p>
      ) : (
        <div className="max-h-48 overflow-auto pb-1 [&_[data-slot=table-container]]:overflow-visible">
          <Table className="min-w-max border-separate border-spacing-0">
            <TableHeader className="sticky top-0 z-10 bg-background">
              <TableRow className="hover:bg-transparent">
                {ROI_COLUMNS.map((c) => (
                  <TableHead
                    key={c.label}
                    title={c.tip}
                    className={cn("h-auto border-b px-1.5 py-1 text-xs font-normal", c.right && "text-right")}
                  >
                    {c.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(({ roi, ref }, i) => {
                const n = i + 1;
                const predicted = roi instanceof PredictedROI;
                const isSelected = selectedRoi?.scope === ref.scope && selectedRoi.index === ref.index;
                return (
                  <TableRow
                    key={`${ref.scope}-${ref.index}`}
                    aria-selected={isSelected}
                    data-state={isSelected ? "selected" : undefined}
                    className="cursor-pointer text-xs"
                    onClick={() => {
                      st().set("selectedBboxIdx", null);
                      st().set("selectedRoi", ref);
                    }}
                  >
                    <TableCell className="px-1.5 py-0.5 text-right tabular-nums text-muted-foreground">{n}</TableCell>
                    <TableCell className="px-1 py-0.5">
                      <select
                        aria-label={`ROI ${n} frames`}
                        className={select}
                        value={ref.scope}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => commandContext.execute(SetRoiScope, { ref, scope: e.target.value })}
                      >
                        <option value="static">every frame</option>
                        <option value="frame">this frame</option>
                      </select>
                    </TableCell>
                    <TableCell className="px-1.5 py-0.5">{geometryKind(roi.geometry)}</TableCell>
                    <TableCell className="px-1.5 py-0.5">{predicted ? "pred" : "user"}</TableCell>
                    <TableCell className="px-1.5 py-0.5 text-right tabular-nums">
                      {predicted ? (roi as PredictedROI).score.toFixed(2) : "—"}
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <span className="flex items-center">
                        {predicted ? (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Accept ROI ${n}`}
                            title="Accept: make it a user ROI"
                            onClick={(e) => {
                              e.stopPropagation();
                              commandContext.execute(AcceptRoi, { ref });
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
                          aria-label={`${predicted ? "Reject" : "Delete"} ROI ${n}`}
                          title={predicted ? "Reject: delete this predicted ROI" : "Delete ROI"}
                          onClick={(e) => {
                            e.stopPropagation();
                            commandContext.execute(DeleteRoi, { ref });
                          }}
                        >
                          <X />
                        </Button>
                      </span>
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <PropInput roi={roi} roiRef={ref} field="name" n={n} />
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <PropInput roi={roi} roiRef={ref} field="category" n={n} />
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <select
                        aria-label={`ROI ${n} track`}
                        className={select}
                        value={roi.track ? tracks.indexOf(roi.track) : -1}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          const t = Number(e.target.value);
                          commandContext.execute(SetRoiProps, { ref, track: t >= 0 ? tracks[t] : null });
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
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
