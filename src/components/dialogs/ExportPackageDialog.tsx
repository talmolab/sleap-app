/**
 * Export Labels Package dialog.
 *
 * PyQt parity: choose one of three "levels" and export a self-contained
 * embedded-image `.pkg.slp` (see exportPackageCommands.ts for the io mapping and
 * the continuous-video embedding gap). Each option previews a LIVE frame count
 * from the current project. The frame images are stored as PNG (the default)
 * or JPEG at a chosen quality (`PackageImageFormatFields`). The dialog opens
 * on the user's last choice of level, frame format and SLP format, which
 * Preferences ▸ Files & export also shows.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppStore } from "../../stores/appStore";
import { commandContext } from "../../commands/CommandContext";
import {
  ExportUserLabelsPackageCommand,
  ExportTrainingPackageCommand,
  ExportFullPackageCommand,
  frameCountForLevel,
  type ExportPackageLevel,
} from "../../commands/exportPackageCommands";
import type { Command } from "../../commands/types";
import { inspectProjectFormat } from "@/lib/slpFormatStatus";
import { exportableSkeletons, labelsToExport } from "@/lib/exportSkeletonChoice";
import { skeletonLabel } from "@/lib/multiSkeletonInference";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { PackageImageFormatFields, usePackageImageChoice } from "./PackageImageFormatFields";
import {
  DEFAULT_SLP_FORMAT_CHOICE,
  SlpFormatFields,
  rememberSlpFormatChoice,
  savedSlpFormatChoice,
  type SlpFormatExportChoice,
} from "./SlpFormatFields";

interface ExportPackageDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const COMMAND_BY_LEVEL: Record<ExportPackageLevel, Command> = {
  user: ExportUserLabelsPackageCommand,
  training: ExportTrainingPackageCommand,
  full: ExportFullPackageCommand,
};

const OPTIONS: {
  level: ExportPackageLevel;
  title: string;
  desc: string;
  recommended?: boolean;
}[] = [
  {
    level: "user",
    title: "User labeled frames",
    desc: "Only frames you labeled by hand (Level 1).",
  },
  {
    level: "training",
    title: "User labeled + suggested frames",
    desc: "Your labeled frames plus suggested frames (Level 2).",
    recommended: true,
  },
  {
    level: "full",
    title: "Labeled + predicted + suggested frames",
    desc: "Every labeled frame, including predictions, plus suggested frames (Level 3).",
  },
];

export function ExportPackageDialog({
  open,
  onOpenChange,
}: ExportPackageDialogProps) {
  const labels = useAppStore((s) => s.labels);
  const editSeq = useAppStore((s) => s.editSeq);
  const [level, setLevel] = useState<ExportPackageLevel>(
    () => useAppStore.getState().exportPackageLevel,
  );
  const image = usePackageImageChoice(open);
  const { choice, valid, remember } = image;
  const [slpFormat, setSlpFormat] = useState<SlpFormatExportChoice>(
    DEFAULT_SLP_FORMAT_CHOICE,
  );
  // Several skeletons (mice + pellets): which to package. "all" or an index
  // into `skeletonChoices`. sleap-nn trains one skeleton per model.
  const [skeletonChoice, setSkeletonChoice] = useState<string>("all");
  const skeletonChoices = useMemo(
    () => (open && labels && (labels.skeletons?.length ?? 0) > 1 ? exportableSkeletons(labels) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, labels, editSeq],
  );
  const chosenSkeleton =
    skeletonChoice === "all" ? null : (skeletonChoices[Number(skeletonChoice)] ?? null);

  // Open on the user's last choices (their defaults in Preferences ▸ Files & export).
  useEffect(() => {
    if (!open) return;
    setSlpFormat(savedSlpFormatChoice());
    setLevel(useAppStore.getState().exportPackageLevel);
    setSkeletonChoice("all");
  }, [open]);

  const formatStatus = useMemo(
    () => (open ? inspectProjectFormat(labels) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, labels, editSeq],
  );

  // Each count walks every labeled frame; only count while the dialog is open
  // (it stays mounted while closed and re-renders on every edit). Closed, it
  // keeps the last counts so the closing animation doesn't show zeros.
  const liveCounts = useMemo(() => {
    if (!open || !labels) return null;
    // Count what would be written: one skeleton's frames when one is chosen.
    const source = labelsToExport(labels, chosenSkeleton);
    return new Map(OPTIONS.map((opt) => [opt.level, frameCountForLevel(source, opt.level)]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, labels, editSeq, chosenSkeleton]);
  const [lastCounts, setLastCounts] = useState(liveCounts);
  if (liveCounts && liveCounts !== lastCounts) setLastCounts(liveCounts);
  const frameCounts = liveCounts ?? lastCounts;

  const handleExport = useCallback(async () => {
    if (!valid) return;
    remember();
    rememberSlpFormatChoice(slpFormat);
    useAppStore.getState().set("exportPackageLevel", level);
    // Close first, as PyQt does: the export's progress overlay (with Cancel)
    // sits below dialogs, so an open dialog would hide it for the whole export.
    onOpenChange(false);
    const params: Record<string, unknown> = { image: choice };
    if (chosenSkeleton) params.skeleton = chosenSkeleton;
    if (slpFormat.slpVersion !== "auto") {
      params.slpVersion = slpFormat.slpVersion;
      if (slpFormat.slpVersion === "v2") {
        params.unlabeledAs = slpFormat.unlabeledAs;
      }
    }
    await commandContext.execute(COMMAND_BY_LEVEL[level], params);
  }, [level, choice, valid, remember, slpFormat, onOpenChange, chosenSkeleton]);

  if (!labels) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>Export Labels Package</DialogTitle>
        </DialogHeader>

        <p className="text-xs text-muted-foreground">
          Save a self-contained <code>.pkg.slp</code> with the selected frames'
          images embedded, so the project is portable without the source videos.
        </p>

        <RadioGroup
          value={level}
          onValueChange={(v) => setLevel(v as ExportPackageLevel)}
          className="py-2"
        >
          {OPTIONS.map((opt) => {
            const count = frameCounts?.get(opt.level) ?? 0;
            return (
              <label
                key={opt.level}
                htmlFor={`pkg-level-${opt.level}`}
                className="flex items-start gap-3 rounded-md border border-border p-3 cursor-pointer hover:bg-accent/50"
              >
                <RadioGroupItem
                  value={opt.level}
                  id={`pkg-level-${opt.level}`}
                  className="mt-0.5"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {opt.title}
                    {opt.recommended && (
                      <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
                        Recommended
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">{opt.desc}</div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {count} frame{count === 1 ? "" : "s"}
                  </div>
                </div>
              </label>
            );
          })}
        </RadioGroup>

        {skeletonChoices.length > 1 && (
          <div className="space-y-1" data-testid="pkg-skeleton-choice">
            <label className="text-xs font-medium" htmlFor="pkg-skeleton">
              Skeletons
            </label>
            <Select value={skeletonChoice} onValueChange={setSkeletonChoice}>
              <SelectTrigger id="pkg-skeleton" className="h-8 text-xs" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">
                  All {skeletonChoices.length} skeletons
                </SelectItem>
                {skeletonChoices.map((sk, i) => (
                  <SelectItem key={i} value={String(i)}>
                    Only “{skeletonLabel(sk, labels.skeletons)}”
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {level === "training" && !chosenSkeleton && (
              <p className="text-xs text-amber-500" data-testid="pkg-skeleton-training-note">
                SLEAP trains one skeleton per model. To train on this package,
                export one skeleton (a package per skeleton).
              </p>
            )}
          </div>
        )}

        <PackageImageFormatFields
          value={choice}
          onChange={image.setChoice}
          idPrefix="pkg"
        />

        <SlpFormatFields
          value={slpFormat}
          onChange={setSlpFormat}
          summary={formatStatus?.summary ?? null}
          effectiveAutoVersion={formatStatus?.willWriteFormat3 ? "v3" : "v2"}
          idPrefix="pkg-slp"
          collapsible
        />

        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleExport} disabled={!valid}>
            Export
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
