/**
 * DETR settings for a `bbox_detr` box detector (#659), inside the box settings
 * of the Training panel and the Full Configuration window:
 *  - input size (frames are fitted to it), with a suggestion from the
 *    project's animals (sleap-nn's config generator rule: small animals 3
 *    tokens wide, the median one 4), which also suggests the box padding;
 *  - resize (letterbox / squash), queries and decoder layers;
 *  - the model to start from (`init_from`), with a class mapping, and a
 *    one-click import of RF-DETR's COCO weights for the RF-DETR presets.
 */
import { useMemo, useState } from "react";
import yaml from "js-yaml";
import type { ConfigFile, ConfigHyperparams } from "@/stores/trainingStore";
import { useAppStore } from "@/stores/appStore";
import { NumberInput } from "@/components/NumberInput";
import { HintBubble } from "@/components/HintBubble";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  RFDETR_SIZES,
  buildImportRfdetrArgs,
  detrBboxPadding,
  detrInputMultiple,
  detrProblem,
  detrSizeStats,
  formatClassMapping,
  parseClassMapping,
  recommendDetrResolution,
} from "@/lib/detr";
import { isTauri } from "@/platform/index";

/** The DETR backbone block of a config, and which RF-DETR size its windowed DINOv2 matches (by `pos_embed_grid`). */
function backboneOf(cf: ConfigFile): { block: unknown; label: string; rfdetr: (typeof RFDETR_SIZES)[number] | null } {
  let bc: Record<string, Record<string, unknown> | null> = {};
  try {
    bc = ((yaml.load(cf.content) as { model_config?: { backbone_config?: typeof bc } } | null)?.model_config?.backbone_config ?? {});
  } catch {
    /* unparseable: generic labels */
  }
  if (bc.dinov2_windowed) {
    const grid = bc.dinov2_windowed.pos_embed_grid;
    const rfdetr = RFDETR_SIZES.find((r) => typeof grid === "number" && r.resolution / 16 === grid) ?? null;
    return { block: bc, label: rfdetr ? `${rfdetr.label} (windowed DINOv2-S)` : "Windowed DINOv2 (RF-DETR)", rfdetr };
  }
  if (bc.pretrained) {
    const name = String(bc.pretrained.model_name ?? "");
    const label = /vit_small_patch16_dinov3/.test(name) ? "DINOv3 ViT-S/16" : /vit_base_patch16_dinov3/.test(name) ? "DINOv3 ViT-B/16" : name || "Pretrained ViT";
    return { block: bc, label, rfdetr: null };
  }
  if (bc.unet) return { block: bc, label: "UNet (from scratch)", rfdetr: null };
  return { block: bc, label: "From config", rfdetr: null };
}

