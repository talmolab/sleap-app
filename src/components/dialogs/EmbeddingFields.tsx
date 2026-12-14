/**
 * Full Configuration ▸ Re-ID Embedding, for the `embedding` model type
 * (sleap-nn >= 0.3.4): the head, the contrastive objective, what the track
 * labels mean, how the crop is made, and the metric that picks the best
 * model. See lib/embeddingModel.ts for where each lands in the config.
 */
import { AlertTriangle, Lightbulb } from "lucide-react";
import { NumberInput } from "@/components/NumberInput";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CondensedSlot } from "@/components/dialogs/condensed/CondensedConfig";
import {
  DEFAULT_EMBEDDING_SETTINGS,
  EMBEDDING_NEGATIVE_SOURCES,
  embeddingNotes,
  embeddingProblems,
  type EmbeddingBackgroundFill,
  type EmbeddingCentroidFallback,
  type EmbeddingCentroidMethod,
  type EmbeddingCropCentering,
  type EmbeddingLoss,
  type EmbeddingNegativeSource,
  type EmbeddingPool,
  type EmbeddingPositiveScope,
  type EmbeddingSampler,
  type EmbeddingSelectMetric,
  type EmbeddingSettings,
} from "@/lib/embeddingModel";

export interface EmbeddingFieldDef {
  id: string;
  label: string;
  hint?: string;
}

export type EmbeddingFieldKey =
  | "embeddingDim"
  | "embeddingFcLayers"
  | "embeddingFcUnits"
  | "embeddingPool"
  | "embeddingNormalize"
  | "embeddingFreeze"
  | "embeddingAnchor"
  | "embeddingCentroidMethod"
  | "embeddingCentroidFallback"
  | "embeddingDetectionMode"
  | "embeddingBurnIn"
  | "embeddingBackgroundFill"
  | "embeddingCropCentering"
  | "embeddingPositives"
  | "embeddingNegatives"
  | "embeddingExcludeSameTrack"
  | "embeddingSameVideo"
  | "embeddingLoss"
  | "embeddingTemperature"
  | "embeddingMargin"
  | "embeddingSampler"
  | "embeddingGroups"
  | "embeddingSamplesPerGroup"
  | "embeddingProjection"
  | "embeddingProjectionDim"
  | "embeddingProofread"
  | "embeddingGlobalNames"
  | "embeddingDeduplicated"
  | "embeddingSelectMetric";

