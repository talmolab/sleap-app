/**
 * Labels › ROIs and Masks › Masks from Poses: grow each pose instance's
 * keypoints into a segmentation mask, as Python sleap-io's `Instance.to_mask`
 * does, on this frame or every frame. While open, the masks it would add on
 * the current frame are previewed on the canvas and follow the sliders. It
 * doesn't block the canvas: step frames to see the settings on other poses.
 *
 * Opens with the last settings used (persisted as `poseMaskSettings`).
 */
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { useAppStore } from "@/stores/appStore";
import { commandContext } from "@/commands";
import { MasksFromPoses } from "@/commands/maskCommands";
import {
  derivePoseMasks,
  maskGridFor,
  normalizePoseMaskSettings,
  poseMaskCandidates,
  poseMaskPythonCall,
  poseMaskSettingsProblem,
  type PoseMaskSettings,
} from "@/lib/poseMasks";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";

/** Slider range; the number box takes larger values. */
const SLIDER_MAX = 100;

function RadiusRow(props: {
  label: string;
  hint: string;
  value: number;
  onChange: (v: number) => void;
}) {
  const { label, hint, value, onChange } = props;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-3">
        <span title={hint}>{label}</span>
        <span className="flex items-center gap-1">
          <Input
            type="number"
            min={0}
            step={0.5}
            value={value}
            onChange={(e) => onChange(Number(e.target.value))}
            className="h-7 w-20"
            aria-label={`${label} in pixels`}
          />
          <span className="text-xs text-muted-foreground">px</span>
        </span>
      </div>
      <Slider
        min={0}
        max={Math.max(SLIDER_MAX, value)}
        step={0.5}
        value={[value]}
        onValueChange={([v]) => onChange(v)}
        aria-label={label}
      />
    </div>
  );
}