export function DetrTrainingFields({
  detector,
  onUpdate,
  disabled = false,
  size = "sm",
  compact = false,
  showBackbone = true,
}: {
  detector: ConfigFile;
  onUpdate: (updates: Partial<ConfigHyperparams>) => void;
  disabled?: boolean;
  size?: "sm" | "md";
  /**
   * Training panel: just the input size and the starting weights; the backbone,
   * resize mode, queries, decoder layers, another model to start from and the
   * class mapping live in Full Configuration.
   */
  compact?: boolean;
  /** Full Configuration's Model section has its own Backbone select right above: no read-only row. */
  showBackbone?: boolean;
}) {
  const labels = useAppStore((s) => s.labels);
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const projectPath = useAppStore((s) => s.projectPath);
  const hp = detector.hyperparams;
  const [mapping, setMapping] = useState(formatClassMapping(hp.initFromNodeMap));
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const backbone = useMemo(() => backboneOf(detector), [detector]);
  const stats = useMemo(() => {
    void overlayVersion;
    return detrSizeStats(labels);
  }, [labels, overlayVersion]);
  const suggestion = useMemo(() => {
    if (!stats) return null;
    const padding = detrBboxPadding(stats);
    return { padding, res: recommendDetrResolution(stats, padding) };
  }, [stats]);
  const problem = detrProblem({
    maxHeight: hp.maxHeight,
    maxWidth: hp.maxWidth,
    scale: hp.scale,
    numQueries: hp.detrNumQueries,
    inputMultiple: detrInputMultiple(backbone.block),
  });

  const text = size === "sm" ? "text-[10px]" : "text-sm";
  const control = size === "sm" ? "h-6 text-[10px]" : "h-8 text-sm";
  const hint = (t: string) => (size === "sm" ? <HintBubble text={t} className="h-3 w-3" /> : <HintBubble text={t} />);
  const row = (label: string, help: string, child: React.ReactNode) => (
    <div className="flex items-center justify-between gap-2">
      <span className={`${text} text-muted-foreground shrink-0 flex items-center gap-1`}>{label}{hint(help)}</span>
      {child}
    </div>
  );

  const importRfdetr = async () => {
    const r = backbone.rfdetr;
    if (!r || !projectPath) return;
    setImporting(true);
    setImportError(null);
    try {
      const { dirname, join } = await import("@tauri-apps/api/path");
      const { exists } = await import("@tauri-apps/plugin-fs");
      const out = await join(await dirname(projectPath), "models", `rfdetr-${r.size}`);
      if (!(await exists(await join(out, "training_config.yaml")))) {
        const { runPythonCommand } = await import("@/platform/backend");
        const lines: string[] = [];
        const ok = await runPythonCommand("sleap-nn", buildImportRfdetrArgs(r.size, out), (e) => {
          if (e.event === "stdout" || e.event === "stderr") lines.push(e.data.line);
        });
        if (!ok) throw new Error(lines.slice(-3).join(" ") || "sleap-nn import-rfdetr failed.");
      }
      // As the imported weights were trained: squash at the checkpoint's resolution, 300 queries.
      onUpdate({ initFromPath: out, resizeMode: "squash", maxHeight: r.resolution, maxWidth: r.resolution, detrNumQueries: 300 });
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  };

  const browseStart = async () => {
    try {
      const { open } = await import("@/lib/nativeDialog");
      const picked = await open({ directory: true, title: "DETR model to start from" });
      const dir = typeof picked === "string" ? picked : Array.isArray(picked) ? picked[0] : null;
      if (dir) onUpdate({ initFromPath: dir });
    } catch {
      /* cancelled */
    }
  };

  return (
    <div className="space-y-1.5" data-testid="detr-fields">
      <div className={`${text} font-medium`}>DETR</div>
      {!compact && showBackbone && row("Backbone", "The DETR preset's backbone. Change it with Backbone (and DINOv2 Size / Attention Windows) in this window, or pick another DETR preset. Every DETR preset needs the Pretrained backbones extra (Environment).",
        <span className={`${text} truncate`} data-testid="detr-backbone">{backbone.label}</span>)}
      {row("Input size (h × w)", "Frames are fitted to this size before the detector sees them. Larger finds smaller animals but trains slower. Must be a multiple of the backbone's token stride (32 for windowed DINOv2, 16 for DINOv3).",
        <div className="flex items-center gap-1">
          <NumberInput integer min={32} step={32} value={hp.maxHeight} onCommit={(n) => onUpdate({ maxHeight: n })}
            className={`${control} w-16`} disabled={disabled} aria-label="DETR input height" />
          <span className={text}>×</span>
          <NumberInput integer min={32} step={32} value={hp.maxWidth} onCommit={(n) => onUpdate({ maxWidth: n })}
            className={`${control} w-16`} disabled={disabled} aria-label="DETR input width" />
        </div>)}
      {suggestion && (
        <div className={`flex items-center justify-between gap-2 ${text} text-muted-foreground`}>
          <span data-testid="detr-suggestion">
            Your animals: {suggestion.res.maxHeight} × {suggestion.res.maxWidth}, box padding {suggestion.padding} px
            (small animals {suggestion.res.smallTokens.toFixed(1)} tokens wide)
            {suggestion.res.needsTiling ? "; the arena is large for these animals" : ""}
          </span>
          <Button variant="outline" size="sm" className={control} disabled={disabled}
            onClick={() => onUpdate({ maxHeight: suggestion.res.maxHeight, maxWidth: suggestion.res.maxWidth, bboxPadding: suggestion.padding })}>
            Use
          </Button>
        </div>
      )}
      {compact && row("Starting weights", "What training starts from: the preset's pretrained backbone, a model picked in Full Configuration, or RF-DETR's COCO weights (Import).",
        <span className={`${text} truncate max-w-40`} title={hp.initFromPath ?? ""} data-testid="detr-start-from">
          {hp.initFromPath ? hp.initFromPath.split(/[/\\]/).pop() : "Preset weights"}
        </span>)}
      {!compact && row("Resize", "Letterbox keeps the frame's proportions and pads the rest. Squash stretches it to the input size: use it with imported RF-DETR weights, which were trained that way.",
        <Select value={hp.resizeMode} onValueChange={(v) => onUpdate({ resizeMode: v as "letterbox" | "squash" })} disabled={disabled}>
          <SelectTrigger className={`${control} w-32`}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="letterbox">Letterbox</SelectItem>
            <SelectItem value="squash">Squash</SelectItem>
          </SelectContent>
        </Select>)}
      {!compact && row("Queries", "Boxes the decoder proposes per frame (also how many it keeps). More than the most animals in a frame; 100 suits animals, 300 matches RF-DETR's weights.",
        <NumberInput integer min={1} step={10} value={hp.detrNumQueries} onCommit={(n) => onUpdate({ detrNumQueries: n })}
          className={`${control} w-20`} disabled={disabled} aria-label="DETR queries" />)}
      {!compact && row("Decoder layers", "Depth of the box decoder. The preset's value matches its backbone; keep it when starting from another model.",
        <NumberInput integer min={1} max={12} step={1} value={hp.detrDecLayers} onCommit={(n) => onUpdate({ detrDecLayers: n })}
          className={`${control} w-20`} disabled={disabled} aria-label="DETR decoder layers" />)}
      {!compact && row("Start from", "A trained DETR model to fine-tune: tensors with the same name and shape are copied, and class rows by class name. It needs the same backbone (same preset).",
        <div className="flex min-w-0 items-center gap-1">
          <span className={`${text} truncate max-w-32`} title={hp.initFromPath ?? ""} data-testid="detr-start-from">
            {hp.initFromPath ? hp.initFromPath.split(/[/\\]/).pop() : "Preset weights"}
          </span>
          {isTauri && <Button variant="outline" size="sm" className={control} disabled={disabled} onClick={browseStart}>Browse…</Button>}
          {hp.initFromPath && (
            <Button variant="ghost" size="sm" className={control} disabled={disabled} onClick={() => onUpdate({ initFromPath: null, initFromNodeMap: null })}>Clear</Button>
          )}
        </div>)}
      {!compact && hp.initFromPath && row("Class mapping", "Optional: start a new class from a class of the model you start from, as `new: source` pairs (e.g. `mouse: cat`). Unmapped new classes start fresh.",
        <Input value={mapping} onChange={(e) => setMapping(e.target.value)} onBlur={() => onUpdate({ initFromNodeMap: parseClassMapping(mapping) })}
          placeholder="new: source" className={`${control} w-40`} disabled={disabled} aria-label="Class mapping" />)}
      {isTauri && backbone.rfdetr && !hp.initFromPath && (
        <div className={`flex items-center justify-between gap-2 ${text}`}>
          <span className="text-muted-foreground">Start from RF-DETR's COCO weights instead of plain DINOv2</span>
          <Button variant="outline" size="sm" className={control} disabled={disabled || importing || !projectPath} onClick={importRfdetr}
            title={projectPath ? undefined : "Save the project first: the weights go in its models folder"}>
            {importing ? "Importing…" : `Import ${backbone.rfdetr.label} weights`}
          </Button>
        </div>
      )}
      {importError && <p className={`${text} text-destructive select-text`}>{importError}</p>}
      {problem && <p className={`${text} text-yellow-400`} data-testid="detr-problem">{problem}</p>}
    </div>
  );
}
