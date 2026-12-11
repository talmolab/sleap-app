/**
 * Full Configuration ▸ Spatial Prompts, for a centered-instance model with box
 * crops (sleap-nn 0.4, experimental): the stage-1 detector's keypoints drawn
 * into each crop. See lib/spatialPrompts.ts for where they plug in.
 */
import { useState } from "react";
import { AlertTriangle, Lightbulb, X } from "lucide-react";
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
  DEFAULT_PROMPT_SETTINGS,
  promptChannels,
  promptEdgeLabel,
  promptNodeLabel,
  promptProblems,
  type PromptMode,
  type PromptSettings,
} from "@/lib/spatialPrompts";

export interface PromptFieldDef {
  id: string;
  label: string;
  hint?: string;
}

export interface SpatialPromptFieldsProps {
  prompts: PromptSettings | undefined;
  onChange: (p: PromptSettings) => void;
  backbone: string;
  cropMode: string;
  skeletonNodes: string[];
  /** The pipeline's detector is a DETR (it can predict the prompt nodes). */
  detrDetector: boolean;
  defs: Record<
    "promptsEnabled" | "promptMode" | "promptNodes" | "promptEdges" | "promptSigma" | "promptVisPower" | "promptDetectorKeypoints" | "promptCorruption",
    PromptFieldDef
  >;
  /** The dialog's row components, so the section looks like the rest of it. */
  Row: (props: { label: string; id?: string; hint?: string; children: React.ReactNode }) => React.ReactElement;
  ToggleRow: (props: { label: string; id?: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) => React.ReactElement;
}

export function SpatialPromptFields({
  prompts,
  onChange,
  backbone,
  cropMode,
  skeletonNodes,
  detrDetector,
  defs: D,
  Row,
  ToggleRow,
}: SpatialPromptFieldsProps) {
  const p = prompts ?? DEFAULT_PROMPT_SETTINGS;
  const set = (u: Partial<PromptSettings>) => onChange({ ...p, ...u });
  const [edgeStart, setEdgeStart] = useState("");
  const [edgeEnd, setEdgeEnd] = useState("");
  const problems = promptProblems(p, { backbone, cropMode, skeletonNodes });
  const usedNames = new Set(p.nodes.flatMap((n) => (Array.isArray(n) ? n : [n])));
  const addable = skeletonNodes.filter((n) => !usedNames.has(n));

  return (
    <>
      <CondensedSlot id={D.promptsEnabled.id}>
        <ToggleRow
          {...D.promptsEnabled}
          checked={p.enabled}
          onChange={(enabled) =>
            set(enabled && p.nodes.length === 0 ? { enabled, nodes: skeletonNodes.slice(0, 4) } : { enabled })
          }
        />
        {!p.enabled && (
          <p className="text-[10px] text-muted-foreground pl-1">
            <Lightbulb className="mr-1 inline h-3 w-3 align-[-2px]" />
            Needs sleap-nn 0.4, box crops, and a UNet or Pretrained backbone. At inference sleap-nn draws them from the box
            detector's keypoints.
          </p>
        )}
      </CondensedSlot>
      {p.enabled && (
        <>
          <CondensedSlot id={D.promptMode.id}>
            <Row {...D.promptMode}>
              <Select value={p.mode} onValueChange={(v) => set({ mode: v as PromptMode })}>
                <SelectTrigger className="h-8 text-sm w-56"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="keypoints">This animal's keypoints</SelectItem>
                  <SelectItem value="keypoints_neighbors">+ overlapping animals' keypoints</SelectItem>
                </SelectContent>
              </Select>
            </Row>
          </CondensedSlot>
          <CondensedSlot id={D.promptNodes.id}>
            <Row {...D.promptNodes}>
              <div className="flex flex-wrap items-center gap-1">
                {p.nodes.map((n, i) => (
                  <span key={`${promptNodeLabel(n)}-${i}`} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs font-mono">
                    {promptNodeLabel(n)}
                    <button
                      type="button"
                      aria-label={`Remove ${promptNodeLabel(n)}`}
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => set({ nodes: p.nodes.filter((_, j) => j !== i) })}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                {addable.length > 0 && (
                  <Select value="" onValueChange={(v) => set({ nodes: [...p.nodes, v] })}>
                    <SelectTrigger className="h-7 text-xs w-28"><SelectValue placeholder="Add node…" /></SelectTrigger>
                    <SelectContent>
                      {addable.map((n) => <SelectItem key={n} value={n}>{n}</SelectItem>)}
                    </SelectContent>
                  </Select>
                )}
              </div>
            </Row>
          </CondensedSlot>
          <CondensedSlot id={D.promptEdges.id}>
            <Row {...D.promptEdges}>
              <div className="flex flex-wrap items-center gap-1">
                {p.edges.map((e, i) => (
                  <span key={`${promptEdgeLabel(e)}-${i}`} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs font-mono">
                    {promptEdgeLabel(e)}
                    <button
                      type="button"
                      aria-label={`Remove line ${promptEdgeLabel(e)}`}
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => set({ edges: p.edges.filter((_, j) => j !== i) })}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                {p.nodes.length >= 2 && (
                  <span className="inline-flex items-center gap-1">
                    <Select value={edgeStart} onValueChange={setEdgeStart}>
                      <SelectTrigger className="h-7 text-xs w-24"><SelectValue placeholder="From…" /></SelectTrigger>
                      <SelectContent>
                        {p.nodes.map((n) => <SelectItem key={promptNodeLabel(n)} value={promptNodeLabel(n)}>{promptNodeLabel(n)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    <Select value={edgeEnd} onValueChange={setEdgeEnd}>
                      <SelectTrigger className="h-7 text-xs w-24"><SelectValue placeholder="To…" /></SelectTrigger>
                      <SelectContent>
                        {p.nodes.map((n) => <SelectItem key={promptNodeLabel(n)} value={promptNodeLabel(n)}>{promptNodeLabel(n)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    <button
                      type="button"
                      className="text-xs text-primary disabled:opacity-40"
                      disabled={!edgeStart || !edgeEnd || edgeStart === edgeEnd}
                      onClick={() => {
                        const entry = (label: string) => p.nodes.find((n) => promptNodeLabel(n) === label) ?? label;
                        set({ edges: [...p.edges, [entry(edgeStart), entry(edgeEnd)]] });
                        setEdgeStart("");
                        setEdgeEnd("");
                      }}
                    >
                      Add line
                    </button>
                  </span>
                )}
              </div>
            </Row>
            <p className="text-[10px] text-muted-foreground pl-1">
              {promptChannels(p)} prompt channels ({p.nodes.length} node{p.nodes.length === 1 ? "" : "s"} + {p.edges.length} line{p.edges.length === 1 ? "" : "s"}
              {p.mode === "keypoints_neighbors" ? ", ×2 for overlapping animals" : ""}): written as the backbone's{" "}
              <code className="font-mono">prompt_channels</code>.
            </p>
          </CondensedSlot>
          <CondensedSlot id={D.promptSigma.id}>
            <Row {...D.promptSigma}>
              <NumberInput min={0.1} step={1} value={p.sigma} onCommit={(n) => set({ sigma: n })} className="h-8 text-sm w-20" />
            </Row>
          </CondensedSlot>
          <CondensedSlot id={D.promptVisPower.id}>
            <Row {...D.promptVisPower}>
              <NumberInput min={0.01} step={0.1} value={p.visPower} onCommit={(n) => set({ visPower: n })} className="h-8 text-sm w-20" />
            </Row>
          </CondensedSlot>
          {detrDetector && (
            <CondensedSlot id={D.promptDetectorKeypoints.id}>
              <ToggleRow
                {...D.promptDetectorKeypoints}
                checked={p.detectorKeypoints}
                onChange={(detectorKeypoints) => set({ detectorKeypoints })}
              />
            </CondensedSlot>
          )}
          <CondensedSlot id={D.promptCorruption.id}>
            <Row {...D.promptCorruption}>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-muted-foreground">
                {(
                  [
                    ["Drop whole prompt", "dropoutP", 0, 1, 0.05],
                    ["Drop neighbours", "neighborDropoutP", 0, 1, 0.05],
                    ["Drop a point", "kptDropP", 0, 1, 0.05],
                    ["Corrupt one point", "singleCorruptP", 0, 1, 0.05],
                    ["Jitter (× crop)", "jitterSigma", 0, 1, 0.01],
                    ["Tail jitter (× crop)", "jitterTailSigma", 0, 1, 0.01],
                    ["Tail jitter chance", "jitterTailP", 0, 1, 0.05],
                    ["Max neighbours", "maxNeighbors", 1, 64, 1],
                  ] as const
                ).map(([label, key, min, max, step]) => (
                  <label key={key} className="flex items-center justify-between gap-2">
                    <span>{label}</span>
                    <NumberInput
                      min={min}
                      max={max}
                      step={step}
                      integer={key === "maxNeighbors"}
                      value={p[key]}
                      onCommit={(n) => set({ [key]: n } as Partial<PromptSettings>)}
                      className="h-7 text-xs w-16"
                    />
                  </label>
                ))}
              </div>
            </Row>
          </CondensedSlot>
          {problems.length > 0 && (
            <CondensedSlot id="prompt-problems">
              {problems.map((m) => (
                <p key={m} className="text-[11px] text-amber-500 pl-1 flex items-center gap-1">
                  <AlertTriangle className="h-3 w-3 shrink-0" /> {m}
                </p>
              ))}
            </CondensedSlot>
          )}
        </>
      )}
    </>
  );
}
