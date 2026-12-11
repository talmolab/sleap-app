/**
 * Training options for a box detector (#659; sleap-nn 0.4), inside the box
 * settings of the Training panel and the Full Configuration window:
 *  - zoom-out augmentation (CenterNet, SSD and DETR), which sleap-nn's docs
 *    call the one option that helped in new setups;
 *  - DETR's own augmentation (crop, flip, multi-scale);
 *  - empty frames in validation (experimental);
 *  - which metric picks the best checkpoint ("Best model by");
 *  - a warning when rotation is on: rotated boxes are bigger than the animals.
 */
import type { BboxSelectMetric, ConfigFile, ConfigHyperparams } from "@/stores/trainingStore";
import { bboxSelectMetricProblem } from "@/stores/trainingStore";
import { NumberInput } from "@/components/NumberInput";
import { HintBubble } from "@/components/HintBubble";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const SELECT_METRICS: { value: BboxSelectMetric | "auto"; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "bbox_mAP", label: "Box mAP" },
  { value: "bbox_AP50", label: "Box AP50" },
  { value: "bbox_AP75", label: "Box AP75" },
  { value: "bbox_AR", label: "Box AR" },
  { value: "bbox_f1", label: "Box F1" },
  { value: "val_loss", label: "Validation loss" },
];

