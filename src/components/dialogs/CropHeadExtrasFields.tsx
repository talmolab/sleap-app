/**
 * Full Configuration ▸ Experimental Heads, for a centered-instance model
 * (sleap-nn 0.4): ProbPose, cosine, ImCorr and chirality heads, and the SimCC
 * decoder of a plain-ViT backbone. See lib/cropHeadExtras.ts.
 */
import { useEffect, useState } from "react";
import { AlertTriangle, X } from "lucide-react";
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
  DEFAULT_CROP_HEAD_EXTRAS,
  cropHeadExtrasProblems,
  simccDecoder,
  simccOutputStride,
  simccVariant,
  type ChiralityFeatureSource,
  type CropHeadExtras,
  type SimccVariant,
} from "@/lib/cropHeadExtras";

export interface CropHeadExtrasFieldDef {
  id: string;
  label: string;
  hint?: string;
}

export type CropHeadExtrasFieldKey =
  | "probpose"
  | "probposeLossWeight"
  | "probposeEoks"
  | "probposeEoksLossWeight"
  | "cosineHead"
  | "cosineScale"
  | "imcorr"
  | "imcorrProjChannels"
  | "imcorrWindow"
  | "imcorrHiddenDim"
  | "imcorrMaxOffset"
  | "imcorrLossWeight"
  | "chirality"
  | "chiralityAxis"
  | "chiralityPairs"
  | "chiralityViewFactored"
  | "chiralityLossWeight"
  | "chiralityFeatureSource"
  | "chiralityPosWeight"
  | "simcc";