export interface EmbeddingFieldsProps {
  settings: EmbeddingSettings | undefined;
  onChange: (s: EmbeddingSettings) => void;
  skeletonNodes: string[];
  /** The config's data pipeline (the disk cache is refused for re-ID). */
  dataPipeline?: string;
  defs: Record<EmbeddingFieldKey, EmbeddingFieldDef>;
  /** The dialog's slotted row components, so the section looks like the rest of it. */
  Field: (props: { label: string; id?: string; hint?: string; children: React.ReactNode }) => React.ReactElement;
  Toggle: (props: { label: string; id?: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) => React.ReactElement;
}

const POOL_LABELS: Record<EmbeddingPool | "auto", string> = {
  auto: "Auto (Average if the encoder is frozen, else GeM)",
  gem: "GeM (generalized mean)",
  max: "Max",
  avg: "Average",
};
const SCOPE_LABELS: Record<EmbeddingPositiveScope, string> = {
  global_id: "Same animal across videos",
  tracklet: "Same track in a video",
  aug_view: "Augmented views (self-supervised)",
};
const NEGATIVE_LABELS: Record<EmbeddingNegativeSource, string> = {
  same_frame: "Same frame",
  in_batch: "Rest of the batch",
};
const LOSS_LABELS: Record<EmbeddingLoss, string> = {
  supcon: "SupCon (supervised contrastive)",
  infonce: "InfoNCE",
  triplet: "Triplet",
};
const SAMPLER_LABELS: Record<EmbeddingSampler, string> = {
  pk: "P groups × K crops",
  within_video: "One video per batch",
  random: "Random",
};
const CENTROID_LABELS: Record<EmbeddingCentroidMethod | "auto", string> = {
  auto: "Auto (anchor if set, else center of mass)",
  center_of_mass: "Center of mass",
  bbox_center: "Box center",
  geometric_median: "Geometric median",
  anchor: "Anchor part",
};
const FALLBACK_LABELS: Record<EmbeddingCentroidFallback | "auto", string> = {
  auto: "Center of mass (default)",
  center_of_mass: "Center of mass",
  bbox_center: "Box center",
  geometric_median: "Geometric median",
};
const FILL_LABELS: Record<EmbeddingBackgroundFill, string> = { black: "Black", grey: "Grey", mean: "Mean", noise: "Noise" };
const CROP_CENTERING_LABELS: Record<EmbeddingCropCentering, string> = {
  auto: "Auto (mask center of mass)",
  mask_com: "Mask center of mass",
  bbox: "Mask box center",
};
const METRIC_LABELS: Record<EmbeddingSelectMetric, string> = {
  rank1: "Rank-1 retrieval",
  mAP: "mAP",
  auc: "Verification AUC",
  knn_acc: "kNN accuracy",
  eer: "Equal error rate (lower is better)",
};
const NONE = "__none__";

function Pick<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: Record<T, string>;
  onChange: (v: T) => void;
  ariaLabel: string;
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as T)}>
      <SelectTrigger className="h-8 text-sm" aria-label={ariaLabel}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {(Object.keys(options) as T[]).map((k) => (
          <SelectItem key={k} value={k}>
            {options[k]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function EmbeddingFields({ settings, onChange, skeletonNodes, dataPipeline, defs: D, Field, Toggle }: EmbeddingFieldsProps) {
  const s = settings ?? DEFAULT_EMBEDDING_SETTINGS;
  const set = (u: Partial<EmbeddingSettings>) => onChange({ ...s, ...u });
  const problems = embeddingProblems(s, { dataPipeline });
  const notes = embeddingNotes(s);
  const anchorOptions = s.anchorPart && !skeletonNodes.includes(s.anchorPart) ? [...skeletonNodes, s.anchorPart] : skeletonNodes;

  return (
    <>
      <h4 className="text-sm font-medium text-muted-foreground mb-2">Re-ID Embedding</h4>
      <Field {...D.embeddingDim}>
        <NumberInput min={1} integer value={s.embeddingDim} onCommit={(n) => set({ embeddingDim: n })} className="h-8 text-sm w-24" />
      </Field>
      <Field {...D.embeddingFcLayers}>
        <NumberInput min={0} max={8} integer value={s.numFcLayers} onCommit={(n) => set({ numFcLayers: n })} className="h-8 text-sm w-24" />
      </Field>
      <Field {...D.embeddingFcUnits}>
        <NumberInput min={1} integer value={s.numFcUnits} onCommit={(n) => set({ numFcUnits: n })} className="h-8 text-sm w-24" />
      </Field>
      <Field {...D.embeddingPool}>
        <Pick
          ariaLabel="Pooling"
          value={s.pool ?? "auto"}
          options={POOL_LABELS}
          onChange={(v) => set({ pool: v === "auto" ? null : v })}
        />
      </Field>
      <Toggle {...D.embeddingNormalize} checked={s.normalize} onChange={(normalize) => set({ normalize })} />
      <Toggle {...D.embeddingFreeze} checked={s.freezeBackbone} onChange={(freezeBackbone) => set({ freezeBackbone })} />

      <Field {...D.embeddingAnchor}>
        <Select value={s.anchorPart ?? NONE} onValueChange={(v) => set({ anchorPart: v === NONE ? null : v })}>
          <SelectTrigger className="h-8 text-sm" aria-label="Crop anchor part">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>None (mean of visible nodes)</SelectItem>
            {anchorOptions.map((n) => (
              <SelectItem key={n} value={n}>
                {n}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field {...D.embeddingCentroidMethod}>
        <Pick
          ariaLabel="Crop centering method"
          value={s.centroidMethod ?? "auto"}
          options={CENTROID_LABELS}
          onChange={(v) => set({ centroidMethod: v === "auto" ? null : v })}
        />
      </Field>
      {s.anchorPart && (
        <Field {...D.embeddingCentroidFallback}>
          <Pick
            ariaLabel="Fallback when the anchor is hidden"
            value={s.centroidFallback ?? "auto"}
            options={FALLBACK_LABELS}
            onChange={(v) => set({ centroidFallback: v === "auto" ? null : v })}
          />
        </Field>
      )}
      <Field {...D.embeddingDetectionMode}>
        <Pick
          ariaLabel="Detections to embed"
          value={s.detectionMode ?? "auto"}
          options={{ auto: "Auto", pose: "Poses", mask: "Masks" }}
          onChange={(v) => set({ detectionMode: v === "auto" ? null : v })}
        />
      </Field>
      <Toggle {...D.embeddingBurnIn} checked={s.burnIn} onChange={(burnIn) => set({ burnIn })} />
      {s.burnIn && (
        <Field {...D.embeddingBackgroundFill}>
          <Pick ariaLabel="Background fill" value={s.backgroundFill} options={FILL_LABELS} onChange={(backgroundFill) => set({ backgroundFill })} />
        </Field>
      )}
      <Field {...D.embeddingCropCentering}>
        <Pick ariaLabel="Mask crop centering" value={s.cropCentering} options={CROP_CENTERING_LABELS} onChange={(cropCentering) => set({ cropCentering })} />
      </Field>

      <h4 className="text-sm font-medium text-muted-foreground mt-3 mb-2">Objective</h4>
      <Field {...D.embeddingPositives}>
        <Pick ariaLabel="Positives" value={s.positivesScope} options={SCOPE_LABELS} onChange={(positivesScope) => set({ positivesScope })} />
      </Field>
      <Field {...D.embeddingNegatives}>
        <div className="flex items-center gap-4">
          {EMBEDDING_NEGATIVE_SOURCES.map((src) => (
            <label key={src} className="flex items-center gap-1.5 text-sm cursor-pointer">
              <input
                type="checkbox"
                className="accent-primary"
                checked={s.negativeSources.includes(src)}
                onChange={(e) =>
                  set({
                    negativeSources: e.target.checked
                      ? EMBEDDING_NEGATIVE_SOURCES.filter((x) => x === src || s.negativeSources.includes(x))
                      : s.negativeSources.filter((x) => x !== src),
                  })
                }
              />
              {NEGATIVE_LABELS[src]}
            </label>
          ))}
        </div>
      </Field>
      <Toggle {...D.embeddingExcludeSameTrack} checked={s.excludeSameTrack} onChange={(excludeSameTrack) => set({ excludeSameTrack })} />
      <Toggle {...D.embeddingSameVideo} checked={s.restrictSameVideo} onChange={(restrictSameVideo) => set({ restrictSameVideo })} />
      <Field {...D.embeddingLoss}>
        <Pick ariaLabel="Loss" value={s.loss} options={LOSS_LABELS} onChange={(loss) => set({ loss })} />
      </Field>
      {s.loss === "triplet" ? (
        <Field {...D.embeddingMargin}>
          <NumberInput min={0} step={0.05} value={s.margin} onCommit={(n) => set({ margin: n })} className="h-8 text-sm w-24" />
        </Field>
      ) : (
        <Field {...D.embeddingTemperature}>
          <NumberInput min={0.001} step={0.01} value={s.temperature} onCommit={(n) => set({ temperature: n })} className="h-8 text-sm w-24" />
        </Field>
      )}
      <Field {...D.embeddingSampler}>
        <Pick ariaLabel="Batch sampler" value={s.sampler} options={SAMPLER_LABELS} onChange={(sampler) => set({ sampler })} />
      </Field>
      <Field {...D.embeddingGroups}>
        <NumberInput min={1} integer value={s.groupsPerBatch} onCommit={(n) => set({ groupsPerBatch: n })} className="h-8 text-sm w-24" />
      </Field>
      <Field {...D.embeddingSamplesPerGroup}>
        <NumberInput min={1} integer value={s.samplesPerGroup} onCommit={(n) => set({ samplesPerGroup: n })} className="h-8 text-sm w-24" />
      </Field>
      <Toggle {...D.embeddingProjection} checked={s.useProjection} onChange={(useProjection) => set({ useProjection })} />
      {s.useProjection && (
        <Field {...D.embeddingProjectionDim}>
          <NumberInput min={1} integer value={s.projectionDim} onCommit={(n) => set({ projectionDim: n })} className="h-8 text-sm w-24" />
        </Field>
      )}

      <h4 className="text-sm font-medium text-muted-foreground mt-3 mb-2">What the tracks mean</h4>
      <Toggle {...D.embeddingProofread} checked={s.tracksAreProofread} onChange={(tracksAreProofread) => set({ tracksAreProofread })} />
      <Toggle {...D.embeddingGlobalNames} checked={s.trackNamesAreGlobal} onChange={(trackNamesAreGlobal) => set({ trackNamesAreGlobal })} />
      <Toggle {...D.embeddingDeduplicated} checked={s.detectionsDeduplicated} onChange={(detectionsDeduplicated) => set({ detectionsDeduplicated })} />
      <Field {...D.embeddingSelectMetric}>
        <Pick ariaLabel="Best-model metric" value={s.selectMetric} options={METRIC_LABELS} onChange={(selectMetric) => set({ selectMetric })} />
      </Field>

      <CondensedSlot id="embedding-problems">
        {problems.map((p) => (
          <p key={p} className="text-[11px] text-destructive pl-1 flex gap-1">
            <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
            {p}
          </p>
        ))}
        {notes.map((n) => (
          <p key={n} className="text-[10px] text-muted-foreground pl-1">
            <Lightbulb className="mr-1 inline h-3 w-3 align-[-2px]" />
            {n}
          </p>
        ))}
      </CondensedSlot>
    </>
  );
}