export function DetectorTrainingOptions({
  detector,
  onUpdate,
  disabled = false,
  size = "sm",
  compact = false,
  part = "all",
}: {
  detector: ConfigFile;
  onUpdate: (updates: Partial<ConfigHyperparams>) => void;
  disabled?: boolean;
  size?: "sm" | "md";
  /** Training panel: these options live in Full Configuration; only a problem with them shows here. */
  compact?: boolean;
  /**
   * Full Configuration: one section's share, under that section's heading
   * (augmentation, data: empty validation frames, optimization: Best model
   * by). "all": every option in one block, under its own heading.
   */
  part?: "all" | "augmentation" | "data" | "optimization";
}) {
  const hp = detector.hyperparams;
  const isDetr = detector.modelType === "bbox_detr";
  const text = size === "sm" ? "text-[10px]" : "text-sm";
  const control = size === "sm" ? "h-6 text-[10px]" : "h-8 text-sm";
  const hint = (t: string) => (size === "sm" ? <HintBubble text={t} className="h-3 w-3" /> : <HintBubble text={t} />);
  const row = (label: string, help: string, child: React.ReactNode) => (
    <div className="flex items-center justify-between gap-2">
      <span className={`${text} text-muted-foreground shrink-0 flex items-center gap-1`}>{label}{hint(help)}</span>
      {child}
    </div>
  );
  const check = (label: string, help: string, checked: boolean, onChange: (v: boolean) => void, testId?: string) => (
    <label className={`flex items-center gap-1.5 ${text} text-muted-foreground`}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} disabled={disabled} data-testid={testId} />
      {label}
      {hint(help)}
    </label>
  );
  const prob = (value: number, onCommit: (n: number) => void, ariaLabel: string) => (
    <NumberInput min={0} max={1} step={0.05} value={value} onCommit={onCommit} className={`${control} w-16`} disabled={disabled} aria-label={ariaLabel} />
  );
  const selectProblem = bboxSelectMetricProblem(hp);

  if (compact) {
    return selectProblem ? <p className={`${text} text-yellow-400`} data-testid="best-model-problem">{selectProblem}</p> : null;
  }

  const augmentation = (
    <>
      {hp.rotationPreset !== "off" && (
        <div className={`flex items-center justify-between gap-2 ${text} text-yellow-400`} data-testid="detector-rotation-warning">
          <span>Rotation is on: a rotated box is bigger than the animal, so the detector learns loose boxes.</span>
          <Button variant="outline" size="sm" className={control} disabled={disabled} onClick={() => onUpdate({ rotationPreset: "off" })}>
            Turn off
          </Button>
        </div>
      )}
      {check(
        "Zoom out",
        "Shrink some training frames onto a larger canvas, so the detector also sees animals smaller than in your labels. sleap-nn found it the one augmentation that helped in new setups (new arenas, camera heights).",
        hp.zoomOutEnabled,
        (v) => onUpdate({ zoomOutEnabled: v }),
        "zoom-out-toggle",
      )}
      {hp.zoomOutEnabled && (
        <>
          {row("Zoom-out chance", "Share of training samples zoomed out.", prob(hp.zoomOutP, (n) => onUpdate({ zoomOutP: n }), "Zoom-out chance"))}
          {row("Zoom range", "How small a zoomed-out frame gets, as a fraction of its size (0.4 = 40%).",
            <div className="flex items-center gap-1">
              <NumberInput min={0.05} max={1} step={0.05} value={hp.zoomOutMin} onCommit={(n) => onUpdate({ zoomOutMin: n })} className={`${control} w-16`} disabled={disabled} aria-label="Zoom-out minimum" />
              <span className={text}>to</span>
              <NumberInput min={0.05} max={1} step={0.05} value={hp.zoomOutMax} onCommit={(n) => onUpdate({ zoomOutMax: n })} className={`${control} w-16`} disabled={disabled} aria-label="Zoom-out maximum" />
            </div>)}
          {row("Canvas", "What fills the space around a zoomed-out frame: black, or other parts of the frame (more animals per sample).",
            <Select value={hp.zoomOutCanvas} onValueChange={(v) => onUpdate({ zoomOutCanvas: v as "zero" | "frame" })} disabled={disabled}>
              <SelectTrigger className={`${control} w-28`}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="zero">Black</SelectItem>
                <SelectItem value="frame">Frame</SelectItem>
              </SelectContent>
            </Select>)}
        </>
      )}
      {isDetr && (
        <>
          {row("Random crop", "DETR's own augmentation: chance of resizing a frame and cropping a square from it (a zoom of 1× to 1.5×).", prob(hp.detrCropP, (n) => onUpdate({ detrCropP: n }), "DETR random crop chance"))}
          {row("Horizontal flip", "DETR's own augmentation: chance of mirroring a frame left to right.", prob(hp.detrFlipP, (n) => onUpdate({ detrFlipP: n }), "DETR flip chance"))}
          {check("Multi-scale", "Train each batch at a slightly different input size around the set one.", hp.detrMultiScale, (v) => onUpdate({ detrMultiScale: v }))}
        </>
      )}
    </>
  );
  const data = (
    <>
      {check(
        "Use empty frames in validation",
        "Also validate on frames marked as having no animals, so false boxes on empty frames count against the model (experimental).",
        hp.valNegativeFrames,
        (v) => onUpdate({ valNegativeFrames: v }),
        "val-negative-frames",
      )}
    </>
  );
  const optimization = (
    <>
      {row("Best model by", "Which metric picks best.ckpt and drives early stopping. Auto: box mAP when Evaluation is on, else the validation loss. Box metrics need Evaluation on.",
        <Select value={hp.bboxSelectMetric ?? "auto"} onValueChange={(v) => onUpdate({ bboxSelectMetric: v === "auto" ? null : (v as BboxSelectMetric) })} disabled={disabled}>
          <SelectTrigger className={`${control} w-36`} data-testid="best-model-by"><SelectValue /></SelectTrigger>
          <SelectContent>
            {SELECT_METRICS.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
          </SelectContent>
        </Select>)}
      {hp.evalEnabled && !hp.bboxSelectMetric && (
        <p className={`${text} text-muted-foreground`}>With Evaluation on, the best model is the one with the highest box mAP, not the lowest loss.</p>
      )}
      {selectProblem && <p className={`${text} text-yellow-400`} data-testid="best-model-problem">{selectProblem}</p>}
    </>
  );
  if (part !== "all") {
    return (
      <div className="space-y-1.5" data-testid={`detector-${part}-options`}>
        {part === "augmentation" ? augmentation : part === "data" ? data : optimization}
      </div>
    );
  }

  return (
    <div className="space-y-1.5" data-testid="detector-training-options">
      <div className={`${text} font-medium`}>Detector training</div>
      {augmentation}
      {data}
      {optimization}
    </div>
  );
}
