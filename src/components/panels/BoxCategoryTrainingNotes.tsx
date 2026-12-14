/**
 * Box categories in a detector's training settings (#659):
 *  - the classes the detector will learn (its fixed `categories`, or the
 *    drawn boxes' categories, as sleap-nn fills them);
 *  - boxes a detector with fixed classes skips (sleap-nn 0.4 skips boxes of
 *    other categories, where 0.3.5 trained them as class 0);
 *  - ignore regions: the DETR setting (`ignore_box_category`), defaulting to
 *    the project's ignore category; CenterNet / SSD have none, so their boxes
 *    of that category would train as a class;
 *  - rotated boxes, which train as their axis-aligned bounds.
 */
import { useMemo } from "react";
import yaml from "js-yaml";
import type { ConfigFile, ConfigHyperparams } from "@/stores/trainingStore";
import { useAppStore } from "@/stores/appStore";
import { detectorCategoriesOf } from "@/lib/bboxModels";
import { categoryCounts, detectorClassesFromBoxes, ignoreCategory, projectCategories, rotatedUserBoxCount } from "@/lib/boxCategories";
import { NumberInput } from "@/components/NumberInput";
import { HintBubble } from "@/components/HintBubble";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

/** A detector config's fixed classes (`categories` set in its YAML), or [] when sleap-nn fills them. */
export function configDetectorClasses(cf: ConfigFile): string[] {
  try {
    return detectorCategoriesOf(yaml.load(cf.content));
  } catch {
    return [];
  }
}

export function BoxCategoryTrainingNotes({
  detector,
  onUpdate,
  disabled = false,
  size = "sm",
  compact = false,
}: {
  detector: ConfigFile;
  onUpdate: (updates: Partial<ConfigHyperparams>) => void;
  disabled?: boolean;
  size?: "sm" | "md";
  /** Training panel: the ignore-region settings live in Full Configuration; a set one shows as a line. */
  compact?: boolean;
}) {
  const labels = useAppStore((s) => s.labels);
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const info = useMemo(() => {
    void overlayVersion;
    return {
      fixed: configDetectorClasses(detector),
      fromBoxes: detectorClassesFromBoxes(labels),
      categories: projectCategories(labels),
      counts: categoryCounts(labels),
      ignore: ignoreCategory(labels),
      rotated: rotatedUserBoxCount(labels),
    };
  }, [detector, labels, overlayVersion]);
  const hp = detector.hyperparams;
  const isDetr = detector.modelType === "bbox_detr";
  const text = size === "sm" ? "text-[10px]" : "text-sm";
  const control = size === "sm" ? "h-6 text-[10px]" : "h-8 text-sm";
  const hint = (t: string) => (size === "sm" ? <HintBubble text={t} className="h-3 w-3" /> : <HintBubble text={t} />);

  const skipped = info.fixed.length > 0
    ? info.categories.filter((c) => c !== info.ignore && !info.fixed.includes(c) && (info.counts.get(c)?.user ?? 0) > 0)
    : [];
  const ignoreBoxes = info.ignore ? (info.counts.get(info.ignore)?.user ?? 0) : 0;
  const classes = info.fixed.length > 0 ? info.fixed : info.fromBoxes;

  return (
    <div className="space-y-1.5" data-testid="box-category-notes">
      {classes.length > 1 || (classes.length === 1 && classes[0] !== "object") ? (
        <p className={`${text} text-muted-foreground`} data-testid="detector-classes-note">
          Classes: {classes.join(", ")}{info.fixed.length > 0 ? " (set in this config)" : " (the drawn boxes' categories)"}.
        </p>
      ) : null}
      {skipped.length > 0 && (
        <p className={`${text} text-yellow-400`} data-testid="skipped-categories">
          This detector's classes are fixed to {info.fixed.join(", ")}: boxes of {skipped.join(", ")} are left out of training.
        </p>
      )}
      {isDetr && compact ? (
        hp.ignoreBoxCategory && (
          <p className={`${text} text-muted-foreground`} data-testid="ignore-summary">
            Ignore regions: "{hp.ignoreBoxCategory}" boxes.
          </p>
        )
      ) : isDetr ? (
        <>
          <div className="flex items-center justify-between gap-2">
            <span className={`${text} text-muted-foreground shrink-0 flex items-center gap-1`}>
              Ignore regions
              {hint("Boxes of this category mark areas the detector should neither learn nor be scored on, such as a cage edge or a reflection: a detection mostly inside one counts neither as a hit nor as a false box (experimental).")}
            </span>
            <Select value={hp.ignoreBoxCategory ?? "__none__"} onValueChange={(v) => onUpdate({ ignoreBoxCategory: v === "__none__" ? null : v })} disabled={disabled}>
              <SelectTrigger className={`${control} w-32`} data-testid="ignore-box-category"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">None</SelectItem>
                {info.categories.filter((c) => c !== "object").map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {hp.ignoreBoxCategory && (
            <div className="flex items-center justify-between gap-2">
              <span className={`${text} text-muted-foreground shrink-0 flex items-center gap-1`}>
                Ignore if inside by
                {hint("How much of a predicted box must lie inside an ignore box for it to be ignored (0.5 = half).")}
              </span>
              <NumberInput min={0.05} max={1} step={0.05} value={hp.ignoreBoxMinCover} onCommit={(n) => onUpdate({ ignoreBoxMinCover: n })}
                className={`${control} w-16`} disabled={disabled} aria-label="Ignore minimum cover" />
            </div>
          )}
          {info.ignore && hp.ignoreBoxCategory !== info.ignore && (
            <div className={`flex items-center justify-between gap-2 ${text} text-muted-foreground`}>
              <span>The project marks "{info.ignore}" as ignore regions.</span>
              <Button variant="outline" size="sm" className={control} disabled={disabled} onClick={() => onUpdate({ ignoreBoxCategory: info.ignore })}>
                Use it
              </Button>
            </div>
          )}
        </>
      ) : (
        info.ignore && ignoreBoxes > 0 && (
          <p className={`${text} text-yellow-400`} data-testid="ignore-not-supported">
            CenterNet and SSD have no ignore regions: the {ignoreBoxes} "{info.ignore}" box{ignoreBoxes === 1 ? "" : "es"} would train as a class. Use a DETR preset, or set Box source to Boxes around poses.
          </p>
        )
      )}
      {info.rotated > 0 && (
        <p className={`${text} text-muted-foreground`}>
          {info.rotated} rotated box{info.rotated === 1 ? "" : "es"} train as {info.rotated === 1 ? "its" : "their"} axis-aligned bounds.
        </p>
      )}
    </div>
  );
}
