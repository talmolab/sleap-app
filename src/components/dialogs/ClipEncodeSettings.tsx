/**
 * Output and encoder options for the Export Clips dialog (all clips): the
 * Quality preset, "Open when done", and an expandable Advanced section with
 * rate control (Quality preset / constant QP / target bitrate), bitrate mode,
 * key-frame interval and the hardware/software encoder choice. A summary line
 * says what the encoder will actually be asked for, for the focused clip.
 */
import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { NumberInput } from "@/components/NumberInput";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CLIP_BITRATE_MAX_MBPS,
  CLIP_BITRATE_MIN_MBPS,
  CLIP_KEYFRAME_MAX_S,
  CLIP_QP_MAX,
  CLIP_QP_MIN,
  CLIP_QUALITY_QP,
  DEFAULT_CLIP_ENCODE_OPTIONS,
  describeClipEncoderSettings,
  type ClipBitrateMode,
  type ClipEncodeOptions,
  type ClipEncoderSettings,
  type ClipHardwareAcceleration,
  type ClipRateControl,
} from "@/lib/clipEncode";
import type { ClipQuality } from "@/lib/videoExport";
import { cn } from "@/lib/utils";

interface ClipEncodeSettingsProps {
  quality: ClipQuality;
  onQuality: (q: ClipQuality) => void;
  options: ClipEncodeOptions;
  onOptions: (patch: Partial<ClipEncodeOptions>) => void;
  openWhenDone: boolean;
  onOpenWhenDone: (v: boolean) => void;
  /** Whether the encoder takes a constant QP (null while probing). */
  qpSupported: boolean | null;
  /** What the focused clip will be encoded with, or null if unknown. */
  resolved: ClipEncoderSettings | null;
  disabled?: boolean;
}