export function MasksFromPosesDialog() {
  const open = useAppStore((s) => s.maskFromPosesOpen);
  const labels = useAppStore((s) => s.labels);
  const labeledFrame = useAppStore((s) => s.labeledFrame);
  const video = useAppStore((s) => s.video);
  const frameSize = useAppStore((s) => s.displayedFrameSize);
  // Labels are edited in place: this is what changes when they do.
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const [settings, setSettings] = useState<PoseMaskSettings>(() =>
    normalizePoseMaskSettings(useAppStore.getState().poseMaskSettings),
  );
  const [includePredicted, setIncludePredicted] = useState(false);
  const [scope, setScope] = useState<"frame" | "project">("frame");
  // The canvas preview and areas trail the sliders a little, so dragging stays smooth.
  const preview = useDeferredValue(settings);
  const problem = poseMaskSettingsProblem(settings);

  // Start from the last settings each time it opens.
  useEffect(() => {
    if (open) setSettings(normalizePoseMaskSettings(useAppStore.getState().poseMaskSettings));
  }, [open]);

  const update = (patch: Partial<PoseMaskSettings>) => {
    const next = normalizePoseMaskSettings({ ...settings, ...patch });
    setSettings(next);
    useAppStore.getState().set("poseMaskSettings", next);
  };

  // Live preview on the canvas while open.
  useEffect(() => {
    const s = useAppStore.getState();
    s.set("maskPosePreview", open ? preview : null);
    s.set("maskPosePreviewIncludePredicted", open && includePredicted);
    s.bumpOverlayVersion();
  }, [open, preview, includePredicted]);

  // This frame's masks (for their areas), and how many instances each scope covers.
  const summary = useMemo(() => {
    void overlayVersion;
    const empty = { areas: [] as number[], frame: 0, project: 0, unsized: false };
    if (!open || !labels) return empty;
    const grid = maskGridFor(video, frameSize);
    const areas = labeledFrame && grid ? derivePoseMasks(labeledFrame, preview, grid, { includePredicted }).map((m) => m.area) : [];
    const frame = labeledFrame ? poseMaskCandidates(labeledFrame, { includePredicted }).length : 0;
    let project = 0;
    for (const lf of labels.labeledFrames) project += poseMaskCandidates(lf, { includePredicted }).length;
    return { areas, frame, project, unsized: !grid };
  }, [open, labels, labeledFrame, video, frameSize, preview, includePredicted, overlayVersion]);

  const close = () => useAppStore.getState().set("maskFromPosesOpen", false);
  const apply = async () => {
    await commandContext.execute(MasksFromPoses, {
      settings,
      scope,
      includePredicted,
      frameSize: useAppStore.getState().displayedFrameSize,
    });
    close();
  };
  const count = scope === "frame" ? summary.frame : summary.project;
  const plural = (n: number) => `${n} mask${n === 1 ? "" : "s"}`;

  return (
    // Non-modal and docked at the top right, so the frame and its preview stay
    // in view, and the frame can be panned, zoomed and stepped while it's open.
    <Dialog open={open} modal={false} onOpenChange={(o) => !o && close()}>
      <DialogContent
        className="top-14 right-4 left-auto max-h-[calc(100vh-5rem)] translate-x-0 translate-y-0 overflow-y-auto sm:max-w-[420px]"
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Masks from Poses</DialogTitle>
          <DialogDescription>
            Grows each instance&apos;s keypoints into a mask, linked to it and on its track, as Python
            sleap-io&apos;s <code>Instance.to_mask</code> does. sleap-nn trains a segmentation model on masks
            made this way. The masks on the frame show the current settings.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-1 text-sm">
          <fieldset className="space-y-1">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="pose-mask-method"
                checked={settings.method === "shapes"}
                onChange={() => update({ method: "shapes" })}
              />
              Shapes: a disc around each node and a band along each edge
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="pose-mask-method"
                checked={settings.method === "convex_hull"}
                onChange={() => update({ method: "convex_hull" })}
              />
              Convex hull of the nodes, grown outward
            </label>
          </fieldset>

          {settings.method === "shapes" ? (
            <>
              <RadiusRow
                label="Node radius"
                hint="Radius of the disc around each visible node (sleap-io node_radius)"
                value={settings.nodeRadius}
                onChange={(v) => update({ nodeRadius: v })}
              />
              <RadiusRow
                label="Edge radius"
                hint="Half-width of the band along each edge whose two nodes are visible (sleap-io edge_radius)"
                value={settings.edgeRadius}
                onChange={(v) => update({ edgeRadius: v })}
              />
            </>
          ) : (
            <RadiusRow
              label="Grow by"
              hint="How far the hull is grown (sleap-io radius). With 0, a hull of one node or of nodes on a line makes no mask."
              value={settings.hullRadius}
              onChange={(v) => update({ hullRadius: v })}
            />
          )}
          <label className="flex items-center justify-between gap-3">
            <span title="Segments per quarter circle (sleap-io quad_segs): how round discs and corners are">
              Smoothness (segments per quarter circle)
            </span>
            <Input
              type="number"
              min={1}
              max={64}
              value={settings.quadSegs}
              onChange={(e) => update({ quadSegs: Number(e.target.value) })}
              className="h-7 w-20"
              aria-label="Segments per quarter circle"
            />
          </label>

          <div className="rounded border bg-muted/40 px-2 py-1.5 text-xs">
            {problem ? (
              <span className="text-destructive">{problem}</span>
            ) : summary.unsized ? (
              <span className="text-muted-foreground">This video&apos;s frame size isn&apos;t known yet.</span>
            ) : summary.areas.length > 0 ? (
              <span>
                This frame: {summary.areas.map((a) => `${a.toLocaleString()} px`).join(" · ")}
              </span>
            ) : (
              <span className="text-muted-foreground">No instance on this frame needs a mask.</span>
            )}
            <div className="mt-1 font-mono text-[10px] text-muted-foreground" title="The same mask in Python sleap-io">
              {poseMaskPythonCall(settings)}
            </div>
          </div>

          <label className="flex items-center gap-2">
            <input type="checkbox" checked={includePredicted} onChange={(e) => setIncludePredicted(e.target.checked)} />
            Also predicted instances (as predicted masks, with the pose&apos;s score)
          </label>
          <fieldset className="space-y-1">
            <label className="flex items-center gap-2">
              <input type="radio" name="pose-mask-scope" checked={scope === "frame"} onChange={() => setScope("frame")} />
              This frame ({plural(summary.frame)})
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="pose-mask-scope" checked={scope === "project"} onChange={() => setScope("project")} />
              Every frame ({plural(summary.project)})
            </label>
          </fieldset>
          <p className="text-xs text-muted-foreground">
            Instances that already have a mask are skipped. To try other settings after adding, undo
            (⌘Z / Ctrl+Z) and add again.
          </p>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button onClick={apply} disabled={!!problem || count === 0}>
            Add masks
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
