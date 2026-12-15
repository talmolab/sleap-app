/**
 * Vector ROIs (#155) shown on the current frame, listed under the box table:
 * the video's static ROIs (on every frame, as in labelroi) and the frame's own.
 *
 * Works like labelroi's ROI list: each row has the ROI's canvas color, an
 * editable name, its shape, and a delete button; hovering a row highlights the
 * ROI on the canvas; clicking selects it (click again to deselect). It also
 * shows labelroi's measurements (area, perimeter, vertex count), and, like the
 * box and mask lists, category, track, linked pose instance (frame ROIs) and
 * accept / reject for predicted ROIs. A polygon can be turned into a mask on
 * this frame. Every edit is one undo step.
 *
 * The header holds the ROI tool's toggle (Draw). While the tool is on, a row
 * below it holds the tool's options: the shape it draws (polygon / polyline)
 * and where new ROIs go (the whole video, or this frame). Categories are
 * picked from the project's list, as masks' are.
 */
import { ArrowRightLeft, Check, Pentagon, Spline, X } from "lucide-react";
import { PredictedROI, type ROI } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { commandContext } from "@/commands";
import {
  AcceptRoi,
  DeleteRoi,
  RoiToMask,
  SetRoiProps,
  roiHasArea,
  staticRoisFor,
} from "@/commands/roiCommands";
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
import { toSourceCoords } from "@/lib/cropTransform";
import { geometryPerimeter, roiKey, shapeLabel, vertexCount, type RoiKey, type RoiShape } from "@/lib/roiGeometry";
import type { LabeledFrame } from "../../types";
import { instanceOptionLabel } from "./BboxList";
import { EditableText } from "./MaskList";
import { togglePolygonTool } from "@/lib/polygonTools";
import { categoryNames } from "@/lib/maskInstances";
import { NEW_CATEGORY, askNewCategory } from "@/components/video/MaskCategorySelect";

/** Column headings, with a hover tip saying what each column is. */
const ROI_COLUMNS: { label: string; tip: string; right?: boolean }[] = [
  { label: "#", tip: "ROI number, in its canvas color", right: true },
  { label: "Name", tip: "The ROI's name, e.g. arena or feeder" },
  { label: "Shape", tip: "polygon: a closed area. polyline: an open path" },
  { label: "On", tip: "video: on every frame of this video. frame: on this frame only" },
  { label: "Type", tip: "user: drawn or accepted by you. pred: predicted by a model" },
  { label: "Review", tip: "Accept (✓) turns a predicted ROI into a user ROI; ✕ rejects a predicted ROI or deletes a user ROI" },
  { label: "Category", tip: "The ROI's class" },
  { label: "Track", tip: "The object's track across frames. Sets the ROI's color" },
  { label: "Linked instance", tip: "The pose instance this ROI belongs to (frame ROIs only)" },
  { label: "Area", tip: "Enclosed area in image pixels (polygons)", right: true },
  { label: "Perimeter", tip: "Boundary length in image pixels", right: true },
  { label: "Vertices", tip: "Number of vertices", right: true },
  { label: "Mask", tip: "Fill a polygon into a mask on this frame (a frame ROI is replaced by the mask)" },
];

/** What the polygon tool does now, for its tooltip and the list header. */
export function roiToolHint(shape: RoiShape, wholeVideo: boolean): string {
  const where = wholeVideo ? "on the whole video" : "on this frame";
  return shape === "polyline"
    ? `Polyline tool on: click points, then double-click, right-click or press Enter to finish. Each polyline is a new ROI ${where} (O or Esc to stop)`
    : `Polygon tool on: click points, then click the first point or press Enter to close. Each polygon is a new ROI ${where} (O or Esc to stop)`;
}

const fmt = (n: number) => (Number.isFinite(n) ? Math.round(n).toLocaleString() : "—");