function Field({ id, label, children, className }: { id: string; label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("space-y-1", className)}>
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

const QUALITY_LABELS: [ClipQuality, string][] = [
  ["low", "Low (smallest file)"],
  ["medium", "Medium"],
  ["high", "High"],
  ["very-high", "Very high (largest file)"],
];

export function ClipEncodeSettings({
  quality,
  onQuality,
  options,
  onOptions,
  openWhenDone,
  onOpenWhenDone,
  qpSupported,
  resolved,
  disabled,
}: ClipEncodeSettingsProps) {
  const [advanced, setAdvanced] = useState(false);
  const usesQuality = options.rateControl === "quality";
  const qpUnavailable = qpSupported === false;
  // A stored "qp" choice on an encoder without QP falls back to a bitrate.
  const effectiveRate: ClipRateControl =
    options.rateControl === "qp" && qpUnavailable ? "bitrate" : options.rateControl;

  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="grid grid-cols-2 gap-3">
        <Field id="clip-quality" label="Quality (all clips)">
          <Select
            value={quality}
            onValueChange={(v) => onQuality(v as ClipQuality)}
            disabled={disabled || !usesQuality}
          >
            <SelectTrigger id="clip-quality" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {QUALITY_LABELS.map(([v, label]) => (
                <SelectItem key={v} value={v}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <label htmlFor="clip-open-when-done" className="flex items-end gap-2 pb-2 text-sm">
          <Checkbox
            id="clip-open-when-done"
            checked={openWhenDone}
            onCheckedChange={(v) => onOpenWhenDone(v === true)}
            disabled={disabled}
          />
          Open when done
        </label>
      </div>

      <div className="rounded border border-border">
        <button
          type="button"
          className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-sm font-medium hover:bg-muted/50"
          aria-expanded={advanced}
          onClick={() => setAdvanced((a) => !a)}
        >
          <ChevronRight className={cn("size-4 transition-transform", advanced && "rotate-90")} />
          Advanced encoding
          {resolved && (
            <span className="ml-auto truncate pl-2 text-xs font-normal text-muted-foreground">
              {describeClipEncoderSettings(resolved)}
            </span>
          )}
        </button>
        {advanced && (
          <div className="grid grid-cols-2 gap-3 border-t border-border p-2">
            <Field id="clip-rate-control" label="Rate control" className="col-span-2">
              <Select
                value={effectiveRate}
                onValueChange={(v) => onOptions({ rateControl: v as ClipRateControl })}
                disabled={disabled}
              >
                <SelectTrigger id="clip-rate-control" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="quality">From Quality preset</SelectItem>
                  <SelectItem value="qp" disabled={qpUnavailable}>
                    Constant quality (QP){qpUnavailable ? " — not supported by this encoder" : ""}
                  </SelectItem>
                  <SelectItem value="bitrate">Target bitrate</SelectItem>
                </SelectContent>
              </Select>
            </Field>

            {effectiveRate === "qp" && (
              <Field id="clip-qp" label={`Quantizer (${CLIP_QP_MIN}–${CLIP_QP_MAX}, lower is better)`} className="col-span-2">
                <NumberInput
                  id="clip-qp"
                  integer
                  min={CLIP_QP_MIN}
                  max={CLIP_QP_MAX}
                  step={1}
                  value={options.qp}
                  onCommit={(v) => onOptions({ qp: v ?? DEFAULT_CLIP_ENCODE_OPTIONS.qp })}
                  disabled={disabled}
                />
              </Field>
            )}

            {effectiveRate === "bitrate" && (
              <>
                <Field id="clip-bitrate" label="Bitrate (Mbit/s)">
                  <NumberInput
                    id="clip-bitrate"
                    min={CLIP_BITRATE_MIN_MBPS}
                    max={CLIP_BITRATE_MAX_MBPS}
                    step={0.5}
                    value={options.bitrateMbps}
                    onCommit={(v) =>
                      onOptions({ bitrateMbps: v ?? DEFAULT_CLIP_ENCODE_OPTIONS.bitrateMbps })
                    }
                    disabled={disabled}
                  />
                </Field>
                <Field id="clip-bitrate-mode" label="Bitrate mode">
                  <Select
                    value={options.bitrateMode}
                    onValueChange={(v) => onOptions({ bitrateMode: v as ClipBitrateMode })}
                    disabled={disabled}
                  >
                    <SelectTrigger id="clip-bitrate-mode" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="variable">Variable (VBR)</SelectItem>
                      <SelectItem value="constant">Constant (CBR)</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              </>
            )}

            <Field id="clip-keyframes" label="Key frame every (s)">
              <NumberInput
                id="clip-keyframes"
                min={0}
                max={CLIP_KEYFRAME_MAX_S}
                step={0.5}
                value={options.keyFrameInterval}
                onCommit={(v) =>
                  onOptions({ keyFrameInterval: v ?? DEFAULT_CLIP_ENCODE_OPTIONS.keyFrameInterval })
                }
                disabled={disabled}
              />
            </Field>
            <Field id="clip-encoder" label="Encoder">
              <Select
                value={options.hardwareAcceleration}
                onValueChange={(v) => onOptions({ hardwareAcceleration: v as ClipHardwareAcceleration })}
                disabled={disabled}
              >
                <SelectTrigger id="clip-encoder" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="no-preference">Automatic</SelectItem>
                  <SelectItem value="prefer-hardware">Prefer hardware (GPU)</SelectItem>
                  <SelectItem value="prefer-software">Prefer software</SelectItem>
                </SelectContent>
              </Select>
            </Field>

            <p className="col-span-2 text-xs text-muted-foreground">
              {qpUnavailable
                ? "This encoder can't hold a constant quality, so Quality sets a bitrate from the clip's size and frame rate. Some encoders spend less than the target on easy footage."
                : `Quality presets hold a constant quality (QP ${CLIP_QUALITY_QP.high} at High; lower QP is sharper and larger), so fast motion gets the bits it needs. 0 s makes every frame a key frame.`}
            </p>
            <div className="col-span-2 flex justify-end">
              <Button
                variant="ghost"
                size="xs"
                onClick={() => onOptions({ ...DEFAULT_CLIP_ENCODE_OPTIONS })}
                disabled={disabled}
              >
                Reset to defaults
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