export interface CropHeadExtrasFieldsProps {
  extras: CropHeadExtras | undefined;
  onChange: (x: CropHeadExtras) => void;
  skeletonNodes: string[];
  /** The skeleton's symmetric node pairs, to seed the chirality pairs. */
  skeletonSymmetries?: [string, string][];
  /** SimCC is offered only for a plain-ViT `pretrained` backbone. */
  plainVit: boolean;
  vitDecoder: string;
  cropSize: number | null;
  maxStride: number | null;
  outputStride: number;
  /** Set the ViT decoder and the head's output stride together (SimCC needs both). */
  onSimcc: (u: { decoder: string; outputStride: number }) => void;
  defs: Record<CropHeadExtrasFieldKey, CropHeadExtrasFieldDef>;
  Field: (props: { label: string; id?: string; hint?: string; children: React.ReactNode }) => React.ReactElement;
  Toggle: (props: { label: string; id?: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) => React.ReactElement;
}

const NONE = "__none__";

function NodePick({ value, nodes, onChange, ariaLabel }: { value: string | null; nodes: string[]; onChange: (v: string | null) => void; ariaLabel: string }) {
  const options = value && !nodes.includes(value) ? [...nodes, value] : nodes;
  return (
    <Select value={value ?? NONE} onValueChange={(v) => onChange(v === NONE ? null : v)}>
      <SelectTrigger className="h-8 text-sm w-28" aria-label={ariaLabel}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NONE}>None</SelectItem>
        {options.map((n) => (
          <SelectItem key={n} value={n}>
            {n}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function CropHeadExtrasFields({
  extras,
  onChange,
  skeletonNodes,
  skeletonSymmetries = [],
  plainVit,
  vitDecoder,
  cropSize,
  maxStride,
  outputStride,
  onSimcc,
  defs: D,
  Field,
  Toggle,
}: CropHeadExtrasFieldsProps) {
  const x = extras ?? DEFAULT_CROP_HEAD_EXTRAS;
  const set = (u: Partial<CropHeadExtras>) => onChange({ ...x, ...u });
  const simcc = simccVariant(vitDecoder);
  const [pairLeft, setPairLeft] = useState<string | null>(null);
  const [pairRight, setPairRight] = useState<string | null>(null);
  // The decoder the ViT had before SimCC, to restore when SimCC is turned off.
  const [decoderBeforeSimcc, setDecoderBeforeSimcc] = useState(simcc ? "unet" : vitDecoder);
  useEffect(() => {
    if (!simccVariant(vitDecoder)) setDecoderBeforeSimcc(vitDecoder);
  }, [vitDecoder]);
  const problems = cropHeadExtrasProblems(x, {
    skeletonNodes,
    simcc: plainVit ? simcc : null,
    cropSize,
    maxStride,
    outputStride,
  });
  const pairs = x.chiralityBilateralPairs ?? [];

  const pickSimcc = (v: SimccVariant | "off") => {
    if (v === "off") {
      onSimcc({ decoder: decoderBeforeSimcc, outputStride: decoderBeforeSimcc === "unet" ? outputStride : 4 });
    } else {
      onSimcc({ decoder: simccDecoder(v, cropSize ?? 192, vitDecoder), outputStride: simccOutputStride(v) });
    }
  };

  return (
    <>
      <h4 className="text-sm font-medium text-muted-foreground mb-2">Experimental Heads</h4>
      <Toggle {...D.probpose} checked={x.probpose} onChange={(probpose) => set({ probpose })} />
      {x.probpose && (
        <>
          <Field {...D.probposeLossWeight}>
            <NumberInput min={0} step={0.001} value={x.probposeLossWeight} onCommit={(n) => set({ probposeLossWeight: n })} className="h-8 text-sm w-24" />
          </Field>
          <Toggle {...D.probposeEoks} checked={x.probposeEoks} onChange={(probposeEoks) => set({ probposeEoks })} />
          {x.probposeEoks && (
            <Field {...D.probposeEoksLossWeight}>
              <NumberInput min={0} step={0.001} value={x.probposeEoksLossWeight} onCommit={(n) => set({ probposeEoksLossWeight: n })} className="h-8 text-sm w-24" />
            </Field>
          )}
        </>
      )}
      <Toggle {...D.cosineHead} checked={x.cosine} onChange={(cosine) => set({ cosine })} />
      {x.cosine && (
        <Field {...D.cosineScale}>
          <NumberInput min={0.01} step={0.1} value={x.cosineScale} onCommit={(n) => set({ cosineScale: n })} className="h-8 text-sm w-24" />
        </Field>
      )}
      <Toggle {...D.imcorr} checked={x.imcorr} onChange={(imcorr) => set({ imcorr })} />
      {x.imcorr && (
        <>
          <Field {...D.imcorrWindow}>
            <NumberInput min={1} step={2} integer value={x.imcorrWindow} onCommit={(n) => set({ imcorrWindow: n % 2 === 1 ? n : n + 1 })} className="h-8 text-sm w-24" />
          </Field>
          <Field {...D.imcorrMaxOffset}>
            <NumberInput min={0.1} step={0.5} value={x.imcorrMaxOffset} onCommit={(n) => set({ imcorrMaxOffset: n })} className="h-8 text-sm w-24" />
          </Field>
          <Field {...D.imcorrProjChannels}>
            <NumberInput min={1} integer value={x.imcorrProjChannels} onCommit={(n) => set({ imcorrProjChannels: n })} className="h-8 text-sm w-24" />
          </Field>
          <Field {...D.imcorrHiddenDim}>
            <NumberInput min={1} integer value={x.imcorrHiddenDim} onCommit={(n) => set({ imcorrHiddenDim: n })} className="h-8 text-sm w-24" />
          </Field>
          <Field {...D.imcorrLossWeight}>
            <NumberInput min={0} step={0.005} value={x.imcorrLossWeight} onCommit={(n) => set({ imcorrLossWeight: n })} className="h-8 text-sm w-24" />
          </Field>
        </>
      )}
      <Toggle {...D.chirality} checked={x.chirality} onChange={(chirality) => set({ chirality })} />
      {x.chirality && (
        <>
          <Field {...D.chiralityAxis}>
            <div className="flex items-center gap-2">
              <NodePick ariaLabel="Chirality front node" value={x.chiralityAnteriorNode} nodes={skeletonNodes} onChange={(chiralityAnteriorNode) => set({ chiralityAnteriorNode })} />
              <span className="text-xs text-muted-foreground">→</span>
              <NodePick ariaLabel="Chirality back node" value={x.chiralityPosteriorNode} nodes={skeletonNodes} onChange={(chiralityPosteriorNode) => set({ chiralityPosteriorNode })} />
            </div>
          </Field>
          <Field {...D.chiralityPairs}>
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap gap-1.5">
                {pairs.map(([l, r], i) => (
                  <span key={`${l}-${r}-${i}`} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs">
                    {l} ↔ {r}
                    <button
                      type="button"
                      aria-label={`Remove pair ${l} ${r}`}
                      onClick={() => {
                        const next = pairs.filter((_, j) => j !== i);
                        set({ chiralityBilateralPairs: next.length > 0 ? next : null });
                      }}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <NodePick ariaLabel="Left node of a pair" value={pairLeft} nodes={skeletonNodes} onChange={setPairLeft} />
                <NodePick ariaLabel="Right node of a pair" value={pairRight} nodes={skeletonNodes} onChange={setPairRight} />
                <button
                  type="button"
                  className="text-xs underline disabled:opacity-50"
                  disabled={!pairLeft || !pairRight || pairLeft === pairRight}
                  onClick={() => {
                    set({ chiralityBilateralPairs: [...pairs, [pairLeft!, pairRight!]] });
                    setPairLeft(null);
                    setPairRight(null);
                  }}
                >
                  Add pair
                </button>
                {skeletonSymmetries.length > 0 && (
                  <button type="button" className="text-xs underline" onClick={() => set({ chiralityBilateralPairs: skeletonSymmetries })}>
                    Use the skeleton's symmetries
                  </button>
                )}
              </div>
            </div>
          </Field>
          <Toggle {...D.chiralityViewFactored} checked={x.chiralityViewFactored} onChange={(chiralityViewFactored) => set({ chiralityViewFactored })} />
          <Field {...D.chiralityLossWeight}>
            <NumberInput min={0} step={0.0005} value={x.chiralityLossWeight} onCommit={(n) => set({ chiralityLossWeight: n })} className="h-8 text-sm w-24" />
          </Field>
          <Field {...D.chiralityFeatureSource}>
            <Select value={x.chiralityFeatureSource} onValueChange={(v) => set({ chiralityFeatureSource: v as ChiralityFeatureSource })}>
              <SelectTrigger className="h-8 text-sm w-44" aria-label="Chirality features">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="decoder">Decoder (stride 4)</SelectItem>
                <SelectItem value="encoder">Encoder</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field {...D.chiralityPosWeight}>
            <NumberInput min={0.01} step={0.1} value={x.chiralityPosWeight} onCommit={(n) => set({ chiralityPosWeight: n })} className="h-8 text-sm w-24" />
          </Field>
        </>
      )}
      {plainVit && (
        <Field {...D.simcc}>
          <Select value={simcc ?? "off"} onValueChange={(v) => pickSimcc(v as SimccVariant | "off")}>
            <SelectTrigger className="h-8 text-sm w-56" aria-label="SimCC decoder">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="off">Off</SelectItem>
              <SelectItem value="simcc_a">SimCC A (output stride 16)</SelectItem>
              <SelectItem value="simcc_b">SimCC B (output stride 8)</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      )}
      <CondensedSlot id="crop-extras-problems">
        {problems.map((p) => (
          <p key={p} className="text-[11px] text-destructive pl-1 flex gap-1">
            <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
            {p}
          </p>
        ))}
      </CondensedSlot>
    </>
  );
}