export function RoiList({ labeledFrame }: { labeledFrame: LabeledFrame | null }) {
  const labels = useAppStore((s) => s.labels);
  const video = useAppStore((s) => s.video);
  const selectedRoiKey = useAppStore((s) => s.selectedRoiKey);
  const polygonToolMode = useAppStore((s) => s.polygonToolMode);
  const roiShape = useAppStore((s) => s.roiShape);
  const roiWholeVideo = useAppStore((s) => s.roiWholeVideo);
  const polygonDrawsMasks = useAppStore((s) => s.polygonDrawsMasks);
  const roiToolOn = polygonToolMode && !polygonDrawsMasks;
  const swatches = useAppStore((s) => s.roiSwatches);
  const frameSize = useAppStore((s) => s.displayedFrameSize);
  // Re-render after in-place edits.
  useAppStore((s) => s.editSeq);
  useAppStore((s) => s.overlayVersion);

  const rows: { key: RoiKey; roi: ROI; isStatic: boolean }[] = [
    ...staticRoisFor(labels, video).map(({ roi, index }) => ({
      key: roiKey({ static: true, index }),
      roi,
      isStatic: true,
    })),
    ...(labeledFrame?.rois ?? []).map((roi, index) => ({
      key: roiKey({ static: false, index }),
      roi,
      isStatic: false,
    })),
  ];
  if (rows.length === 0 && !roiToolOn) return null;
  const tracks = labels?.tracks ?? [];
  // The same category list as the Masks list and the toolbar (the project's,
  // plus any a mask or ROI here uses), so an ROI can't make a new category by a
  // typo; "+ New category…" adds one to the project, as there.
  const categories = categoryNames(labels, [...(labeledFrame?.masks ?? []), ...rows.map((r) => r.roi)]);
  const select = "h-6 shrink-0 rounded border border-input bg-background px-1 text-xs";
  const st = () => useAppStore.getState();
  const setHover = (k: RoiKey | null) => st().set("hoveredRoiKey", k);
  const toMask = (key: RoiKey) => {
    const [w, h] = frameSize;
    commandContext.execute(RoiToMask, {
      key,
      height: h,
      width: w,
      offset: video ? toSourceCoords(video, 0, 0) : [0, 0],
    });
  };

  return (
    <div className="shrink-0 border-t">
      {/* The header holds one tool toggle, Draw. The options below only say what
          the next ROI drawn will be, so they show only while the tool is on, and
          as plain choices (not orange), so they don't read as tools that are on. */}
      <div className="flex items-center gap-1.5 px-2 pt-1.5 pb-1 text-xs text-muted-foreground">
        <span>ROIs ({rows.length})</span>
        <Button
          className="ml-auto"
          variant={roiToolOn ? "default" : "outline"}
          size="xs"
          aria-pressed={roiToolOn}
          title={roiToolOn ? "Stop drawing ROIs (O or Esc)" : "ROI tool (O): click points on the frame to draw an ROI"}
          onClick={() => togglePolygonTool("roi")}
        >
          <Pentagon /> {roiToolOn ? "Drawing" : "Draw"}
        </Button>
      </div>
      {roiToolOn && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pb-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            Shape
            <span className="inline-flex rounded-md border" role="group" aria-label="Shape the ROI tool draws">
              {(["polygon", "polyline"] as const).map((shape) => (
                <Button
                  key={shape}
                  variant={roiShape === shape ? "secondary" : "ghost"}
                  size="xs"
                  aria-pressed={roiShape === shape}
                  title={shape === "polygon" ? "Draw closed polygons" : "Draw open polylines (paths)"}
                  onClick={() => st().set("roiShape", shape)}
                >
                  {shape === "polygon" ? <Pentagon /> : <Spline />}
                  {shape === "polygon" ? "Polygon" : "Polyline"}
                </Button>
              ))}
            </span>
          </span>
          <span className="flex items-center gap-1">
            New ROIs on
            <span className="inline-flex rounded-md border" role="group" aria-label="Where new ROIs go">
              {([true, false] as const).map((whole) => (
                <Button
                  key={String(whole)}
                  variant={roiWholeVideo === whole ? "secondary" : "ghost"}
                  size="xs"
                  aria-pressed={roiWholeVideo === whole}
                  title={
                    whole
                      ? "New ROIs are on the whole video: drawn once, shown on every frame (e.g. an arena)"
                      : "New ROIs are on this frame only (e.g. an animal's outline)"
                  }
                  onClick={() => st().set("roiWholeVideo", whole)}
                >
                  {whole ? "Whole video" : "This frame"}
                </Button>
              ))}
            </span>
          </span>
        </div>
      )}
      {roiToolOn && (
        <p className="px-2 pb-1 text-[11px] text-muted-foreground">{roiToolHint(roiShape, roiWholeVideo)}</p>
      )}
      {rows.length === 0 ? (
        <p className="px-2 pb-2 text-xs text-muted-foreground">No ROIs on this frame.</p>
      ) : (
        <div
          className="max-h-48 overflow-auto pb-1 [&_[data-slot=table-container]]:overflow-visible"
          onMouseLeave={() => setHover(null)}
        >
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
              {rows.map(({ key, roi, isStatic }, i) => {
                const predicted = roi instanceof PredictedROI;
                const linkedIdx = roi.instance && labeledFrame ? labeledFrame.instances.indexOf(roi.instance) : -1;
                const color = swatches[key];
                const n = i + 1;
                const hasArea = roiHasArea(roi);
                return (
                  <TableRow
                    key={key}
                    aria-selected={selectedRoiKey === key}
                    data-state={selectedRoiKey === key ? "selected" : undefined}
                    className="cursor-pointer text-xs"
                    onMouseEnter={() => setHover(key)}
                    onClick={() => {
                      st().set("selectedRoiKey", selectedRoiKey === key ? null : key);
                      st().set("selectedMaskIdx", null);
                    }}
                  >
                    <TableCell className="px-1.5 py-0.5 text-right tabular-nums text-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <span
                          aria-hidden
                          data-testid={`roi-swatch-${key}`}
                          className="inline-block size-2.5 rounded-sm border border-black/20"
                          style={{ background: color ? `rgb(${color.join(", ")})` : "transparent" }}
                        />
                        {n}
                      </span>
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <EditableText
                        value={roi.name}
                        placeholder="name"
                        label={`ROI ${n} name`}
                        onCommit={(name) => commandContext.execute(SetRoiProps, { key, name })}
                      />
                    </TableCell>
                    <TableCell className="px-1.5 py-0.5">{shapeLabel(roi.geometry)}</TableCell>
                    <TableCell className="px-1.5 py-0.5">{isStatic ? "video" : "frame"}</TableCell>
                    <TableCell className="px-1.5 py-0.5">
                      {predicted ? `pred ${(roi as PredictedROI).score.toFixed(2)}` : "user"}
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
                              commandContext.execute(AcceptRoi, { key });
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
                            setHover(null);
                            commandContext.execute(DeleteRoi, { key });
                          }}
                        >
                          <X />
                        </Button>
                      </span>
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <select
                        aria-label={`ROI ${n} category`}
                        className={select}
                        value={roi.category ?? ""}
                        onClick={(e) => e.stopPropagation()}
                        onChange={async (e) => {
                          let category: string | null = e.target.value;
                          if (category === NEW_CATEGORY) category = await askNewCategory();
                          if (category !== null) commandContext.execute(SetRoiProps, { key, category });
                        }}
                      >
                        <option value="">no category</option>
                        {categories.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                        <option value={NEW_CATEGORY}>+ New category…</option>
                      </select>
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <select
                        aria-label={`ROI ${n} track`}
                        className={select}
                        value={roi.track ? tracks.indexOf(roi.track) : -1}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          const t = Number(e.target.value);
                          commandContext.execute(SetRoiProps, { key, track: t >= 0 ? tracks[t] : null });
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
                      {isStatic ? (
                        <span className="px-1 text-muted-foreground">—</span>
                      ) : (
                        <select
                          aria-label={`ROI ${n} linked instance`}
                          className={select}
                          value={linkedIdx}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => {
                            const k = Number(e.target.value);
                            commandContext.execute(SetRoiProps, {
                              key,
                              instance: k >= 0 && labeledFrame ? labeledFrame.instances[k] : null,
                            });
                          }}
                        >
                          <option value={-1}>none</option>
                          {labeledFrame?.instances.map((_, k) => (
                            <option key={k} value={k}>
                              {instanceOptionLabel(labeledFrame, k)}
                            </option>
                          ))}
                        </select>
                      )}
                    </TableCell>
                    <TableCell className="px-1.5 py-0.5 text-right tabular-nums">
                      {hasArea ? fmt(roi.area) : "—"}
                    </TableCell>
                    <TableCell className="px-1.5 py-0.5 text-right tabular-nums">
                      {fmt(geometryPerimeter(roi.geometry))}
                    </TableCell>
                    <TableCell className="px-1.5 py-0.5 text-right tabular-nums">
                      {vertexCount(roi.geometry)}
                    </TableCell>
                    <TableCell className="px-1 py-0.5">
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={!hasArea || !video || !(frameSize[0] > 0)}
                        aria-label={`Make ROI ${n} a mask`}
                        title={
                          hasArea
                            ? isStatic
                              ? "Fill this ROI into a mask on this frame (the ROI stays on the video)"
                              : "Replace this ROI with a mask on this frame"
                            : "A polyline encloses no area"
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          toMask(key);
                        }}
                      >
                        <ArrowRightLeft /> Mask
                      </Button>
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
